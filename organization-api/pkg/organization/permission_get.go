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
	"golang.org/x/sync/errgroup"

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
		return organizationv1.GetOrganizationPermissionsResponse_builder{
			CanEdit: true, CanCreateCluster: true, CanInviteMember: true, CanEditMember: true,
			CanDeleteMember: true, CanCreateApiKey: true, CanCreatePlugin: true, CanViewLogs: true,
			AllProjectsViewable: true, CanCreateProject: true, CanManagePlugins: true,
			CanCreateNamespaceProjectIds: projectIDs, CanManageMembersProjectIds: projectIDs,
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
	}, 0, 0)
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
	createNamespace, manageMembers := projectIDs, projectIDs
	if !isAdmin {
		// One list per capability rather than one per relation it happens to
		// be in the model today, asked at once so the extra lists cost no
		// extra round trip.
		g, gctx := errgroup.WithContext(ctx)
		list := func(dst *[]string, action authz.Action) {
			g.Go(func() error {
				ids, err := s.projectIDsAllowed(gctx, action, projectIDs)
				*dst = ids
				return err
			})
		}
		list(&viewable, authz.CanView())
		list(&createNamespace, authz.CanCreateNamespace())
		list(&manageMembers, authz.CanManageMembers())
		if err := g.Wait(); err != nil {
			return nil, err //nolint:wrapcheck // projectIDsAllowed already returns connect errors
		}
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
func (s *Server) organizationProjectIDs(ctx context.Context) ([]string, error) {
	projects, err := s.queries.ProjectList(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("failed to list projects: %w", err))
	}
	ids := make([]string, len(projects))
	for i := range projects {
		ids[i] = projects[i].ID.String()
	}
	return ids, nil
}

// projectIDsAllowed keeps the projects of projectIDs on which the caller holds
// action. OpenFGA lists them across every organization the caller is in, so
// the result is kept to projectIDs, the projects RLS shows in this one.
func (s *Server) projectIDsAllowed(ctx context.Context, action authz.Action, projectIDs []string) ([]string, error) {
	userID, ok := UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("user_id missing from context"))
	}

	ids, err := s.authz.ListObjects(ctx, authz.User(userID), action, authz.ObjectTypeProject)
	if err != nil {
		return nil, s.authzCallError(ctx, err, "action", action, "list", authz.ObjectTypeProject)
	}
	allowed := make(map[string]bool, len(ids))
	for _, id := range ids {
		allowed[id] = true
	}

	kept := make([]string, 0, len(ids))
	for _, id := range projectIDs {
		if allowed[id] {
			kept = append(kept, id)
		}
	}
	return kept, nil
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
	}, 0, s.syncBudget(access.Created))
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
	p := authz.Project(projectID)
	d, err := s.checkAllWithRetry(ctx, []authz.Check{
		{Action: authz.CanView(), Resource: authz.Cluster(project.ClusterID)}, // the gate
		{Action: authz.CanView(), Resource: p},
		{Action: authz.CanEdit(), Resource: p},
		{Action: authz.CanDelete(), Resource: p},
		{Action: authz.CanManageMembers(), Resource: p},
		{Action: authz.CanCreateNamespace(), Resource: p},
	}, 1, s.syncBudget(project.Created))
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
// While checks[retryOn] comes back false and budget has not run out, it asks
// again with the same backoff as checkPermissionWithRetry.
func (s *Server) checkAllWithRetry(ctx context.Context, checks []authz.Check, retryOn int, budget time.Duration) ([]bool, error) {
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
		if decisions[retryOn] || time.Now().After(deadline) {
			return decisions, nil
		}

		s.logger.DebugContext(ctx, "not allowed yet, retrying after authz sync delay",
			"action", checks[retryOn].Action, "resource", checks[retryOn].Resource, "backoff", backoff)

		select {
		case <-ctx.Done():
			return nil, connect.NewError(connect.CodeCanceled, ctx.Err())
		case <-time.After(backoff):
		}

		backoff = min(backoff*2, authzRetryMaxBackoff)
	}
}
