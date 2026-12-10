package main

import (
	"context"
	"fmt"
	"log"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/caarlos0/env/v11"

	"github.com/fundament-oss/fundament/organization-api/pkg/clock"

	"github.com/fundament-oss/fundament/common/authz"
	"github.com/fundament-oss/fundament/common/circuitbreaker"
	"github.com/fundament-oss/fundament/common/dbversion"
	"github.com/fundament-oss/fundament/common/idempotency"
	"github.com/fundament-oss/fundament/common/psqldb"
	dbgen "github.com/fundament-oss/fundament/organization-api/pkg/db/gen"
	"github.com/fundament-oss/fundament/organization-api/pkg/gardener"
	"github.com/fundament-oss/fundament/organization-api/pkg/logs"
	"github.com/fundament-oss/fundament/organization-api/pkg/organization"
	prom "github.com/fundament-oss/fundament/organization-api/pkg/prometheus"
)

type config struct {
	Database           psqldb.Config
	OpenFGA            authz.Config
	JWTSecret          string     `env:"JWT_SECRET,required,notEmpty" `
	ListenAddr         string     `env:"LISTEN_ADDR" envDefault:":8080"`
	LogLevel           slog.Level `env:"LOG_LEVEL" envDefault:"info"`
	CORSAllowedOrigins []string   `env:"CORS_ALLOWED_ORIGINS"`
	PrometheusURL      string     `env:"PROMETHEUS_URL" envDefault:"mock"`
	// LOGS_URL is a tri-state like PROMETHEUS_URL: "mock" (generated data),
	// "per-shoot" (each cluster's Vali via its Plutono datasource proxy), or a
	// global Loki-API URL. "per-shoot" is an explicit sentinel: caarlos0/env
	// substitutes envDefault for set-but-empty variables, so "" cannot select
	// anything.
	LogsURL          string `env:"LOGS_URL" envDefault:"mock"`
	PrometheusCAFile string `env:"PROMETHEUS_CA_FILE"`
	KubeAPIProxyURL  string `env:"KUBE_API_PROXY_URL"`
	// FUNDAMENT_URL is this installation's root URL. Kubeconfigs set it as
	// FUNCTL_URL so functl uses the matching context; required with
	// KUBE_API_PROXY_URL.
	FundamentURL string `env:"FUNDAMENT_URL"`
	// KUBE_API_PROXY_INTERNAL_URL is the in-cluster address for org-api's own
	// calls to the proxy (plugin-pod logs); KUBE_API_PROXY_URL is the
	// browser-facing URL and is not necessarily routable from inside the
	// cluster. Falls back to KUBE_API_PROXY_URL when unset.
	KubeAPIProxyInternalURL    string        `env:"KUBE_API_PROXY_INTERNAL_URL"`
	GardenerKubeconfig         string        `env:"GARDENER_KUBECONFIG"`
	CircuitBreakerThreshold    time.Duration `env:"CIRCUIT_BREAKER_THRESHOLD" envDefault:"5s"`
	CircuitBreakerPollInterval time.Duration `env:"CIRCUIT_BREAKER_POLL_INTERVAL" envDefault:"2s"`
	// Unset lets API keys live forever; set, every key must expire within it.
	APIKeyMaxExpiresIn time.Duration `env:"API_KEY_MAX_EXPIRES_IN"`
	// Served on /version so callers outside the cluster can tell which release
	// is answering; the previous one keeps serving until Flux reconciles.
	DeploymentVersion string `env:"DEPLOYMENT_VERSION" envDefault:"unknown"`
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	var cfg config
	if err := env.Parse(&cfg); err != nil {
		return fmt.Errorf("env parse: %w", err)
	}

	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{
		Level: cfg.LogLevel,
	}))
	slog.SetDefault(logger)

	logger.Info("starting organization-api",
		"listen_addr", cfg.ListenAddr,
		"log_level", cfg.LogLevel.String(),
	)

	ctx := context.Background()

	logger.Debug("connecting to database")

	db, err := organization.NewDB(ctx, logger, cfg.Database)
	if err != nil {
		return fmt.Errorf("failed to setup to database: %w", err)
	}

	defer db.Close()

	dbversion.MustAssertLatestVersion(ctx, logger, db.Pool)

	logger.Debug("database connected")

	logger.Debug("connecting to OpenFGA",
		"api_url", cfg.OpenFGA.APIURL,
		"store_name", cfg.OpenFGA.StoreName,
	)

	authzStore, err := authz.NewStore(cfg.OpenFGA)
	if err != nil {
		return fmt.Errorf("failed to create OpenFGA client: %w", err)
	}

	authzClient := authz.NewClient(authzStore)

	logger.Debug("OpenFGA client connected")

	q := dbgen.New(db.Pool)

	mockClient := prom.NewMockClient(func(ctx context.Context) ([]prom.ClusterInfo, error) {
		rows, err := q.ClusterList(ctx)
		if err != nil {
			return nil, fmt.Errorf("list clusters: %w", err)
		}
		clusters := make([]prom.ClusterInfo, 0, len(rows))
		for i := range rows {
			row := &rows[i]
			pools, err := q.NodePoolListByClusterID(ctx, dbgen.NodePoolListByClusterIDParams{ClusterID: row.ID})
			if err != nil {
				return nil, fmt.Errorf("list node pools: %w", err)
			}
			nodePools := make([]prom.NodePoolInfo, 0, len(pools))
			for j := range pools {
				p := &pools[j]
				nodePools = append(nodePools, prom.NodePoolInfo{
					Name:         p.Name,
					MachineType:  p.MachineType,
					AutoscaleMin: p.AutoscaleMin,
					AutoscaleMax: p.AutoscaleMax,
				})
			}
			clusters = append(clusters, prom.ClusterInfo{
				ID:                row.ID.String(),
				Name:              row.Name,
				KubernetesVersion: row.KubernetesVersion,
				NodePools:         nodePools,
			})
		}
		return clusters, nil
	})

	opts := make([]organization.Option, 0, 1)

	idempotencyStore := idempotency.NewStore(db.Pool, idempotency.Config{}, logger)
	go idempotencyStore.StartCleanup(ctx)

	cbcfg := circuitbreaker.Config{
		PollInterval: cfg.CircuitBreakerPollInterval,
	}

	cbfn := func(ctx context.Context) (bool, error) {
		lag, err := q.AuthzOutboxLagSeconds(ctx)
		if err != nil {
			return false, fmt.Errorf("query authz outbox lag: %w", err)
		}
		return lag > cfg.CircuitBreakerThreshold.Seconds(), nil
	}

	breaker := circuitbreaker.New(logger, cbcfg, cbfn)
	go breaker.Start(ctx)

	opts = append(opts, organization.WithCircuitBreaker(breaker))

	var gardenerClient gardener.Client = gardener.NoopClient{}
	if cfg.GardenerKubeconfig != "" {
		realGardener, err := gardener.NewReal(cfg.GardenerKubeconfig, logger)
		if err != nil {
			return fmt.Errorf("failed to create gardener client: %w", err)
		}
		gardenerClient = realGardener
	} else {
		logger.Info("GARDENER_KUBECONFIG not set, observability URLs disabled")
	}

	orgcfg := &organization.Config{
		JWTSecret:               []byte(cfg.JWTSecret),
		CORSAllowedOrigins:      cfg.CORSAllowedOrigins,
		Clock:                   clock.New(),
		MockPrometheusClient:    mockClient,
		MockLogsClient:          logs.NewMockClient(),
		PrometheusURL:           cfg.PrometheusURL,
		LogsURL:                 cfg.LogsURL,
		KubeAPIProxyInternalURL: cfg.KubeAPIProxyInternalURL,
		PrometheusCAFile:        cfg.PrometheusCAFile,
		KubeAPIProxyURL:         cfg.KubeAPIProxyURL,
		RootURL:                 cfg.FundamentURL,
		GardenerClient:          gardenerClient,
		APIKeyMaxExpiresIn:      cfg.APIKeyMaxExpiresIn,
	}

	server, err := organization.New(logger, orgcfg, db, authzClient, idempotencyStore, opts...)
	if err != nil {
		return fmt.Errorf("failed to create organization server: %w", err)
	}

	// Health endpoints are registered on an outer mux so they bypass CORS
	// and Connect interceptors.
	outerMux := http.NewServeMux()
	outerMux.HandleFunc("/livez", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	outerMux.HandleFunc("/version", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(cfg.DeploymentVersion))
	})
	outerMux.HandleFunc("/readyz", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()

		var errs []string
		if err := db.Pool.Ping(ctx); err != nil {
			errs = append(errs, "database: "+err.Error())
		}
		if err := authzStore.Ready(ctx); err != nil {
			errs = append(errs, "openfga: "+err.Error())
		}
		// The outbox circuit breaker stays out of this: every replica sees the
		// same lag, and its interceptor already answers with CodeUnavailable.

		if len(errs) > 0 {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(strings.Join(errs, "\n")))
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	outerMux.Handle("/", server.Handler())

	protocols := new(http.Protocols)
	protocols.SetHTTP1(true)
	protocols.SetUnencryptedHTTP2(true)

	httpServer := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           outerMux,
		Protocols:         protocols,
		ReadHeaderTimeout: 10 * time.Second,
	}

	logger.Info("server listening", "addr", cfg.ListenAddr)
	if err := httpServer.ListenAndServe(); err != nil {
		return fmt.Errorf("server failed: %w", err)
	}

	return nil
}
