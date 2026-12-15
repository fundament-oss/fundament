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
	"github.com/coreos/go-oidc/v3/oidc"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/rs/cors"
	"golang.org/x/oauth2"

	"github.com/fundament-oss/fundament/common/auth"
	"github.com/fundament-oss/fundament/common/connectlimit"
	"github.com/fundament-oss/fundament/common/psqldb"
	db "github.com/fundament-oss/fundament/dcim-authn-api/pkg/db/gen"
	"github.com/fundament-oss/fundament/dcim-authn-api/pkg/dcimauthn"
	"github.com/fundament-oss/fundament/dcim-authn-api/pkg/proto/gen/dcimauthn/v1/dcimauthnv1connect"
)

type config struct {
	JWTSecret          string `env:"JWT_SECRET,required,notEmpty"`
	Database           psqldb.Config
	OIDCIssuer         string        `env:"OIDC_ISSUER,required,notEmpty" envDefault:"https://dex-dcim.fundament.localhost:8443"`
	OIDCDiscoveryURL   string        `env:"OIDC_DISCOVERY_URL"`
	ClientID           string        `env:"OIDC_CLIENT_ID,required,notEmpty" envDefault:"dcim"`
	RedirectURL        string        `env:"OIDC_REDIRECT_URL,required,notEmpty" envDefault:"https://dcim-authn.fundament.localhost:8443/callback"`
	FrontendURL        string        `env:"FRONTEND_URL,required,notEmpty" envDefault:"https://dcim.fundament.localhost:8443"`
	CookieDomain       string        `env:"COOKIE_DOMAIN,required,notEmpty" envDefault:"fundament.localhost"`
	CookieSecure       bool          `env:"COOKIE_SECURE"`
	ListenAddr         string        `env:"LISTEN_ADDR" envDefault:":8080"`
	TokenExpiry        time.Duration `env:"TOKEN_EXPIRY" envDefault:"24h"`
	LogLevel           slog.Level    `env:"LOG_LEVEL" envDefault:"info"`
	CORSAllowedOrigins []string      `env:"CORS_ALLOWED_ORIGINS" envDefault:"https://dcim.fundament.localhost:8443"`
	// PasswordLoginEnabled exposes the OAuth2 resource-owner-password-credentials
	// (ROPC) login endpoint. ROPC is convenient against dex's static passwords for
	// local/dev, but is discouraged for real identity providers, so it defaults to
	// disabled and must be explicitly enabled (e.g. only in local/dev) in favour of
	// the redirect-based OIDC flow.
	PasswordLoginEnabled bool `env:"PASSWORD_LOGIN_ENABLED" envDefault:"false"`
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

	logger.Info("starting dcim-authn-api",
		"listen_addr", cfg.ListenAddr,
		"oidc_issuer", cfg.OIDCIssuer,
	)

	ctx := context.Background()

	// Use OIDCIssuer as discovery URL if not explicitly set.
	if cfg.OIDCDiscoveryURL == "" {
		cfg.OIDCDiscoveryURL = cfg.OIDCIssuer
	}

	// When running in k8s the issuer (external URL) is unreachable from within the cluster,
	// but the internal discovery URL is. Use insecure issuer context to allow the mismatch.
	if cfg.OIDCDiscoveryURL != cfg.OIDCIssuer {
		ctx = oidc.InsecureIssuerURLContext(ctx, cfg.OIDCIssuer)
	}

	provider, err := oidc.NewProvider(ctx, cfg.OIDCDiscoveryURL)
	if err != nil {
		return fmt.Errorf("failed to create OIDC provider: %w", err)
	}

	endpoint := provider.Endpoint()

	// Without SupportedSigningAlgs, go-oidc accepts every algorithm the provider
	// advertises; FUN-25 allows only RSA and ECDSA P-384.
	oidcConfig := &oidc.Config{ClientID: cfg.ClientID, SupportedSigningAlgs: auth.OIDCSigningAlgs}
	var verifier *oidc.IDTokenVerifier
	if cfg.OIDCDiscoveryURL != cfg.OIDCIssuer {
		endpoint.TokenURL = strings.Replace(endpoint.TokenURL, cfg.OIDCIssuer, cfg.OIDCDiscoveryURL, 1)
		jwksURL := cfg.OIDCDiscoveryURL + "/keys"
		keySet := oidc.NewRemoteKeySet(ctx, jwksURL)
		verifier = oidc.NewVerifier(cfg.OIDCIssuer, keySet, oidcConfig)
	} else {
		verifier = provider.Verifier(oidcConfig)
	}

	oauth2Config := &oauth2.Config{
		ClientID:    cfg.ClientID,
		RedirectURL: cfg.RedirectURL,
		Endpoint:    endpoint,
		Scopes:      []string{oidc.ScopeOpenID, "profile", "email"},
	}

	sessionStore, err := dcimauthn.NewSessionStore([]byte(cfg.JWTSecret))
	if err != nil {
		return fmt.Errorf("creating session store: %w", err)
	}
	sessionStore.ConfigureOptions(cfg.CookieDomain, cfg.CookieSecure)

	// The login flow provisions dcim.users entries just-in-time, so the
	// service fails at startup rather than on the first login when the
	// database is misconfigured.
	database, err := psqldb.New(ctx, logger, cfg.Database)
	if err != nil {
		return fmt.Errorf("connecting to database: %w", err)
	}
	defer database.Close()

	serverCfg := &dcimauthn.Config{
		TokenExpiry:  cfg.TokenExpiry,
		JWTSecret:    []byte(cfg.JWTSecret),
		CookieDomain: cfg.CookieDomain,
		CookieSecure: cfg.CookieSecure,
		FrontendURL:  cfg.FrontendURL,
	}

	server := dcimauthn.New(logger, serverCfg, oauth2Config, verifier, sessionStore, db.New(database.Pool))

	mux := http.NewServeMux()
	mux.HandleFunc(http.MethodGet+" /livez", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	// readyz reports the database because login and refresh can serve nothing
	// without it; livez deliberately does not, so a brief outage does not get
	// the container killed and restarted.
	mux.HandleFunc(http.MethodGet+" /readyz", readyz(logger, database.Pool))
	if cfg.PasswordLoginEnabled {
		mux.HandleFunc(http.MethodPost+" /login/password", server.HandlePasswordLogin)
	} else {
		logger.Info("password login (ROPC) endpoint disabled")
	}
	mux.HandleFunc(http.MethodGet+" /login", server.HandleLogin)
	mux.HandleFunc(http.MethodGet+" /callback", server.HandleCallback)
	mux.HandleFunc(http.MethodPost+" /refresh", server.HandleRefresh)
	mux.HandleFunc(http.MethodPost+" /logout", server.HandleLogout)

	// GetUserInfo is Connect RPC, like authn-api's; the browser flow above
	// stays plain HTTP because it is driven by redirects and cookies.
	registerRPCHandlers(mux, server)

	corsHandler := cors.New(cors.Options{
		AllowedOrigins:   cfg.CORSAllowedOrigins,
		AllowedMethods:   []string{http.MethodGet, http.MethodPost, http.MethodOptions},
		AllowedHeaders:   []string{"Content-Type", "Authorization", "Connect-Protocol-Version", "Connect-Timeout-Ms"},
		AllowCredentials: true,
	})

	protocols := new(http.Protocols)
	protocols.SetHTTP1(true)
	protocols.SetUnencryptedHTTP2(true)

	httpServer := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           corsHandler.Handler(mux),
		Protocols:         protocols,
		ReadHeaderTimeout: 10 * time.Second,
	}

	logger.Info("server listening", "addr", cfg.ListenAddr)
	if err := httpServer.ListenAndServe(); err != nil {
		return fmt.Errorf("server failed: %w", err)
	}

	return nil
}

// The probe is anonymous and publicly routed, and a pgx error names the host,
// port, database and role, so the detail goes to the log and never to the body.
func readyz(logger *slog.Logger, pool *pgxpool.Pool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()

		if err := pool.Ping(ctx); err != nil {
			logger.ErrorContext(ctx, "readiness probe failed", "error", err)
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte("database unavailable"))
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	}
}

// registerRPCHandlers mounts the Connect services on mux.
func registerRPCHandlers(mux *http.ServeMux, server *dcimauthn.Server) {
	mux.Handle(dcimauthnv1connect.NewAuthnServiceHandler(server, connectlimit.ReadMaxBytes()))
}
