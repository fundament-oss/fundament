package pluginmachinery

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/fundament-oss/fundament/cluster-worker/pkg/client/shoot"
	"github.com/fundament-oss/fundament/cluster-worker/pkg/handler"
	"github.com/fundament-oss/fundament/cluster-worker/pkg/handler/pluginmachinery/manifests"
)

func testLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelError}))
}

func TestConfigEnabled(t *testing.T) {
	t.Parallel()
	assert.False(t, Config{}.Enabled())
	assert.False(t, Config{ControllerImage: "img"}.Enabled())
	assert.False(t, Config{CatalogAPIURL: "url"}.Enabled())
	assert.False(t, Config{ControllerImage: "img", CatalogAPIURL: "url"}.Enabled(), "authn-api URL is required since FUN-22")
	assert.True(t, Config{ControllerImage: "img", CatalogAPIURL: "url", AuthnAPIURL: "authn"}.Enabled())
}

func TestSyncRejectsUnexpectedEntity(t *testing.T) {
	t.Parallel()
	h := &Handler{
		shoot:  shoot.NewMockShootAccess(testLogger()),
		cfg:    Config{ControllerImage: "img", CatalogAPIURL: "url", AuthnAPIURL: "authn"},
		logger: testLogger(),
	}

	err := h.Sync(context.Background(), uuid.New(), handler.SyncContext{EntityType: handler.EntityOrgUser})
	require.Error(t, err)
}

// With no image/URL configured the handler must no-op without touching the
// database or the shoot — mock-gardener and PR environments have neither.
func TestDisabledConfigNoOps(t *testing.T) {
	t.Parallel()
	mock := shoot.NewMockShootAccess(testLogger())
	// queries deliberately nil: a disabled handler must return before any DB use.
	h := &Handler{shoot: mock, cfg: Config{}, logger: testLogger()}

	err := h.Sync(context.Background(), uuid.New(), handler.SyncContext{EntityType: handler.EntityCluster})
	require.NoError(t, err)
	err = h.Reconcile(context.Background())
	require.NoError(t, err)

	assert.Empty(t, mock.CRDs)
	assert.Empty(t, mock.ValidatingAdmissionPolicies)
	assert.Empty(t, mock.ValidatingAdmissionPolicyBindings)
	assert.Empty(t, mock.Deployments)
}

func testDeploymentParams(clusterID uuid.UUID) *manifests.DeploymentParams {
	return &manifests.DeploymentParams{
		Image:          "img",
		ClusterID:      clusterID.String(),
		OrganizationID: uuid.New().String(),
		CatalogAPIURL:  "url",
		AuthnAPIURL:    "authn",
	}
}

func TestApplyPutsMachineryAndInstalledByGuardOnShoot(t *testing.T) {
	t.Parallel()
	mock := shoot.NewMockShootAccess(testLogger())
	h := &Handler{shoot: mock, logger: testLogger()}
	clusterID := uuid.New()

	err := h.apply(context.Background(), clusterID, testDeploymentParams(clusterID))
	require.NoError(t, err)

	assert.Contains(t, mock.CRDs[clusterID], "plugininstallations.plugins.fundament.io")
	assert.Contains(t, mock.Deployments[clusterID], manifests.Namespace+"/"+manifests.DeploymentName)
	assert.Equal(t, manifests.InstalledByPolicy(), mock.ValidatingAdmissionPolicies[clusterID][manifests.InstalledByPolicyName])
	assert.Equal(t, manifests.InstalledByPolicyBinding(), mock.ValidatingAdmissionPolicyBindings[clusterID][manifests.InstalledByPolicyName])
}

// A shoot that cannot take the admission policy (Kubernetes before 1.30) must
// still get a working plugin-controller: the policy only guards who is named
// as installer, plugins do not depend on it.
func TestApplyKeepsControllerWhenAdmissionPolicyFails(t *testing.T) {
	t.Parallel()
	mock := shoot.NewMockShootAccess(testLogger())
	mock.EnsureAdmissionPolicyError = errors.New("the server could not find the requested resource")
	h := &Handler{shoot: mock, logger: testLogger()}
	clusterID := uuid.New()

	err := h.apply(context.Background(), clusterID, testDeploymentParams(clusterID))
	require.Error(t, err)

	assert.Contains(t, mock.Deployments[clusterID], manifests.Namespace+"/"+manifests.DeploymentName)
}
