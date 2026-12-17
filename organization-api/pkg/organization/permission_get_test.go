package organization_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"connectrpc.com/connect"
	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	organizationv1 "github.com/fundament-oss/fundament/organization-api/pkg/proto/gen/v1"
	"github.com/fundament-oss/fundament/organization-api/pkg/proto/gen/v1/organizationv1connect"
)

const fakeFGAStoreID = "01HZX5B9N3T7Q2W8E4R6Y1V0KM"

// fakeFGA answers Check, BatchCheck and ListObjects from allow, so a test
// spells out what each user may do rather than loading the model.
type fakeFGA struct {
	mu          sync.Mutex
	allow       func(user, relation, object string) bool
	listObjects func(user, relation, objectType string) []string
	batchChecks int
	// listed is each relation ListObjects was asked for, in order of arrival.
	listed []string
}

func newFakeFGA(t *testing.T, f *fakeFGA) *httptest.Server {
	t.Helper()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		prefix := "/stores/" + fakeFGAStoreID + "/"

		var body map[string]any
		if r.Method == http.MethodPost {
			assert.NoError(t, json.NewDecoder(r.Body).Decode(&body))
		}

		f.mu.Lock()
		defer f.mu.Unlock()

		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/stores":
			assert.NoError(t, json.NewEncoder(w).Encode(map[string]any{
				"stores": []map[string]any{{"id": fakeFGAStoreID, "name": "fundament",
					"created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z"}},
			}))
		case r.URL.Path == prefix+"check":
			key, _ := body["tuple_key"].(map[string]any)
			assert.NoError(t, json.NewEncoder(w).Encode(map[string]any{"allowed": f.allowTuple(key)}))
		case r.URL.Path == prefix+"batch-check":
			f.batchChecks++
			results := map[string]any{}
			checks, _ := body["checks"].([]any)
			for _, c := range checks {
				check, _ := c.(map[string]any)
				key, _ := check["tuple_key"].(map[string]any)
				id, _ := check["correlation_id"].(string)
				results[id] = map[string]any{"allowed": f.allowTuple(key)}
			}
			assert.NoError(t, json.NewEncoder(w).Encode(map[string]any{"result": results}))
		case r.URL.Path == prefix+"list-objects":
			user, _ := body["user"].(string)
			relation, _ := body["relation"].(string)
			objectType, _ := body["type"].(string)
			f.listed = append(f.listed, relation)
			var objects []string
			if f.listObjects != nil {
				objects = f.listObjects(user, relation, objectType)
			}
			assert.NoError(t, json.NewEncoder(w).Encode(map[string]any{"objects": objects}))
		default:
			assert.Failf(t, "unexpected request", "%s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)

	return srv
}

func (f *fakeFGA) allowTuple(key map[string]any) bool {
	user, _ := key["user"].(string)
	relation, _ := key["relation"].(string)
	object, _ := key["object"].(string)
	return f.allow(user, relation, object)
}

// permissionEnv is an organization with an admin, two viewers, a cluster and
// two projects on it; the viewer is project admin of the first project only,
// the outsider is in no project. A second organization, with an admin of its
// own, has a cluster and a project too.
type permissionEnv struct {
	env          *testEnv
	fga          *fakeFGA
	orgID        uuid.UUID
	otherOrgID   uuid.UUID
	adminID      uuid.UUID
	otherAdminID uuid.UUID
	viewerID     uuid.UUID
	outsiderID   uuid.UUID
	clusterID    string
	memberOf     string // the project the viewer is in
	notMemberOf  string // the project the viewer is not in
	otherOrgProj string // the project of the other organization
}

func newPermissionEnv(t *testing.T) *permissionEnv {
	t.Helper()

	p := &permissionEnv{
		orgID:        uuid.New(),
		otherOrgID:   uuid.New(),
		adminID:      uuid.New(),
		otherAdminID: uuid.New(),
		viewerID:     uuid.New(),
		outsiderID:   uuid.New(),
	}

	// The roles, as the model gives them: an organization admin may do
	// anything; a viewer may view the organization and its clusters, create API
	// keys, and do what a project admin does in the project they are in.
	p.fga = &fakeFGA{
		allow: func(user, relation, object string) bool {
			if user == "user:"+p.adminID.String() || user == "user:"+p.otherAdminID.String() {
				return true
			}
			isViewer := user == "user:"+p.viewerID.String()
			if !isViewer && user != "user:"+p.outsiderID.String() {
				return false
			}
			switch {
			case strings.HasPrefix(object, "organization:"):
				return relation == "can_view" || relation == "can_create_apikey"
			case strings.HasPrefix(object, "cluster:"):
				return relation == "can_view"
			case isViewer && p.memberOf != "" && object == "project:"+p.memberOf:
				return true
			default:
				return false
			}
		},
		// The viewer is project admin of memberOf, so each of these relations
		// lists it; OpenFGA lists the other organization's project too. Any
		// other relation is not one GetOrganizationPermissions should ask for.
		listObjects: func(user, relation, objectType string) []string {
			switch relation {
			case "can_view", "can_create_namespace", "can_manage_members":
			default:
				assert.Failf(t, "unexpected ListObjects relation", "%s on %s", relation, objectType)
				return nil
			}
			if user != "user:"+p.viewerID.String() || objectType != "project" {
				return nil
			}
			return []string{"project:" + p.memberOf, "project:" + p.otherOrgProj}
		},
	}
	fga := newFakeFGA(t, p.fga)

	p.env = newTestAPI(t,
		WithAuthz(fga.URL),
		WithOrganization(p.orgID, "test-org"),
		WithOrganization(p.otherOrgID, "other-org"),
		WithUser(&UserArgs{ID: p.adminID, Name: "admin", OrgIDs: []uuid.UUID{p.orgID}}),
		WithUser(&UserArgs{ID: p.viewerID, Name: "viewer", OrgIDs: []uuid.UUID{p.orgID}, Permission: "viewer"}),
		WithUser(&UserArgs{ID: p.outsiderID, Name: "outsider", OrgIDs: []uuid.UUID{p.orgID}, Permission: "viewer"}),
		WithUser(&UserArgs{ID: p.otherAdminID, Name: "other-admin", OrgIDs: []uuid.UUID{p.otherOrgID}}),
	)

	clusters := organizationv1connect.NewClusterServiceClient(p.env.server.Client(), p.env.server.URL)
	projects := organizationv1connect.NewProjectServiceClient(p.env.server.Client(), p.env.server.URL)

	otherCtx := p.ctxIn(t, p.otherAdminID, p.otherOrgID)
	otherCluster, err := clusters.CreateCluster(otherCtx, organizationv1.CreateClusterRequest_builder{
		Name:              "cluster-b",
		Region:            "eu-west-1",
		KubernetesVersion: "1.28",
	}.Build())
	require.NoError(t, err)
	otherProject, err := projects.CreateProject(otherCtx, organizationv1.CreateProjectRequest_builder{
		ClusterId: otherCluster.GetClusterId(),
		Name:      "elsewhere",
	}.Build())
	require.NoError(t, err)
	p.otherOrgProj = otherProject.GetProjectId()

	ctx := p.ctx(t, p.adminID)
	cluster, err := clusters.CreateCluster(ctx, organizationv1.CreateClusterRequest_builder{
		Name:              "cluster-a",
		Region:            "eu-west-1",
		KubernetesVersion: "1.28",
	}.Build())
	require.NoError(t, err)
	p.clusterID = cluster.GetClusterId()

	for _, name := range []string{"member", "other"} {
		project, err := projects.CreateProject(ctx, organizationv1.CreateProjectRequest_builder{
			ClusterId: p.clusterID,
			Name:      name,
		}.Build())
		require.NoError(t, err)
		if name == "member" {
			p.memberOf = project.GetProjectId()
		} else {
			p.notMemberOf = project.GetProjectId()
		}
	}

	_, err = p.env.adminPool.Exec(t.Context(),
		"INSERT INTO tenant.project_members (project_id, user_id, role) VALUES ($1, $2, 'admin')",
		p.memberOf, p.viewerID,
	)
	require.NoError(t, err)

	return p
}

func (p *permissionEnv) ctx(t *testing.T, userID uuid.UUID) context.Context {
	t.Helper()

	return p.ctxIn(t, userID, p.orgID)
}

func (p *permissionEnv) ctxIn(t *testing.T, userID, orgID uuid.UUID) context.Context {
	t.Helper()

	ctx, callInfo := connect.NewClientContext(context.Background())
	callInfo.RequestHeader().Set("Authorization", "Bearer "+p.env.createAuthnToken(t, userID))
	callInfo.RequestHeader().Set("Fun-Organization", orgID.String())
	return ctx
}

func (p *permissionEnv) client() organizationv1connect.PermissionServiceClient {
	return organizationv1connect.NewPermissionServiceClient(p.env.server.Client(), p.env.server.URL)
}

func Test_Permission_OrganizationAdmin(t *testing.T) {
	t.Parallel()
	p := newPermissionEnv(t)
	ctx := p.ctx(t, p.adminID)

	org, err := p.client().GetOrganizationPermissions(ctx, &organizationv1.GetOrganizationPermissionsRequest{})
	require.NoError(t, err)
	assert.True(t, org.GetCanEdit())
	assert.True(t, org.GetCanCreateCluster())
	assert.True(t, org.GetCanInviteMember())
	assert.True(t, org.GetCanEditMember())
	assert.True(t, org.GetCanDeleteMember())
	assert.True(t, org.GetCanCreateApiKey())
	assert.True(t, org.GetCanCreatePlugin())
	assert.True(t, org.GetCanViewLogs())
	assert.True(t, org.GetAllProjectsViewable())
	assert.Empty(t, org.GetViewableProjectIds())
	assert.True(t, org.GetCanCreateProject())
	assert.True(t, org.GetCanManagePlugins())
	// Project admin of every project, without a list from OpenFGA.
	assert.ElementsMatch(t, []string{p.memberOf, p.notMemberOf}, org.GetCanCreateNamespaceProjectIds())
	assert.ElementsMatch(t, []string{p.memberOf, p.notMemberOf}, org.GetCanManageMembersProjectIds())

	cluster, err := p.client().GetClusterPermissions(ctx,
		organizationv1.GetClusterPermissionsRequest_builder{ClusterId: p.clusterID}.Build())
	require.NoError(t, err)
	assert.True(t, cluster.GetCanEdit())
	assert.True(t, cluster.GetCanDelete())
	assert.True(t, cluster.GetCanCreateNodePool())
	assert.True(t, cluster.GetCanCreateProject())
	assert.True(t, cluster.GetCanViewLogs())
	assert.True(t, cluster.GetCanUseKubeconfig())
	assert.True(t, cluster.GetCanManagePlugins())

	project, err := p.client().GetProjectPermissions(ctx,
		organizationv1.GetProjectPermissionsRequest_builder{ProjectId: p.notMemberOf}.Build())
	require.NoError(t, err)
	assert.True(t, project.GetCanView())
	assert.True(t, project.GetCanEdit())
	assert.True(t, project.GetCanDelete())
	assert.True(t, project.GetCanManageMembers())
	assert.True(t, project.GetCanCreateNamespace())
}

func Test_Permission_OrganizationViewer(t *testing.T) {
	t.Parallel()
	p := newPermissionEnv(t)
	ctx := p.ctx(t, p.viewerID)

	org, err := p.client().GetOrganizationPermissions(ctx, &organizationv1.GetOrganizationPermissionsRequest{})
	require.NoError(t, err)
	assert.False(t, org.GetCanEdit())
	assert.False(t, org.GetCanCreateCluster())
	assert.False(t, org.GetCanInviteMember())
	assert.False(t, org.GetCanEditMember())
	assert.False(t, org.GetCanDeleteMember())
	assert.True(t, org.GetCanCreateApiKey())
	assert.False(t, org.GetCanCreatePlugin())
	assert.False(t, org.GetCanViewLogs())
	assert.False(t, org.GetAllProjectsViewable())
	// The project from another organization that OpenFGA also lists is left out.
	assert.Equal(t, []string{p.memberOf}, org.GetViewableProjectIds())
	assert.False(t, org.GetCanCreateProject())
	assert.False(t, org.GetCanManagePlugins())
	assert.Equal(t, []string{p.memberOf}, org.GetCanCreateNamespaceProjectIds())
	assert.Equal(t, []string{p.memberOf}, org.GetCanManageMembersProjectIds())
	p.fga.mu.Lock()
	assert.ElementsMatch(t, []string{"can_view", "can_create_namespace", "can_manage_members"}, p.fga.listed)
	p.fga.mu.Unlock()

	// In a project of this cluster, so a ServiceAccount, but no cluster-wide access.
	cluster, err := p.client().GetClusterPermissions(ctx,
		organizationv1.GetClusterPermissionsRequest_builder{ClusterId: p.clusterID}.Build())
	require.NoError(t, err)
	assert.False(t, cluster.GetCanEdit())
	assert.False(t, cluster.GetCanDelete())
	assert.False(t, cluster.GetCanCreateNodePool())
	assert.False(t, cluster.GetCanCreateProject())
	assert.False(t, cluster.GetCanViewLogs())
	assert.True(t, cluster.GetCanUseKubeconfig())
	assert.False(t, cluster.GetCanManagePlugins())

	member, err := p.client().GetProjectPermissions(ctx,
		organizationv1.GetProjectPermissionsRequest_builder{ProjectId: p.memberOf}.Build())
	require.NoError(t, err)
	assert.True(t, member.GetCanView())
	assert.True(t, member.GetCanEdit())
	assert.True(t, member.GetCanDelete())
	assert.True(t, member.GetCanManageMembers())
	assert.True(t, member.GetCanCreateNamespace())

	// Not in the project: an answer, not an error.
	notMember, err := p.client().GetProjectPermissions(ctx,
		organizationv1.GetProjectPermissionsRequest_builder{ProjectId: p.notMemberOf}.Build())
	require.NoError(t, err)
	assert.False(t, notMember.GetCanView())
	assert.False(t, notMember.GetCanEdit())
	assert.False(t, notMember.GetCanDelete())
	assert.False(t, notMember.GetCanManageMembers())
	assert.False(t, notMember.GetCanCreateNamespace())
}

func Test_Permission_ViewerOutsideAnyProject(t *testing.T) {
	t.Parallel()
	p := newPermissionEnv(t)

	cluster, err := p.client().GetClusterPermissions(p.ctx(t, p.outsiderID),
		organizationv1.GetClusterPermissionsRequest_builder{ClusterId: p.clusterID}.Build())
	require.NoError(t, err)
	assert.False(t, cluster.GetCanUseKubeconfig())
	assert.False(t, cluster.GetCanManagePlugins())

	org, err := p.client().GetOrganizationPermissions(p.ctx(t, p.outsiderID), &organizationv1.GetOrganizationPermissionsRequest{})
	require.NoError(t, err)
	assert.False(t, org.GetAllProjectsViewable())
	assert.Empty(t, org.GetViewableProjectIds())
	assert.Empty(t, org.GetCanCreateNamespaceProjectIds())
	assert.Empty(t, org.GetCanManageMembersProjectIds())
}

func Test_Permission_UnknownObjectsNotFound(t *testing.T) {
	t.Parallel()
	p := newPermissionEnv(t)
	ctx := p.ctx(t, p.adminID)

	_, err := p.client().GetClusterPermissions(ctx,
		organizationv1.GetClusterPermissionsRequest_builder{ClusterId: uuid.New().String()}.Build())
	assert.Equal(t, connect.CodeNotFound, connect.CodeOf(err))

	// A project that exists, and that OpenFGA lists for the viewer, but in
	// another organization.
	_, err = p.client().GetProjectPermissions(ctx,
		organizationv1.GetProjectPermissionsRequest_builder{ProjectId: p.otherOrgProj}.Build())
	assert.Equal(t, connect.CodeNotFound, connect.CodeOf(err))
}

// Right after a create the new project's tuples may not be in OpenFGA yet: the
// RPC asks again rather than telling the admin who made it that they may not.
func Test_Permission_NewProjectWaitsForSync(t *testing.T) {
	t.Parallel()
	p := newPermissionEnv(t)

	p.fga.mu.Lock()
	allow := p.fga.allow
	p.fga.batchChecks = 0
	p.fga.allow = func(user, relation, object string) bool {
		if object == "project:"+p.notMemberOf && p.fga.batchChecks < 3 {
			return false
		}
		return allow(user, relation, object)
	}
	p.fga.mu.Unlock()

	project, err := p.client().GetProjectPermissions(p.ctx(t, p.adminID),
		organizationv1.GetProjectPermissionsRequest_builder{ProjectId: p.notMemberOf}.Build())
	require.NoError(t, err)
	assert.True(t, project.GetCanView())
	assert.True(t, project.GetCanEdit())

	p.fga.mu.Lock()
	defer p.fga.mu.Unlock()
	assert.GreaterOrEqual(t, p.fga.batchChecks, 3)
}
