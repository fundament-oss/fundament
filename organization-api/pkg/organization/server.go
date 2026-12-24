package organization

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"connectrpc.com/connect"
	"connectrpc.com/grpcreflect"
	"connectrpc.com/validate"
	"github.com/rs/cors"
	"github.com/svrana/go-connect-middleware/interceptors/logging"

	"github.com/fundament-oss/fundament/common/auth"
	"github.com/fundament-oss/fundament/common/authz"
	"github.com/fundament-oss/fundament/common/circuitbreaker"
	"github.com/fundament-oss/fundament/common/connectlimit"
	"github.com/fundament-oss/fundament/common/connectrecovery"
	"github.com/fundament-oss/fundament/common/discovery"
	"github.com/fundament-oss/fundament/common/idempotency"
	"github.com/fundament-oss/fundament/common/psqldb"
	"github.com/fundament-oss/fundament/organization-api/pkg/catrust"
	"github.com/fundament-oss/fundament/organization-api/pkg/clock"
	db "github.com/fundament-oss/fundament/organization-api/pkg/db/gen"
	"github.com/fundament-oss/fundament/organization-api/pkg/gardener"
	"github.com/fundament-oss/fundament/organization-api/pkg/logs"
	prom "github.com/fundament-oss/fundament/organization-api/pkg/prometheus"
	"github.com/fundament-oss/fundament/organization-api/pkg/proto/gen/v1/organizationv1connect"
)

type Config struct {
	JWTSecret               []byte
	CORSAllowedOrigins      []string
	Clock                   clock.Clock
	MockPrometheusClient    *prom.MockClient
	MockLogsClient          *logs.MockClient
	PrometheusURL           string // Prometheus URL for metrics; "mock" uses generated data
	LogsURL                 string // Logs backend selector: "mock", "per-shoot", or a global Loki-API URL
	PrometheusCAFile        string // extra PEM bundle for seed-ingress TLS, on top of each shoot's own CA
	KubeAPIProxyURL         string // Browser-facing kube-api-proxy URL (embedded in kubeconfigs handed to users)
	KubeAPIProxyInternalURL string // kube-api-proxy URL for org-api's own server-side calls; falls back to KubeAPIProxyURL
	RootURL                 string // root URL of this installation; kubeconfigs name it as FUNCTL_URL. Required with KubeAPIProxyURL
	GardenerClient          gardener.Client
	APIKeyMaxExpiresIn      time.Duration // longest API key lifetime; 0 = no maximum, and keys may never expire
}

type Server struct {
	config         *Config
	db             *psqldb.DB
	queries        *db.Queries
	logger         *slog.Logger
	authValidator  *auth.Validator
	authz          *authz.Client
	circuitBreaker *circuitbreaker.Breaker
	clock          clock.Clock
	handler        http.Handler
	mockPromClient *prom.MockClient
	mockLogsClient *logs.MockClient
	prometheusURL  string
	logsURL        string
	promOpts       []prom.Option
	logsOpts       []logs.Option
	gardener       gardener.Client
	perShoot       *perShootClients
	perShootLogs   *perShootLogs
	// rootURL is Config.RootURL in canonical form, the key functl stores
	// this installation's context under.
	rootURL string
}

// Option configures optional Server dependencies.
type Option func(*Server)

// WithCircuitBreaker adds a circuit breaker that blocks all requests when tripped.
func WithCircuitBreaker(b *circuitbreaker.Breaker) Option {
	return func(s *Server) {
		s.circuitBreaker = b
	}
}

func New(logger *slog.Logger, cfg *Config, database *psqldb.DB, authzClient *authz.Client, idempotencyStore *idempotency.Store, opts ...Option) (*Server, error) {
	// Refused rather than read as "no maximum", which is what 0 means.
	if cfg.APIKeyMaxExpiresIn < 0 {
		return nil, fmt.Errorf("API key maximum lifetime must not be negative, got %s", cfg.APIKeyMaxExpiresIn)
	}

	var rootURL string
	if cfg.RootURL != "" {
		var err error
		rootURL, err = discovery.CanonicalURL(cfg.RootURL)
		if err != nil {
			return nil, fmt.Errorf("FUNDAMENT_URL: %w", err)
		}
	}
	// A kubeconfig without the installation's URL would make functl use
	// whatever context is current.
	if cfg.KubeAPIProxyURL != "" && rootURL == "" {
		return nil, fmt.Errorf("FUNDAMENT_URL must be set when KUBE_API_PROXY_URL is: kubeconfigs name their installation by it")
	}

	clk := cfg.Clock
	if clk == nil {
		clk = clock.New()
	}

	gardenerClient := cfg.GardenerClient
	if gardenerClient == nil {
		gardenerClient = gardener.NoopClient{}
	}

	// Trust is resolved per shoot inside the two caches; PrometheusCAFile is
	// one extra anchor (seed-wide wildcard certs).
	trust, err := catrust.New(cfg.PrometheusCAFile)
	if err != nil {
		return nil, fmt.Errorf("load observability CA bundle: %w", err)
	}
	// The global-URL override has no shoot, so it gets the base anchors only.
	globalTransport := trust.TransportFor(nil)
	promOpts := []prom.Option{prom.WithTransport(globalTransport)}
	logsOpts := []logs.Option{logs.WithTransport(globalTransport)}

	s := &Server{
		logger:         logger,
		config:         cfg,
		db:             database,
		queries:        db.New(database.Pool),
		authValidator:  auth.NewValidatorForAudience(cfg.JWTSecret, auth.ConsoleAuthCookieName, auth.ConsoleIssuer, auth.TokenTypeUser, logger),
		authz:          authzClient,
		clock:          clk,
		mockPromClient: cfg.MockPrometheusClient,
		mockLogsClient: cfg.MockLogsClient,
		prometheusURL:  cfg.PrometheusURL,
		logsURL:        cfg.LogsURL,
		promOpts:       promOpts,
		logsOpts:       logsOpts,
		gardener:       gardenerClient,
		perShoot:       newPerShootClients(gardenerClient, logger, trust),
		perShootLogs:   newPerShootLogs(gardenerClient, logger, trust),
		rootURL:        rootURL,
	}

	for _, opt := range opts {
		opt(s)
	}

	mux := http.NewServeMux()
	loggingInterceptor := logging.UnaryServerInterceptor(
		logging.LoggerFunc(func(ctx context.Context, level logging.Level, msg string, fields ...any) {
			logger.Log(ctx, slog.Level(level), msg, fields...)
		}),
		logging.WithLogOnEvents(logging.FinishCall),
	)

	procedures := buildProcedures(s.queries)

	chain := []connect.Interceptor{
		connectrecovery.NewInterceptor(logger),
	}

	// Circuit breaker is placed before auth so that open-breaker requests
	// are rejected early with CodeUnavailable, avoiding unnecessary auth work.
	if s.circuitBreaker != nil {
		chain = append(chain, circuitbreaker.NewInterceptor(s.circuitBreaker))
	}

	chain = append(chain,
		s.authInterceptor(),
		validate.NewInterceptor(),
		loggingInterceptor,
		idempotency.NewInterceptor(logger, idempotencyStore, UserIDFromContext, procedures),
	)
	interceptors := connect.WithInterceptors(chain...)

	orgPath, orgHandler := organizationv1connect.NewOrganizationServiceHandler(s, interceptors, connectlimit.ReadMaxBytes())
	mux.Handle(orgPath, orgHandler)

	clusterPath, clusterHandler := organizationv1connect.NewClusterServiceHandler(s, interceptors, connectlimit.ReadMaxBytes())
	mux.Handle(clusterPath, clusterHandler)

	// gRPC reflection for API discovery (used by Bruno, grpcurl, etc.)
	reflector := grpcreflect.NewStaticReflector(
		"organization.v1.OrganizationService",
		"organization.v1.ClusterService",
		"organization.v1.MemberService",
		"organization.v1.InviteService",
		"organization.v1.APIKeyService",
		"organization.v1.NamespaceService",
		"organization.v1.MetricsService",
		"organization.v1.LogsService",
		"organization.v1.PermissionService",
	)
	reflectPath, reflectHandler := grpcreflect.NewHandlerV1(reflector, connectlimit.ReadMaxBytes())
	mux.Handle(reflectPath, reflectHandler)
	reflectPathAlpha, reflectHandlerAlpha := grpcreflect.NewHandlerV1Alpha(reflector, connectlimit.ReadMaxBytes())
	mux.Handle(reflectPathAlpha, reflectHandlerAlpha)

	projectPath, projectHandler := organizationv1connect.NewProjectServiceHandler(s, interceptors, connectlimit.ReadMaxBytes())
	mux.Handle(projectPath, projectHandler)

	namespacePath, namespaceHandler := organizationv1connect.NewNamespaceServiceHandler(s, interceptors, connectlimit.ReadMaxBytes())
	mux.Handle(namespacePath, namespaceHandler)

	memberPath, memberHandler := organizationv1connect.NewMemberServiceHandler(s, interceptors, connectlimit.ReadMaxBytes())
	mux.Handle(memberPath, memberHandler)

	invitePath, inviteHandler := organizationv1connect.NewInviteServiceHandler(s, interceptors, connectlimit.ReadMaxBytes())
	mux.Handle(invitePath, inviteHandler)

	apiKeyPath, apiKeyHandler := organizationv1connect.NewAPIKeyServiceHandler(s, interceptors, connectlimit.ReadMaxBytes())
	mux.Handle(apiKeyPath, apiKeyHandler)

	metricsPath, metricsHandler := organizationv1connect.NewMetricsServiceHandler(s, interceptors, connectlimit.ReadMaxBytes())
	mux.Handle(metricsPath, metricsHandler)

	permissionPath, permissionHandler := organizationv1connect.NewPermissionServiceHandler(s, interceptors, connectlimit.ReadMaxBytes())
	mux.Handle(permissionPath, permissionHandler)

	// A log response is the one payload here built entirely from
	// tenant-controlled content, so it gets an explicit transport ceiling on top
	// of the entry limit and per-entry field cap.
	logsPath, logsHandler := organizationv1connect.NewLogsServiceHandler(
		s, interceptors, connectlimit.ReadMaxBytes(), connect.WithSendMaxBytes(maxLogsResponseBytes),
	)
	mux.Handle(logsPath, logsHandler)

	corsHandler := cors.New(cors.Options{
		AllowedOrigins:   cfg.CORSAllowedOrigins,
		AllowedMethods:   []string{"GET", "POST"},
		AllowedHeaders:   []string{"Authorization", "Content-Type", "Connect-Protocol-Version", "Connect-Timeout-Ms", "Grpc-Timeout", "X-Grpc-Web", "X-User-Agent", "Fun-Organization", idempotency.HeaderIdempotencyKey},
		ExposedHeaders:   []string{"Grpc-Status", "Grpc-Message", "Grpc-Status-Details-Bin", idempotency.HeaderIdempotencyStatus},
		AllowCredentials: true,
	})

	s.handler = corsHandler.Handler(mux)

	return s, nil
}

func (s *Server) Handler() http.Handler {
	return s.handler
}
