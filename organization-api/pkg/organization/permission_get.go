package organization

import (
	"context"
	"errors"
	"fmt"
	"time"

	"connectrpc.com/connect"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/fundament-oss/fundament/common/authz"
	db "github.com/fundament-oss/fundament/organization-api/pkg/db/gen"
	organizationv1 "github.com/fundament-oss/fundament/organization-api/pkg/proto/gen/v1"
)

// recentlyCreated is how long after its creation an object's authz tuples may
// still be on their way to OpenFGA (DB outbox, authz-worker, OpenFGA). Within
// it a "no" is asked again for a while instead of being trusted, so the admin
// who just created a cluster or project sees its actions on the first load.
const recentlyCreated = 30 * time.Second

// Access levels returned by ClusterUserAccess, as cluster-worker grants them.
const (
	clusterAccessAdmin  = "admin"
	clusterAccessMember = "member"
	clusterAccessNone   = "none"
)

func (s *Server) GetOrganizationPermissions(
	ctx context.Context,
	_ *organizationv1.GetOrganizationPermissionsRequest,
) (*organizationv1.GetOrganizationPermissionsResponse, error) {
	organizationID, ok := OrganizationIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("organization_id missing from context"))
	}

	if s.authz == nil {
		// Without OpenFGA every check passes (see checkPermission).
		projectIDs, err := s.organizationProjectIDs(ctx)
		if err != nil {
			return nil, err
		}
		ids := uuidStrings(projectIDs)
		return organizationv1.GetOrganizationPermissionsResponse_builder{
			CanEdit: true, CanCreateCluster: true, CanInviteMember: true, CanEditMember: true,
			CanDeleteMember: true, CanCreateApiKey: true, CanCreatePlugin: true, CanViewLogs: true,
			AllProjectsViewable: true, CanCreateProject: true, CanManagePlugins: true,
			CanCreateNamespaceProjectIds: ids, CanManageMembersProjectIds: ids,
		}.Build(), nil
	}

	org := authz.Organization(organizationID)
	d, err := s.checkAllWithRetry(ctx, []authz.Check{
		{Action: authz.CanView(), Resource: org}, // the gate
		{Action: authz.CanEdit(), Resource: org},
		{Action: authz.CanCreateCluster(), Resource: org},
		{Action: authz.CanInviteMember(), Resource: org},
		{Action: authz.CanEditMember(), Resource: org},
		{Action: authz.CanDeleteMember(), Resource: org},
		{Action: authz.CanCreateApikey(), Resource: org},
		{Action: authz.CanCreatePlugin(), Resource: org},
	}, 0, nil)
	if err != nil {
		return nil, err
	}
	if !d[0] {
		return nil, connect.NewError(connect.CodePermissionDenied, fmt.Errorf("permission denied"))
	}

	// Organization can_edit is the admin relation, and several answers follow
	// from it. Logs need can_edit on the cluster (logs.go) and creating a
	// project needs can_create_project on it, both admin of the owning
	// organization; project admin is granted through the cluster to
	// organization admins too. Cluster-wide access inside a cluster, which
	// plugins need, is what cluster-worker gives organization admins (see
	// ClusterUserAccess). Being project admin of every project, an
	// organization admin may also create namespaces and manage members in each.
	isAdmin := d[1]

	projectIDs, err := s.organizationProjectIDs(ctx)
	if err != nil {
		return nil, err
	}

	var viewable []string
	createNamespace := uuidStrings(projectIDs)
	manageMembers := createNamespace
	if !isAdmin {
		allowed, err := s.projectIDsAllowed(ctx, projectIDs,
			authz.CanView(), authz.CanCreateNamespace(), authz.CanManageMembers())
		if err != nil {
			return nil, err
		}
		viewable, createNamespace, manageMembers = allowed[0], allowed[1], allowed[2]
	}

	return organizationv1.GetOrganizationPermissionsResponse_builder{
		CanEdit:             d[1],
		CanCreateCluster:    d[2],
		CanInviteMember:     d[3],
		CanEditMember:       d[4],
		CanDeleteMember:     d[5],
		CanCreateApiKey:     d[6],
		CanCreatePlugin:     d[7],
		CanViewLogs:         isAdmin,
		AllProjectsViewable: isAdmin,
		ViewableProjectIds:  viewable,
		CanCreateProject:    isAdmin,
		CanManagePlugins:    isAdmin,

		CanCreateNamespaceProjectIds: createNamespace,
		CanManageMembersProjectIds:   manageMembers,
	}.Build(), nil
}

// organizationProjectIDs lists the projects of the current organization, in
// the order ProjectList gives them: RLS shows no other organization's.
func (s *Server) organizationProjectIDs(ctx context.Context) ([]uuid.UUID, error) {
	projects, err := s.queries.ProjectList(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("failed to list projects: %w", err))
	}
	ids := make([]uuid.UUID, len(projects))
	for i := range projects {
		ids[i] = projects[i].ID
	}
	return ids, nil
}

func uuidStrings(ids []uuid.UUID) []string {
	out := make([]string, len(ids))
	for i, id := range ids {
		out[i] = id.String()
	}
	return out
}

// projectIDsAllowed gives, for each of actions, the projects of projectIDs on
// which the caller holds it, in the order of projectIDs. Every pair is checked
// in one CheckAll, which the SDK splits into batches the server accepts, so
// the answer is complete. ListObjects is not: it stops at the server's
// OPENFGA_LIST_OBJECTS_MAX_RESULTS and returns what it found by its deadline,
// across every organization the caller is in, without saying it stopped short.
func (s *Server) projectIDsAllowed(ctx context.Context, projectIDs []uuid.UUID, actions ...authz.Action) ([][]string, error) {
	allowed := make([][]string, len(actions))
	if len(projectIDs) == 0 {
		return allowed, nil
	}

	checks := make([]authz.Check, 0, len(actions)*len(projectIDs))
	for _, action := range actions {
		for _, id := range projectIDs {
			checks = append(checks, authz.Check{Action: action, Resource: authz.Project(id)})
		}
	}
	d, err := s.checkAllWithRetry(ctx, checks, 0, nil)
	if err != nil {
		return nil, err
	}

	for a := range actions {
		allowed[a] = []string{}
		for p, id := range projectIDs {
			if d[a*len(projectIDs)+p] {
				allowed[a] = append(allowed[a], id.String())
			}
		}
	}
	return allowed, nil
}

func (s *Server) GetClusterPermissions(
	ctx context.Context,
	req *organizationv1.GetClusterPermissionsRequest,
) (*organizationv1.GetClusterPermissionsResponse, error) {
	clusterID := uuid.MustParse(req.GetClusterId())

	userID, ok := UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("user_id missing from context"))
	}

	// Also the RLS lookup: a cluster of another organization is not found.
	access, err := s.queries.ClusterUserAccess(ctx, db.ClusterUserAccessParams{UserID: userID, ClusterID: clusterID})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, connect.NewError(connect.CodeNotFound, fmt.Errorf("cluster not found"))
		}
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("failed to get cluster access: %w", err))
	}

	var canUseKubeconfig, canManagePlugins bool
	switch access.AccessLevel {
	case clusterAccessAdmin:
		canUseKubeconfig, canManagePlugins = true, true
	case clusterAccessMember:
		canUseKubeconfig = true
	case clusterAccessNone:
	default:
		panic(fmt.Sprintf("unhandled cluster access level: %q", access.AccessLevel))
	}

	if s.authz == nil {
		return organizationv1.GetClusterPermissionsResponse_builder{
			CanEdit: true, CanDelete: true, CanCreateNodePool: true, CanCreateProject: true, CanViewLogs: true,
			CanUseKubeconfig: canUseKubeconfig, CanManagePlugins: canManagePlugins,
		}.Build(), nil
	}

	cluster := authz.Cluster(clusterID)
	d, err := s.checkAllWithRetry(ctx, []authz.Check{
		{Action: authz.CanView(), Resource: cluster}, // the gate
		{Action: authz.CanEdit(), Resource: cluster},
		{Action: authz.CanDelete(), Resource: cluster},
		{Action: authz.CanCreateNodePool(), Resource: cluster},
		{Action: authz.CanCreateProject(), Resource: cluster},
	}, s.syncBudget(access.Created), func(d []bool) bool { return !d[0] })
	if err != nil {
		return nil, err
	}
	if !d[0] {
		return nil, s.clusterGoneOr(ctx, clusterID,
			connect.NewError(connect.CodePermissionDenied, fmt.Errorf("permission denied")))
	}

	return organizationv1.GetClusterPermissionsResponse_builder{
		CanEdit:           d[1],
		CanDelete:         d[2],
		CanCreateNodePool: d[3],
		CanCreateProject:  d[4],
		// The logs RPCs check can_edit on the cluster (logs.go).
		CanViewLogs:      d[1],
		CanUseKubeconfig: canUseKubeconfig,
		CanManagePlugins: canManagePlugins,
	}.Build(), nil
}

func (s *Server) GetProjectPermissions(
	ctx context.Context,
	req *organizationv1.GetProjectPermissionsRequest,
) (*organizationv1.GetProjectPermissionsResponse, error) {
	projectID := uuid.MustParse(req.GetProjectId())

	// Also the RLS lookup: a project of another organization is not found.
	project, err := s.queries.ProjectGetByID(ctx, db.ProjectGetByIDParams{ID: projectID})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, connect.NewError(connect.CodeNotFound, fmt.Errorf("project not found"))
		}
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("failed to get project: %w", err))
	}

	if s.authz == nil {
		return organizationv1.GetProjectPermissionsResponse_builder{
			CanView: true, CanEdit: true, CanDelete: true, CanManageMembers: true, CanCreateNamespace: true,
		}.Build(), nil
	}

	// The gate is the parent cluster, not the project: an organization viewer
	// who is not in the project hears can_view=false rather than an error.
	//
	// A new project's tuples may still be syncing, but only for someone who
	// will be allowed is that worth waiting for: while the cluster gate fails,
	// or while a cluster admin, who is project admin of every project on it,
	// cannot view the project yet. Anyone else, such as an organization viewer
	// who is not in the project, gets their no at once.
	p := authz.Project(projectID)
	cluster := authz.Cluster(project.ClusterID)
	d, err := s.checkAllWithRetry(ctx, []authz.Check{
		{Action: authz.CanView(), Resource: cluster}, // the gate
		{Action: authz.CanView(), Resource: p},
		{Action: authz.CanEdit(), Resource: p},
		{Action: authz.CanDelete(), Resource: p},
		{Action: authz.CanManageMembers(), Resource: p},
		{Action: authz.CanCreateNamespace(), Resource: p},
		{Action: authz.CanEdit(), Resource: cluster},
	}, s.syncBudget(project.Created), func(d []bool) bool { return !d[0] || (d[6] && !d[1]) })
	if err != nil {
		return nil, err
	}
	if !d[0] {
		return nil, connect.NewError(connect.CodePermissionDenied, fmt.Errorf("permission denied"))
	}

	return organizationv1.GetProjectPermissionsResponse_builder{
		CanView:            d[1],
		CanEdit:            d[2],
		CanDelete:          d[3],
		CanManageMembers:   d[4],
		CanCreateNamespace: d[5],
	}.Build(), nil
}

// syncBudget is how long a "no" on an object created at created is asked
// again: the create budget while its tuples may still be syncing, nothing
// after that, so a user who is simply not allowed gets an answer at once.
func (s *Server) syncBudget(created pgtype.Timestamptz) time.Duration {
	if created.Valid && s.clock.Now().Sub(created.Time) < recentlyCreated {
		return authzRetryBudget
	}
	return 0
}

// checkAllWithRetry asks OpenFGA all checks for the caller in one round trip.
// While pending says the decisions may still change as tuples sync, and budget
// has not run out, it asks again with the same backoff as
// checkPermissionWithRetry. A nil pending asks once.
func (s *Server) checkAllWithRetry(
	ctx context.Context,
	checks []authz.Check,
	budget time.Duration,
	pending func(decisions []bool) bool,
) ([]bool, error) {
	userID, ok := UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("user_id missing from context"))
	}

	deadline := time.Now().Add(budget)
	backoff := authzRetryInitialBackoff

	for {
		decisions, err := s.authz.CheckAll(ctx, authz.User(userID), checks)
		if err != nil {
			return nil, s.authzCallError(ctx, err, "checks", len(checks), "first", checks[0].Resource)
		}
		if pending == nil || !pending(decisions) || time.Now().After(deadline) {
			return decisions, nil
		}

		s.logger.DebugContext(ctx, "not allowed yet, retrying after authz sync delay",
			"checks", len(checks), "first", checks[0].Resource, "backoff", backoff)

		select {
		case <-ctx.Done():
			return nil, connect.NewError(connect.CodeCanceled, ctx.Err())
		case <-time.After(backoff):
		}

		backoff = min(backoff*2, authzRetryMaxBackoff)
	}
}
