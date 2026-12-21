package organization_test

import (
	"context"
	"strings"
	"testing"

	"connectrpc.com/connect"
	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd"

	organizationv1 "github.com/fundament-oss/fundament/organization-api/pkg/proto/gen/v1"
	"github.com/fundament-oss/fundament/organization-api/pkg/proto/gen/v1/organizationv1connect"
)

func Test_GetKubeconfig_BeforeReady(t *testing.T) {
	t.Parallel()

	orgID := uuid.New()
	userID := uuid.New()

	env := newTestAPI(t,
		WithOrganization(orgID, "test-org"),
		WithUser(&UserArgs{
			ID:     userID,
			Name:   "test-user",
			OrgIDs: []uuid.UUID{orgID},
		}),
		WithKubeAPIProxy("https://k8s-api.example.com"),
	)

	token := env.createAuthnToken(t, userID)
	client := organizationv1connect.NewClusterServiceClient(env.server.Client(), env.server.URL)

	createReq := organizationv1.CreateClusterRequest_builder{
		Name:              "new-cluster",
		Region:            "eu-west-1",
		KubernetesVersion: "1.28",
	}.Build()
	createCtx, createCallInfo := connect.NewClientContext(context.Background())
	createCallInfo.RequestHeader().Set("Authorization", "Bearer "+token)
	createCallInfo.RequestHeader().Set("Fun-Organization", orgID.String())

	createRes, err := client.CreateCluster(createCtx, createReq)
	require.NoError(t, err)
	clusterID := createRes.GetClusterId()

	kcReq := organizationv1.GetKubeconfigRequest_builder{ClusterId: clusterID}.Build()
	kcCtx, kcCallInfo := connect.NewClientContext(context.Background())
	kcCallInfo.RequestHeader().Set("Authorization", "Bearer "+token)
	kcCallInfo.RequestHeader().Set("Fun-Organization", orgID.String())

	// No shoot status yet: the kubeconfig is available from creation on.
	res, err := client.GetKubeconfig(kcCtx, kcReq)
	require.NoError(t, err)
	assert.Contains(t, res.GetKubeconfigContent(), "server: https://k8s-api.example.com/clusters/"+clusterID)

	// A soft-deleted cluster has no kubeconfig.
	_, err = env.adminPool.Exec(t.Context(),
		"UPDATE tenant.clusters SET deleted = now() WHERE id = $1",
		clusterID,
	)
	require.NoError(t, err)

	_, err = client.GetKubeconfig(kcCtx, kcReq)
	var connectErr *connect.Error
	require.ErrorAs(t, err, &connectErr)
	assert.Equal(t, connect.CodeNotFound, connectErr.Code())
}

func Test_GetKubeconfig_Ready(t *testing.T) {
	t.Parallel()

	orgID := uuid.New()
	userID := uuid.New()

	env := newTestAPI(t,
		WithOrganization(orgID, "test-org"),
		WithUser(&UserArgs{
			ID:     userID,
			Name:   "test-user",
			OrgIDs: []uuid.UUID{orgID},
		}),
		// Written as an operator might; kubeconfigs carry the canonical form
		// that functl keys its contexts by.
		WithRootURL("https://Fundament-PoC.nl:443/"),
		WithKubeAPIProxy("https://k8s-api.example.com"),
	)

	token := env.createAuthnToken(t, userID)

	client := organizationv1connect.NewClusterServiceClient(env.server.Client(), env.server.URL)

	// Create a cluster.
	createReq := organizationv1.CreateClusterRequest_builder{
		Name:              "ready-cluster",
		Region:            "eu-west-1",
		KubernetesVersion: "1.28",
	}.Build()
	createCtx, createCallInfo := connect.NewClientContext(context.Background())
	createCallInfo.RequestHeader().Set("Authorization", "Bearer "+token)
	createCallInfo.RequestHeader().Set("Fun-Organization", orgID.String())

	createRes, err := client.CreateCluster(createCtx, createReq)
	require.NoError(t, err)

	clusterID := createRes.GetClusterId()

	// Simulate shoot becoming ready.
	_, err = env.adminPool.Exec(t.Context(),
		"UPDATE tenant.clusters SET shoot_status = 'ready' WHERE id = $1",
		clusterID,
	)
	require.NoError(t, err)

	// Now GetKubeconfig should succeed.
	kcReq := organizationv1.GetKubeconfigRequest_builder{
		ClusterId: clusterID,
	}.Build()
	kcCtx, kcCallInfo := connect.NewClientContext(context.Background())
	kcCallInfo.RequestHeader().Set("Authorization", "Bearer "+token)
	kcCallInfo.RequestHeader().Set("Fun-Organization", orgID.String())

	res, err := client.GetKubeconfig(kcCtx, kcReq)
	require.NoError(t, err)

	kc := res.GetKubeconfigContent()

	// Kubeconfig should point at the proxy.
	assert.Contains(t, kc, "server: https://k8s-api.example.com/clusters/"+clusterID)
	assert.NotContains(t, kc, "insecure-skip-tls-verify")
	cfg, err := clientcmd.Load([]byte(kc))
	require.NoError(t, err, "a loadable kubeconfig")
	const name = "test-org--ready-cluster--fundament-poc-nl"
	assert.Equal(t, name, cfg.CurrentContext, "entries named <org>--<cluster>--<host>")
	require.Contains(t, cfg.Contexts, name)
	assert.Equal(t, name, cfg.Contexts[name].Cluster)
	assert.Equal(t, name, cfg.Contexts[name].AuthInfo)
	require.Contains(t, cfg.AuthInfos, name)
	exec := cfg.AuthInfos[name].Exec
	require.NotNil(t, exec)
	require.Len(t, exec.Env, 4)
	assert.Equal(t, "FUNCTL_URL", exec.Env[0].Name, "the kubeconfig names its installation")
	assert.Equal(t, "https://fundament-poc.nl", exec.Env[0].Value)
	for i, name := range []string{"FUNCTL_API_ENDPOINT", "FUNCTL_AUTHN_URL", "FUNCTL_REGISTRY_URL"} {
		assert.Equal(t, name, exec.Env[i+1].Name, "the shell's endpoints do not get this installation's key")
		assert.Empty(t, exec.Env[i+1].Value, name)
	}
	assert.NotContains(t, kc, "fundament-"+clusterID, "no uuid-based entry names")
	assert.Contains(t, kc, "command: functl")
	assert.Contains(t, kc, "- cluster")
	assert.Contains(t, kc, "- token")
	assert.Contains(t, kc, "- "+clusterID)
	assert.Contains(t, kc, "client.authentication.k8s.io/v1")

	// Verify it's valid YAML (basic structure check).
	assert.True(t, strings.HasPrefix(kc, "apiVersion: v1"))
}
