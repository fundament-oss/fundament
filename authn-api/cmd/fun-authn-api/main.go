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

	"connectrpc.com/connect"
	"connectrpc.com/grpcreflect"
	"connectrpc.com/validate"
	"github.com/caarlos0/env/v11"
	"github.com/coreos/go-oidc/v3/oidc"
	"github.com/rs/cors"
	"github.com/svrana/go-connect-middleware/interceptors/logging"
	"golang.org/x/oauth2"

	"github.com/fundament-oss/fundament/authn-api/pkg/authn"
	"github.com/fundament-oss/fundament/authn-api/pkg/authnhttp"
	"github.com/fundament-oss/fundament/authn-api/pkg/proto/gen/authn/v1/authnv1connect"
	"github.com/fundament-oss/fundament/common/auth"
	"github.com/fundament-oss/fundament/common/authz"
	"github.com/fundament-oss/fundament/common/connectlimit"
	"github.com/fundament-oss/fundament/common/connectrecovery"
	"github.com/fundament-oss/fundament/common/dbversion"
	"github.com/fundament-oss/fundament/common/psqldb"
	"github.com/fundament-oss/fundament/plugin-proxy/pkg/proto/gen/plugin_proxy/v1/pluginproxyv1connect"
)

type config struct {
	Database         psqldb.Config
	OpenFGA          authz.Config
	JWTSecret        string `env:"JWT_SECRET,required,notEmpty" `
	OIDCIssuer       string `env:"OIDC_ISSUER,required,notEmpty" envDefault:"http://localhost:5556"`
	OIDCDiscoveryURL string `env:"OIDC_DISCOVERY_URL"` // URL to fetch OIDC discovery document (defaults to OIDCIssuer)
	ClientID         string `env:"OIDC_CLIENT_ID,required,notEmpty" envDefault:"authn-api"`
	ClientSecret     string `env:"OIDC_CLIENT_SECRET"` // empty for a public client (Dex); Fundament SSO's client is confidential
	// OIDCScopes: Dex adds a groups claim on request; Keycloak refuses a scope
	// it does not define, so an external provider leaves "groups" out.
	OIDCScopes []string `env:"OIDC_SCOPES" envDefault:"openid,profile,email,groups"`
	// OIDCDisplayName names the identity provider. Non-empty turns on the
	// console's "Log in" button; empty means no button.
	OIDCDisplayName string `env:"OIDC_DISPLAY_NAME"`
	// PasswordLoginEnabled serves /login/password, which needs the password
	// grant only Dex offers here.
	PasswordLoginEnabled bool          `env:"PASSWORD_LOGIN_ENABLED" envDefault:"true"`
	RedirectURL          string        `env:"OIDC_REDIRECT_URL,required,notEmpty" envDefault:"https://authn.fundament.localhost:8443/callback"`
	FrontendURL          string        `env:"FRONTEND_URL,required,notEmpty" envDefault:"https://console.fundament.localhost:8443"`
	CookieDomain         string        `env:"COOKIE_DOMAIN,required,notEmpty" envDefault:"fundament.localhost"`
	CookieSecure         bool          `env:"COOKIE_SECURE,required,notEmpty"`
	DatabaseURL          string        `env:"DATABASE_URL,required,notEmpty"`
	ListenAddr           string        `env:"LISTEN_ADDR" envDefault:":8080"`
	TokenExpiry          time.Duration `env:"TOKEN_EXPIRY" envDefault:"24h"`
	SessionMaxAge        time.Duration `env:"SESSION_MAX_AGE" envDefault:"720h"`
	LogLevel             slog.Level    `env:"LOG_LEVEL" envDefault:"info"`
	CORSAllowedOrigins   []string      `env:"CORS_ALLOWED_ORIGINS" envDefault:"http://localhost:5173,http://localhost:4200,https://console.fundament.localhost:8443"`
	PluginProxyURL       string        `env:"PLUGIN_PROXY_INTERNAL_URL" envDefault:"http://plugin-proxy:8081"`

	// Shoot workload token verification (FUN-22). GARDENER_MODE and
	// GARDENER_KUBECONFIG follow the other services; the sandbox kubeconfig is
	// the Secret plugin-proxy and kube-api-proxy also mount; SHOOT_VERIFIER_MODE
	// "mock" replaces the cluster with an HMAC stand-in for tests.
	GardenerMode                string `env:"GARDENER_MODE" envDefault:"mock"`
	GardenerKubeconfig          string `env:"GARDENER_KUBECONFIG"`
	PluginSandboxKubeconfig     string `env:"PLUGIN_SANDBOX_KUBECONFIG"`
	ShootVerifierMode           string `env:"SHOOT_VERIFIER_MODE" envDefault:"auto"`
	MockShootSecret             string `env:"MOCK_SHOOT_SECRET" envDefault:"mock-shoot-secret"` // authn.DefaultMockShootSecret
	MockShootSecretAllowDefault bool   `env:"MOCK_SHOOT_SECRET_ALLOW_DEFAULT" envDefault:"false"`
	LocalClusterID              string `env:"LOCAL_CLUSTER_ID" envDefault:"019b4000-2000-7000-8000-000000000001"`
	LocalOrganizationID         string `env:"LOCAL_ORGANIZATION_ID" envDefault:"019b4000-0000-7000-8000-000000000001"`
	// LocalPluginControllerSubject is the plugin sandbox controller's
	// ServiceAccount (the chart installed there as release "fundament" in
	// namespace "fundament"); shoots always present the fixed
	// system:serviceaccount:fundament-system:plugin-controller.
	LocalPluginControllerSubject string `env:"LOCAL_PLUGIN_CONTROLLER_SUBJECT" envDefault:"system:serviceaccount:fundament:fundament-plugin-controller"`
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

	// The methods the login page offers, as names: logging the flag itself
	// trips CodeQL's clear-text logging check on the word "Password".
	loginMethods := []string{}
	if cfg.PasswordLoginEnabled {
		loginMethods = append(loginMethods, "password")
	}
	if cfg.OIDCDisplayName != "" {
		loginMethods = append(loginMethods, "oidc")
	}

	logger.Info("starting authn-api",
		"listen_addr", cfg.ListenAddr,
		"oidc_issuer", cfg.OIDCIssuer,
		"login_methods", loginMethods,
		"log_level", cfg.LogLevel.String(),
	)

	if !cfg.PasswordLoginEnabled && cfg.OIDCDisplayName == "" {
		return fmt.Errorf("PASSWORD_LOGIN_ENABLED=false needs OIDC_DISPLAY_NAME: without either, the login page offers no way in")
	}
	if cfg.OIDCDiscoveryURL == "" {
		cfg.OIDCDiscoveryURL = cfg.OIDCIssuer
	}

	ctx := context.Background()

	logger.Debug("connecting to OIDC provider", "issuer", cfg.OIDCIssuer, "discovery_url", cfg.OIDCDiscoveryURL)

	// Use internal URL for discovery
	if cfg.OIDCDiscoveryURL != cfg.OIDCIssuer {
		ctx = oidc.InsecureIssuerURLContext(ctx, cfg.OIDCIssuer)
	}

	provider, err := oidc.NewProvider(ctx, cfg.OIDCDiscoveryURL)
	if err != nil {
		return fmt.Errorf("failed to create OIDC provider: %w", err)
	}

	logger.Debug("OIDC provider connected")

	// RP-initiated logout: Keycloak advertises where to end its session, Dex
	// does not, which leaves logout clearing only Fundament's own cookie.
	var providerMetadata struct {
		EndSessionEndpoint string `json:"end_session_endpoint"`
	}
	if err := provider.Claims(&providerMetadata); err != nil {
		return fmt.Errorf("failed to read OIDC provider metadata: %w", err)
	}

	endpoint := provider.Endpoint()

	// Override the token URL to use internal discovery URL instead of issuer
	// When running in k8s, the issuer (external URL) is unreachable from within the cluster
	// but the discovery URL (internal service) is. We need to rewrite all endpoints.
	var verifier *oidc.IDTokenVerifier
	if cfg.OIDCDiscoveryURL != cfg.OIDCIssuer {
		// Replace the issuer domain in endpoints with discovery domain
		endpoint.TokenURL = strings.Replace(endpoint.TokenURL, cfg.OIDCIssuer, cfg.OIDCDiscoveryURL, 1)
		// Keep AuthURL pointing to external issuer for browser redirects
		// (the provider already returns the issuer-based URL)

		// Create a custom keyset that fetches JWKS from the internal discovery URL
		// The provider's verifier would try to fetch from the issuer URL which is unreachable
		jwksURL := cfg.OIDCDiscoveryURL + "/keys"
		logger.Debug("using custom JWKS URL", "jwks_url", jwksURL)
		keySet := oidc.NewRemoteKeySet(ctx, jwksURL)
		verifier = oidc.NewVerifier(cfg.OIDCIssuer, keySet, &oidc.Config{ClientID: cfg.ClientID})
	} else {
		verifier = provider.Verifier(&oidc.Config{ClientID: cfg.ClientID})
	}

	oauth2Config := &oauth2.Config{
		ClientID:     cfg.ClientID,
		ClientSecret: cfg.ClientSecret,
		RedirectURL:  cfg.RedirectURL,
		Endpoint:     endpoint,
		Scopes:       cfg.OIDCScopes,
	}

	logger.Debug("connecting to database")
	db, err := psqldb.New(ctx, logger, cfg.Database)
	if err != nil {
		return fmt.Errorf("failed to connect to database: %w", err)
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

	// Create session store for OAuth state management
	sessionStore := authn.NewSessionStore([]byte(cfg.JWTSecret))
	sessionStore.ConfigureOptions(cfg.CookieDomain, cfg.CookieSecure)

	shootVerifierCfg := &authn.ShootVerifierConfig{
		Mode:                    cfg.ShootVerifierMode,
		GardenerMode:            cfg.GardenerMode,
		GardenerKubeconfig:      cfg.GardenerKubeconfig,
		PluginSandboxKubeconfig: cfg.PluginSandboxKubeconfig,
		MockSecret:              cfg.MockShootSecret,
		AllowDefaultMockSecret:  cfg.MockShootSecretAllowDefault,
		LocalClusterID:          cfg.LocalClusterID,
		LocalOrganizationID:     cfg.LocalOrganizationID,
	}

	authnCfg := &authn.Config{
		TokenExpiry:   cfg.TokenExpiry,
		SessionMaxAge: cfg.SessionMaxAge,
		JWTSecret:     []byte(cfg.JWTSecret),
		CookieDomain:  cfg.CookieDomain,
		CookieSecure:  cfg.CookieSecure,
		FrontendURL:   cfg.FrontendURL,
		// The browser origins allowed to call authn with the session cookie are
		// also the ones a login may return to, so there is one list rather than
		// two that can disagree (see pkg/authn/return_to.go). FrontendURL is
		// the default landing place, so it belongs on it whether or not the
		// deployment spelled it out.
		AllowedReturnOrigins: append([]string{cfg.FrontendURL}, cfg.CORSAllowedOrigins...),
		PasswordLoginEnabled: cfg.PasswordLoginEnabled,
		OIDCDisplayName:      cfg.OIDCDisplayName,
		EndSessionURL:        providerMetadata.EndSessionEndpoint,
	}
	if !shootVerifierCfg.UsesGardener() {
		authnCfg.WorkloadSubjects = map[string]string{
			cfg.LocalPluginControllerSubject: auth.WorkloadPluginController,
		}
	}

	pluginProxyClient := pluginproxyv1connect.NewPluginInstallationServiceClient(
		&http.Client{Timeout: 10 * time.Second}, cfg.PluginProxyURL)
	pluginInstallations := authn.NewPluginProxyLookup(pluginProxyClient)

	shootVerifier, err := authn.NewShootVerifier(logger, shootVerifierCfg)
	if err != nil {
		return fmt.Errorf("failed to create shoot token verifier: %w", err)
	}

	server, err := authn.New(logger, authnCfg, oauth2Config, verifier, sessionStore, db, authzClient, pluginInstallations, shootVerifier)
	if err != nil {
		return fmt.Errorf("failed to create authn api: %w", err)
	}

	mux := http.NewServeMux()

	// Health endpoints
	mux.HandleFunc("/livez", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	mux.HandleFunc("/readyz", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()

		var errs []string

		if err := db.Pool.Ping(ctx); err != nil {
			errs = append(errs, "database: "+err.Error())
		}
		if err := authzStore.Ready(ctx); err != nil {
			errs = append(errs, "openfga: "+err.Error())
		}

		if len(errs) > 0 {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(strings.Join(errs, "\n")))
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})

	registerRPCHandlers(mux, server, logger)

	// HTTP endpoints for authentication flow (registers routes on mux)
	_ = authnhttp.HandlerWithOptions(server, authnhttp.StdHTTPServerOptions{
		BaseRouter:       mux,
		ErrorHandlerFunc: server.HandleRequestError,
	})

	corsHandler := cors.New(cors.Options{
		AllowedOrigins:   cfg.CORSAllowedOrigins,
		AllowedMethods:   []string{"GET", "POST", "OPTIONS"},
		AllowedHeaders:   []string{"Content-Type", "Authorization", "Connect-Protocol-Version"},
		AllowCredentials: true,
	})

	protocols := new(http.Protocols)
	protocols.SetHTTP1(true)
	protocols.SetUnencryptedHTTP2(true)

	httpServer := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           rootHandler(mux, corsHandler),
		Protocols:         protocols,
		ReadHeaderTimeout: 10 * time.Second,
	}

	logger.Info("server listening", "addr", cfg.ListenAddr)
	if err := httpServer.ListenAndServe(); err != nil {
		return fmt.Errorf("server failed: %w", err)
	}

	return nil
}

// rootHandler puts the CORS policy for the console origins in front of mux and
// serves the OpenAPI document next to it, outside that policy: the document is
// public and carries its own Access-Control-Allow-Origin: *.
func rootHandler(mux http.Handler, corsHandler *cors.Cors) http.Handler {
	root := http.NewServeMux()
	root.Handle(http.MethodGet+" "+authnhttp.OpenAPIPath, authnhttp.OpenAPIHandler())
	root.Handle("/", corsHandler.Handler(mux))
	return root
}

// registerRPCHandlers mounts the Connect services and gRPC reflection on mux.
func registerRPCHandlers(mux *http.ServeMux, server *authn.AuthnServer, logger *slog.Logger) {
	loggingInterceptor := logging.UnaryServerInterceptor(
		logging.LoggerFunc(func(ctx context.Context, level logging.Level, msg string, fields ...any) {
			logger.Log(ctx, slog.Level(level), msg, fields...)
		}),
		logging.WithLogOnEvents(logging.FinishCall),
	)

	interceptors := connect.WithInterceptors(
		connectrecovery.NewInterceptor(logger),
		validate.NewInterceptor(),
		loggingInterceptor,
	)

	path, handler := authnv1connect.NewAuthnServiceHandler(server, interceptors, connectlimit.ReadMaxBytes())
	mux.Handle(path, handler)

	tokenPath, tokenHandler := authnv1connect.NewTokenServiceHandler(server, interceptors, connectlimit.ReadMaxBytes())
	mux.Handle(tokenPath, tokenHandler)

	// gRPC reflection for API discovery (used by Bruno, grpcurl, etc.)
	reflector := grpcreflect.NewStaticReflector(
		"authn.v1.AuthnService",
		"authn.v1.TokenService",
	)
	reflectPath, reflectHandler := grpcreflect.NewHandlerV1(reflector, connectlimit.ReadMaxBytes())
	mux.Handle(reflectPath, reflectHandler)
	reflectPathAlpha, reflectHandlerAlpha := grpcreflect.NewHandlerV1Alpha(reflector, connectlimit.ReadMaxBytes())
	mux.Handle(reflectPathAlpha, reflectHandlerAlpha)
}
