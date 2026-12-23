package admin_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	adminv1 "github.com/fundament-oss/fundament/marketplace-admin-api/pkg/proto/gen/admin/v1"
)

func seedMenuIcons(t *testing.T, env *testEnv, versionID uuid.UUID, menuIcons string) {
	t.Helper()

	_, err := env.superPool.Exec(context.Background(),
		`UPDATE appstore.plugin_definitions SET menu_icons = $2::jsonb WHERE id = $1`, versionID, menuIcons)
	require.NoError(t, err)
}

func seedListingLogo(t *testing.T, env *testEnv, pluginID uuid.UUID, logo, logoDark string) {
	t.Helper()

	_, err := env.superPool.Exec(context.Background(),
		`UPDATE appstore.plugins SET logo = $2, logo_dark = $3 WHERE id = $1`, pluginID, logo, logoDark)
	require.NoError(t, err)
}

func TestGetPluginVersion_ReturnsIcons(t *testing.T) {
	env := newTestEnv(t)
	orgID := seedOrganization(t, env, "org-"+uuid.NewString()[:8])
	pluginID := seedPlugin(t, env, orgID, "cert-manager")
	versionID := seedVersion(t, env, pluginID, "1.0.0", "draft")
	seedMenuIcons(t, env, versionID,
		`{"sha256:bbb":"data:image/svg+xml;base64,Qg==","sha256:aaa":"data:image/svg+xml;base64,QQ=="}`)

	client := newReviewer(t, env)
	resp, err := client.GetPluginVersion(context.Background(),
		adminv1.GetPluginVersionRequest_builder{PluginVersionId: versionID.String()}.Build())
	require.NoError(t, err)

	assert.Equal(t, []string{"data:image/svg+xml;base64,QQ==", "data:image/svg+xml;base64,Qg=="}, resp.GetVersion().GetMenuIcons())
}

func TestListSubmissions_ReturnsLogo(t *testing.T) {
	env := newTestEnv(t)
	seeded := seedPendingSubmission(t, env, "cert-manager")
	seedListingLogo(t, env, seeded.pluginID, "data:image/svg+xml;base64,UEVORElORw==", "data:image/svg+xml;base64,UEVORElORy1EQVJL")

	client := newReviewer(t, env)
	resp, err := client.ListSubmissions(context.Background(), adminv1.ListSubmissionsRequest_builder{}.Build())
	require.NoError(t, err)

	require.Len(t, resp.GetSubmissions(), 1)
	submission := resp.GetSubmissions()[0]
	assert.Equal(t, "data:image/svg+xml;base64,UEVORElORw==", submission.GetLogo())
	assert.Equal(t, "data:image/svg+xml;base64,UEVORElORy1EQVJL", submission.GetLogoDark())
}
