package organization_test

import (
	"context"
	"fmt"
	"log/slog"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/require"

	"github.com/fundament-oss/fundament/common/auth"
	"github.com/fundament-oss/fundament/common/authz"
	"github.com/fundament-oss/fundament/common/idempotency"

	"github.com/fundament-oss/fundament/common/psqldb"
	"github.com/fundament-oss/fundament/organization-api/pkg/clock"
	"github.com/fundament-oss/fundament/organization-api/pkg/gardener"
	"github.com/fundament-oss/fundament/organization-api/pkg/logs"
	"github.com/fundament-oss/fundament/organization-api/pkg/organization"
)

type testEnv struct {
	server    *httptest.Server
	adminPool *pgxpool.Pool
	jwtSecret []byte
	orgs      map[uuid.UUID]string
	users     map[uuid.UUID]testUser
}

type testUser struct {
	Name        string
	Email       string
	ExternalRef *string
	OrgIDs      []uuid.UUID
	Permission  string
}

type apiOptions struct {
	t               testing.TB
	organizations   map[uuid.UUID]string
	users           map[uuid.UUID]testUser
	clock           clock.Clock
	idempotency     bool
	kubeAPIProxyURL string
	rootURL         string
	prometheusURL   string
	logsURL         string
	gardenerClient  gardener.Client
	mockLogsClient  *logs.MockClient
	apiKeyMaxExpiry time.Duration
	authzURL        string
}

type APIOption func(*apiOptions)

func WithOrganization(id uuid.UUID, name string) APIOption {
	return func(o *apiOptions) {
		_, exists := o.organizations[id]
		if exists {
			o.t.Fatalf("WithOrganization: duplicate organization ID %q", id)
		}

		o.organizations[id] = name
	}
}

type UserArgs struct {
	ID          uuid.UUID
	Name        string
	Email       string
	ExternalRef *string
	OrgIDs      []uuid.UUID
	// Permission is the user's role in each of OrgIDs: "admin" (the default)
	// or "viewer".
	Permission string
}

func WithUser(args *UserArgs) APIOption {
	return func(o *apiOptions) {
		_, exists := o.users[args.ID]
		if exists {
			o.t.Fatalf("WithUser: duplicate user ID %q", args.ID)
		}

		o.users[args.ID] = testUser{
			Name:        args.Name,
			Email:       args.Email,
			OrgIDs:      args.OrgIDs,
			ExternalRef: args.ExternalRef,
			Permission:  args.Permission,
		}
	}
}

func WithClock(c clock.Clock) APIOption {
	return func(o *apiOptions) {
		o.clock = c
	}
}

func WithAPIKeyMaxExpiresIn(d time.Duration) APIOption {
	return func(o *apiOptions) {
		o.apiKeyMaxExpiry = d
	}
}

func Test_New_NegativeAPIKeyMaxExpiresIn(t *testing.T) {
	t.Parallel()

	_, err := organization.New(slog.Default(), &organization.Config{APIKeyMaxExpiresIn: -time.Hour}, nil, nil, nil)
	require.ErrorContains(t, err, "must not be negative")
}

// WithAuthz checks permissions against the OpenFGA at url (usually a fake)
// instead of allowing every call.
func WithAuthz(url string) APIOption {
	return func(o *apiOptions) {
		o.authzURL = url
	}
}

func WithIdempotency() APIOption {
	return func(o *apiOptions) {
		o.idempotency = true
	}
}

// WithKubeAPIProxy sets the kube-api-proxy URL, and the root URL that must
// come with it unless WithRootURL sets another.
func WithKubeAPIProxy(url string) APIOption {
	return func(o *apiOptions) {
		o.kubeAPIProxyURL = url
		if o.rootURL == "" {
			o.rootURL = "https://fundament.example.com"
		}
	}
}

// WithRootURL sets the installation's root URL (FUNDAMENT_URL).
func WithRootURL(url string) APIOption {
	return func(o *apiOptions) {
		o.rootURL = url
	}
}

func Test_New_KubeAPIProxyNeedsRootURL(t *testing.T) {
	t.Parallel()

	_, err := organization.New(slog.Default(), &organization.Config{KubeAPIProxyURL: "https://k8s-api.example.com"}, nil, nil, nil)
	require.ErrorContains(t, err, "FUNDAMENT_URL must be set when KUBE_API_PROXY_URL is")
}

func Test_New_InvalidRootURL(t *testing.T) {
	t.Parallel()

	_, err := organization.New(slog.Default(), &organization.Config{RootURL: "https://fundament.example.com/path"}, nil, nil, nil)
	require.ErrorContains(t, err, "FUNDAMENT_URL")
	require.ErrorContains(t, err, "must not have a path")
}

// WithPrometheusBackend sets the metrics backend selection: prometheusURL
// semantics match production ("mock" or "" for generated data, "per-shoot"
// for per-shoot resolution through the given Gardener client, or any other
// URL for one global backend).
func WithPrometheusBackend(prometheusURL string, g gardener.Client) APIOption {
	return func(o *apiOptions) {
		o.prometheusURL = prometheusURL
		o.gardenerClient = g
	}
}

// WithMockLogs serves the logs RPCs from the given mock client, as production
// does in mock mode.
func WithMockLogs(c *logs.MockClient) APIOption {
	return func(o *apiOptions) {
		o.mockLogsClient = c
	}
}

// WithLogsBackend sets the logs backend selection: logsURL semantics match
// production ("mock" or "" for generated data, "per-shoot" for per-shoot Vali
// resolution through the given Gardener client, or any other URL for one
// global Loki-API backend). A nil Gardener client leaves the one configured
// by other options in place.
func WithLogsBackend(logsURL string, g gardener.Client) APIOption {
	return func(o *apiOptions) {
		o.logsURL = logsURL
		if g != nil {
			o.gardenerClient = g
		}
	}
}

func newTestAPI(t *testing.T, options ...APIOption) *testEnv {
	opts := apiOptions{
		t:             t,
		organizations: make(map[uuid.UUID]string),
		users:         make(map[uuid.UUID]testUser),
	}
	for _, option := range options {
		option(&opts)
	}

	testLogger := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{
		Level: slog.LevelError,
	}))

	testDb, adminPool := createTestDB(t)

	jwtSecret := []byte(uuid.New().String())

	organizationCfg := &organization.Config{
		JWTSecret:          jwtSecret,
		CORSAllowedOrigins: []string{"*"},
		Clock:              opts.clock,
		KubeAPIProxyURL:    opts.kubeAPIProxyURL,
		RootURL:            opts.rootURL,
		PrometheusURL:      opts.prometheusURL,
		LogsURL:            opts.logsURL,
		GardenerClient:     opts.gardenerClient,
		MockLogsClient:     opts.mockLogsClient,
		APIKeyMaxExpiresIn: opts.apiKeyMaxExpiry,
	}

	var idempotencyStore *idempotency.Store
	if opts.idempotency {
		idempotencyStore = idempotency.NewStore(testDb.Pool, idempotency.Config{}, testLogger)
	}

	var authzClient *authz.Client
	if opts.authzURL != "" {
		store, storeErr := authz.NewStore(authz.Config{APIURL: opts.authzURL, StoreName: "fundament"})
		require.NoError(t, storeErr)
		authzClient = authz.NewClient(store)
	}

	organizationServer, err := organization.New(testLogger, organizationCfg, testDb, authzClient, idempotencyStore)
	require.NoError(t, err)

	ts := httptest.NewServer(organizationServer.Handler())
	t.Cleanup(ts.Close)

	for id, name := range opts.organizations {
		// Room for every cluster and pool a test wants to make: the defaults are
		// one cluster and no nodes. The quota tests overwrite these explicitly.
		_, err = adminPool.Exec(t.Context(),
			"INSERT INTO tenant.organizations (id, name, alias, quota_clusters) VALUES ($1, $2, $3, 100)",
			id, name, name,
		)
		require.NoError(t, err)
		_, err = adminPool.Exec(t.Context(), `
			INSERT INTO tenant.organization_machine_quotas (organization_id, region_machine_type_id, max_nodes)
			SELECT $1, catalog.region_machine_types.id, 100 FROM catalog.region_machine_types`,
			id,
		)
		require.NoError(t, err)
	}

	for id, user := range opts.users {
		// No address is NULL, as the authn-api stores it: users_uq_email keeps
		// one live user per address, and an empty string would be an address.
		_, err = adminPool.Exec(t.Context(),
			"INSERT INTO tenant.users (id, name, external_ref, email) VALUES ($1, $2, $3, NULLIF($4, ''))",
			id, user.Name, user.ExternalRef, user.Email,
		)
		require.NoError(t, err)

		permission := user.Permission
		if permission == "" {
			permission = "admin"
		}
		for _, orgID := range user.OrgIDs {
			_, err = adminPool.Exec(t.Context(),
				"INSERT INTO tenant.organizations_users (organization_id, user_id, permission, status) VALUES ($1, $2, $3, 'accepted')",
				orgID, id, permission,
			)
			require.NoError(t, err)
		}

	}

	return &testEnv{
		server:    ts,
		adminPool: adminPool,
		jwtSecret: jwtSecret,
		orgs:      opts.organizations,
		users:     opts.users,
	}
}

func createTestDB(t *testing.T) (*psqldb.DB, *pgxpool.Pool) {
	t.Helper()

	name := testNameToDbName(t.Name())
	createTestDatabase(t, name)

	testLogger := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{
		Level: slog.LevelError,
	}))

	dbCfg := psqldb.Config{
		URL: fmt.Sprintf("postgres://fun_fundament_api@localhost:%d/%s?sslmode=disable", testDBPort, name),
	}
	testDb, err := organization.NewDB(t.Context(), testLogger, dbCfg)
	require.NoError(t, err)

	t.Cleanup(testDb.Close)

	adminPool, err := pgxpool.New(t.Context(), fmt.Sprintf(
		"postgres://postgres:postgres@localhost:%d/%s?sslmode=disable",
		testDBPort, name,
	))
	require.NoError(t, err)
	t.Cleanup(adminPool.Close)

	return testDb, adminPool
}

func createTestDatabase(t *testing.T, name string) {
	t.Helper()

	adminURL := fmt.Sprintf("postgres://postgres:postgres@localhost:%d/postgres?sslmode=disable", testDBPort)

	adminPool, err := pgxpool.New(context.Background(), adminURL)
	require.NoError(t, err)
	defer adminPool.Close()

	_, err = adminPool.Exec(context.Background(), fmt.Sprintf(`DROP DATABASE IF EXISTS %q WITH (FORCE)`, name))
	require.NoError(t, err)

	_, err = adminPool.Exec(context.Background(), fmt.Sprintf(`CREATE DATABASE %q TEMPLATE fundament`, name))
	require.NoError(t, err)
}

func testNameToDbName(testName string) string {
	name := strings.ToLower(testName)
	name = regexp.MustCompile(`[^a-z0-9]+`).ReplaceAllString(name, "_")
	name = strings.Trim(name, "_")

	if len(name) > 63 {
		name = name[:63]
	}

	return name
}

func (e *testEnv) createAuthnToken(t *testing.T, userID uuid.UUID) string {
	t.Helper()

	user, ok := e.users[userID]
	require.True(t, ok, "user %s not found in test env", userID)

	now := time.Now()

	claims := auth.Claims{
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer:    "fundament-authn-api",
			Subject:   userID.String(),
			Audience:  jwt.ClaimStrings{auth.TokenTypeUser},
			IssuedAt:  jwt.NewNumericDate(now),
			ExpiresAt: jwt.NewNumericDate(now.Add(time.Hour)),
		},
		OrganizationIDs: user.OrgIDs,
		Name:            user.Name,
	}

	token := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	signed, err := token.SignedString(e.jwtSecret)
	require.NoError(t, err)

	return signed
}
