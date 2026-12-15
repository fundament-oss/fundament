package overview_test

import (
	"errors"
	"testing"

	"github.com/jackc/pgerrcode"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/fundament-oss/fundament/common/dbversion"
	"github.com/fundament-oss/fundament/platform-api/internal/testpg"
)

// These tests talk to Postgres as the public role, around the server. The
// handler tests prove what the service returns; these prove that even a
// compromised handler could read no more than the function hands out.

func isGrantDenied(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == pgerrcode.InsufficientPrivilege
}

func TestPublicRoleReadsNoTable(t *testing.T) {
	env := testpg.NewEnv(t, testDBPort)
	pool := env.RolePool(t, "fun_platform_public_api")

	for _, table := range []string{
		"tenant.organizations",
		"tenant.clusters",
		"tenant.projects",
		"tenant.namespaces",
		"tenant.cluster_snapshots",
		"tenant.gardener_shoots",
		"tenant.users",
	} {
		_, err := pool.Exec(t.Context(), "SELECT 1 FROM "+table+" LIMIT 1")
		require.Error(t, err, table)
		assert.True(t, isGrantDenied(err), "%s: expected insufficient_privilege, got %v", table, err)
	}

	_, err := pool.Exec(t.Context(), `INSERT INTO tenant.organizations (name, alias) VALUES ('rogue', 'Rogue')`)
	require.Error(t, err)
	assert.True(t, isGrantDenied(err), "expected insufficient_privilege, got %v", err)
}

func TestPublicRoleRunsOverviewFunction(t *testing.T) {
	env := testpg.NewEnv(t, testDBPort)
	seed := env.Seed(t)
	seed.ClearOrganizations()
	seed.ListPublicly(seed.Organization("listed", "Listed"))
	seed.Organization("unlisted", "Unlisted")
	pool := env.RolePool(t, "fun_platform_public_api")

	rows, err := pool.Query(t.Context(), `SELECT organization_name FROM tenant.platform_overview()`)
	require.NoError(t, err)
	names, err := pgx.CollectRows(rows, pgx.RowTo[*string])
	require.NoError(t, err)
	require.Len(t, names, 2)
	assert.ElementsMatch(t, []*string{new("listed"), nil}, names)

	// The binary refuses to start against an unknown schema, so the role must
	// be able to read the migration version.
	require.NoError(t, dbversion.AssertLatestVersion(t.Context(), pool))
}

// The function is SECURITY DEFINER and reads across organizations, so EXECUTE
// is revoked from PUBLIC: a tenant-scoped role cannot use it to step past RLS.
func TestTenantRoleCannotRunOverviewFunction(t *testing.T) {
	env := testpg.NewEnv(t, testDBPort)
	_, err := env.RolePool(t, "fun_fundament_api").Exec(t.Context(), `SELECT * FROM tenant.platform_overview()`)
	require.Error(t, err)
	assert.True(t, isGrantDenied(err), "expected insufficient_privilege, got %v", err)
}
