package overview_test

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/encoding/protojson"

	"github.com/fundament-oss/fundament/platform-api/internal/testpg"
	"github.com/fundament-oss/fundament/platform-api/pkg/overview"
	platformv1 "github.com/fundament-oss/fundament/platform-api/pkg/proto/gen/platform/v1"
	"github.com/fundament-oss/fundament/platform-api/pkg/proto/gen/platform/v1/platformv1connect"
)

const (
	consoleOrigin = "https://console.fundament.localhost:8443"
	cacheTTL      = time.Minute
)

// newServer serves the overview over a pool connected as the public role, so
// every read goes through its (absent) table grants.
func newServer(t *testing.T, env *testpg.Env) *httptest.Server {
	t.Helper()
	return newServerWithClock(t, env, time.Now)
}

// newServerWithClock is newServer on a clock the test controls, so the TTL
// passes without sleeping and without racing a busy CI worker.
func newServerWithClock(t *testing.T, env *testpg.Env, clock func() time.Time) *httptest.Server {
	t.Helper()
	server := overview.New(slog.New(slog.DiscardHandler), env.RolePool(t, "fun_platform_public_api"), overview.Config{
		CORSAllowedOrigins: []string{consoleOrigin},
		CacheTTL:           cacheTTL,
	})
	server.SetClock(clock)
	ts := httptest.NewServer(server.Handler())
	t.Cleanup(ts.Close)
	return ts
}

// fakeClock is read by the server's handler goroutines and moved by the test.
type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

// getOverview calls the RPC the way the console does: an anonymous HTTP GET.
func getOverview(t *testing.T, ts *httptest.Server) (*platformv1.GetPlatformOverviewResponse, http.Header, string) {
	t.Helper()

	query := url.Values{"connect": {"v1"}, "encoding": {"json"}, "message": {"{}"}}
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet,
		ts.URL+platformv1connect.OverviewServiceGetPlatformOverviewProcedure+"?"+query.Encode(), http.NoBody)
	require.NoError(t, err)

	resp, err := ts.Client().Do(req)
	require.NoError(t, err)
	t.Cleanup(func() { _ = resp.Body.Close() })
	body, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(body))

	out := &platformv1.GetPlatformOverviewResponse{}
	require.NoError(t, protojson.Unmarshal(body, out))
	return out, resp.Header, string(body)
}

func findOrganization(resp *platformv1.GetPlatformOverviewResponse, name string) *platformv1.OrganizationOverview {
	for _, o := range resp.GetOrganizations() {
		if o.GetName() == name {
			return o
		}
	}
	return nil
}

// A deleted row at any level stops counting, and so does everything under it.
func TestOverviewCountsLiveRowsOnly(t *testing.T) {
	env := testpg.NewEnv(t, testDBPort)
	seed := env.Seed(t)

	org := seed.Organization("counted", "Counted Org")
	seed.ListPublicly(org)
	cluster := seed.Cluster(org, "live")
	project := seed.Project(cluster, "live-project")
	seed.Namespace(project, "ns-live-1")
	seed.Namespace(project, "ns-live-2")
	seed.SoftDelete("namespaces", seed.Namespace(project, "ns-deleted"))

	// Deletes go bottom-up: the verify_deleted triggers refuse a project with
	// live namespaces and a cluster with live projects.
	deletedProject := seed.Project(cluster, "deleted-project")
	seed.SoftDelete("namespaces", seed.Namespace(deletedProject, "ns-under-deleted-project"))
	seed.SoftDelete("projects", deletedProject)

	deletedCluster := seed.Cluster(org, "deleted")
	underDeleted := seed.Project(deletedCluster, "project-under-deleted-cluster")
	seed.SoftDelete("namespaces", seed.Namespace(underDeleted, "ns-under-deleted-cluster"))
	seed.SoftDelete("projects", underDeleted)
	seed.SoftDelete("clusters", deletedCluster)

	// No trigger guards an organization, so a deleted one can still hold live
	// clusters; they must not count either.
	gone := seed.Organization("gone", "Gone Org")
	seed.ListPublicly(gone)
	seed.Cluster(gone, "orphaned")
	seed.SoftDelete("organizations", gone)

	// Unlisted organizations go out unnamed, so listing the system
	// organization is what lets the check below see it if it ever leaks in.
	seed.ListPublicly(testpg.SystemOrganizationID)

	resp, _, _ := getOverview(t, newServer(t, env))

	got := findOrganization(resp, "counted")
	require.NotNil(t, got)
	assert.Equal(t, "Counted Org", got.GetAlias())
	assert.Equal(t, int32(1), got.GetClusters())
	assert.Equal(t, int32(1), got.GetProjects())
	assert.Equal(t, int32(2), got.GetNamespaces())

	assert.Nil(t, findOrganization(resp, "gone"), "a deleted organization is not listed")
	assert.Nil(t, findOrganization(resp, "system"), "the seeded system organization is no tenant")

	var clusters, projects, namespaces int32
	for _, o := range resp.GetOrganizations() {
		clusters += o.GetClusters()
		projects += o.GetProjects()
		namespaces += o.GetNamespaces()
	}
	totals := resp.GetTotals()
	assert.Len(t, resp.GetOrganizations(), int(totals.GetOrganizations()))
	assert.Equal(t, clusters, totals.GetClusters())
	assert.Equal(t, projects, totals.GetProjects())
	assert.Equal(t, namespaces, totals.GetNamespaces())
	assert.NotNil(t, resp.GetGeneratedAt())
}

// Every live organization is counted (FUN-23), but only one that set
// listed_publicly is named: the others go out without name and alias, and the
// rows are ordered by size, not by anything that would hint at who they are.
func TestOverviewNamesListedOrganizationsOnly(t *testing.T) {
	env := testpg.NewEnv(t, testDBPort)
	seed := env.Seed(t)
	seed.ClearOrganizations()

	listed := seed.Organization("listed-org", "Listed Org")
	seed.ListPublicly(listed)
	seed.Cluster(listed, "listed-cluster")
	unlisted := seed.Organization("unlisted-org", "Unlisted Org")
	seed.Cluster(unlisted, "unlisted-cluster-1")
	seed.Cluster(unlisted, "unlisted-cluster-2")

	resp, _, body := getOverview(t, newServer(t, env))

	organizations := resp.GetOrganizations()
	require.Len(t, organizations, 2)

	// The unlisted organization runs more clusters, so it comes first.
	assert.Empty(t, organizations[0].GetName())
	assert.Empty(t, organizations[0].GetAlias())
	assert.Equal(t, int32(2), organizations[0].GetClusters())

	assert.Equal(t, "listed-org", organizations[1].GetName())
	assert.Equal(t, "Listed Org", organizations[1].GetAlias())
	assert.Equal(t, int32(1), organizations[1].GetClusters())

	assert.NotContains(t, body, "unlisted-org")
	assert.NotContains(t, body, "Unlisted Org")

	totals := resp.GetTotals()
	assert.Equal(t, int32(2), totals.GetOrganizations())
	assert.Equal(t, int32(3), totals.GetClusters())
}

// The page shows names and counts only: nothing that names a cluster,
// project or namespace, and no ids.
func TestOverviewExposesNoNamesOrIDs(t *testing.T) {
	env := testpg.NewEnv(t, testDBPort)
	seed := env.Seed(t)

	org := seed.Organization("visible-org", "Visible Org")
	seed.ListPublicly(org)
	cluster := seed.Cluster(org, "secret-cluster-name")
	project := seed.Project(cluster, "secret-project-name")
	namespace := seed.Namespace(project, "secret-namespace-name")

	_, _, body := getOverview(t, newServer(t, env))

	assert.Contains(t, body, "visible-org")
	for _, secret := range []string{
		"secret-cluster-name", "secret-project-name", "secret-namespace-name",
		org.String(), cluster.String(), project.String(), namespace.String(),
	} {
		assert.NotContains(t, body, secret)
	}
}

// Within the TTL every caller gets the same read, and browsers and proxies
// are told they may cache it for what is left of the TTL.
func TestOverviewIsCached(t *testing.T) {
	env := testpg.NewEnv(t, testDBPort)
	seed := env.Seed(t)
	org := seed.Organization("cached", "Cached Org")
	seed.ListPublicly(org)
	seed.Cluster(org, "first")

	clock := &fakeClock{now: time.Now()}
	ts := newServerWithClock(t, env, clock.Now)
	first, header, _ := getOverview(t, ts)
	assert.Equal(t, "public, max-age=60", header.Get("Cache-Control"))

	seed.Cluster(org, "second")
	second, _, _ := getOverview(t, ts)
	assert.Equal(t, int32(1), findOrganization(second, "cached").GetClusters(), "served from the cache")
	assert.Equal(t, first.GetGeneratedAt().AsTime(), second.GetGeneratedAt().AsTime())

	// A cached answer is advertised for what remains of the TTL, not afresh.
	clock.Advance(cacheTTL - 1500*time.Millisecond)
	_, header, _ = getOverview(t, ts)
	assert.Equal(t, "public, max-age=2", header.Get("Cache-Control"))

	// Once the TTL has passed the server reads again.
	clock.Advance(1500 * time.Millisecond)
	fresh, header, _ := getOverview(t, ts)
	assert.Equal(t, int32(2), findOrganization(fresh, "cached").GetClusters())
	assert.Equal(t, "public, max-age=60", header.Get("Cache-Control"))
}

// The console calls without credentials, so CORS allows its origin and never
// credentials.
func TestOverviewCORS(t *testing.T) {
	env := testpg.NewEnv(t, testDBPort)
	ts := newServer(t, env)

	req, err := http.NewRequestWithContext(t.Context(), http.MethodOptions,
		ts.URL+platformv1connect.OverviewServiceGetPlatformOverviewProcedure, http.NoBody)
	require.NoError(t, err)
	req.Header.Set("Origin", consoleOrigin)
	req.Header.Set("Access-Control-Request-Method", http.MethodGet)

	resp, err := ts.Client().Do(req)
	require.NoError(t, err)
	t.Cleanup(func() { _ = resp.Body.Close() })

	assert.Equal(t, consoleOrigin, resp.Header.Get("Access-Control-Allow-Origin"))
	assert.Empty(t, resp.Header.Get("Access-Control-Allow-Credentials"))
}
