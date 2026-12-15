package admin

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"

	"connectrpc.com/connect"
	"github.com/google/uuid"
	"github.com/jackc/pgerrcode"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/fundament-oss/fundament/common/pluginlisting"
	db "github.com/fundament-oss/fundament/marketplace-admin-api/pkg/db/gen"
	adminv1 "github.com/fundament-oss/fundament/marketplace-admin-api/pkg/proto/gen/admin/v1"
	marketplacev1 "github.com/fundament-oss/fundament/marketplace-api/pkg/proto/gen/marketplace/v1"
)

// ListPlugins resolves every listing in the queue in one call, which is what
// it exists for: a GetPlugin per submission would be an N+1 over the whole
// queue.
func (s *Server) ListPlugins(
	ctx context.Context,
	_ *adminv1.ListPluginsRequest,
) (*adminv1.ListPluginsResponse, error) {
	rows, err := s.queries.PluginList(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("listing plugins: %w", err))
	}

	pluginIDs := make([]uuid.UUID, 0, len(rows))
	for i := range rows {
		pluginIDs = append(pluginIDs, rows[i].ID)
	}

	children, err := s.loadPluginChildren(ctx, pluginIDs)
	if err != nil {
		return nil, err
	}

	plugins := make([]*adminv1.Plugin, 0, len(rows))
	for i := range rows {
		plugins = append(plugins, pluginFromRow(pluginRowFromList(&rows[i]), children))
	}

	return adminv1.ListPluginsResponse_builder{Plugins: plugins}.Build(), nil
}

func (s *Server) GetPlugin(
	ctx context.Context,
	req *adminv1.GetPluginRequest,
) (*adminv1.GetPluginResponse, error) {
	row, err := s.queries.PluginGetByID(ctx, db.PluginGetByIDParams{
		ID: uuid.MustParse(req.GetPluginId()),
	})
	if err != nil {
		return nil, pluginLookupError(err)
	}

	children, err := s.loadPluginChildren(ctx, []uuid.UUID{row.ID})
	if err != nil {
		return nil, err
	}

	return adminv1.GetPluginResponse_builder{
		Plugin: pluginFromRow(pluginRowFromGet(&row), children),
	}.Build(), nil
}

// GetPluginVersion carries the review payload — what the plugin will be
// allowed to do once installed — derived from the version's pinned manifest.
func (s *Server) GetPluginVersion(
	ctx context.Context,
	req *adminv1.GetPluginVersionRequest,
) (*adminv1.GetPluginVersionResponse, error) {
	row, err := s.queries.PluginVersionGetByID(ctx, db.PluginVersionGetByIDParams{
		ID: uuid.MustParse(req.GetPluginVersionId()),
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, connect.NewError(connect.CodeNotFound, errors.New("plugin version not found"))
		}
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("loading plugin version: %w", err))
	}

	var manifestError string
	capabilities, permissions, err := capabilitiesAndPermissions(row.Manifest)
	if err != nil {
		// The registry validated these bytes at push, so a parse failure is a
		// data problem, not a request problem. The version still renders, but
		// the failure travels on the response: empty capabilities must read as
		// "could not be derived", never as "asks for nothing" — a reviewer
		// approving on the latter would publish RBAC that was never displayed.
		s.logger.WarnContext(ctx, "failed to derive capabilities from manifest",
			"plugin_version_id", row.ID, "error", err)
		capabilities, permissions = nil, nil
		manifestError = err.Error()
	}

	// What approval would copy onto the listing, so the reviewer sees the text
	// before it goes live.
	var definitionListing *adminv1.DefinitionListing
	if fields, err := pluginlisting.FromManifest(row.Manifest); err == nil {
		definitionListing = adminv1.DefinitionListing_builder{
			DisplayName:      fields.DisplayName,
			DescriptionShort: fields.DescriptionShort,
			RepositoryUrl:    fields.RepositoryURL,
			License:          fields.License,
			AuthorName:       fields.AuthorName,
			AuthorUrl:        fields.AuthorURL,
		}.Build()
	}

	return adminv1.GetPluginVersionResponse_builder{
		Version: adminv1.PluginVersion_builder{
			Id:                row.ID.String(),
			PluginId:          row.PluginID.String(),
			Version:           row.PluginVersion,
			Image:             row.Image,
			DefinitionHash:    row.Hash,
			ReleaseNotes:      row.ReleaseNotes,
			Status:            statusFromDB(row.Status),
			Capabilities:      capabilities,
			Permissions:       permissions,
			Created:           timestamptzOrNil(row.Created),
			Submitted:         timestamptzOrNil(row.Submitted),
			Published:         timestamptzOrNil(row.Published),
			ManifestError:     manifestError,
			MenuIcons:         menuIconURIs(row.MenuIcons),
			Manifest:          row.Manifest,
			DefinitionListing: definitionListing,
		}.Build(),
	}.Build(), nil
}

func (s *Server) ListCategories(
	ctx context.Context,
	_ *adminv1.ListCategoriesRequest,
) (*adminv1.ListCategoriesResponse, error) {
	rows, err := s.queries.CategoryList(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("listing categories: %w", err))
	}

	categories := make([]*marketplacev1.Category, 0, len(rows))
	for _, row := range rows {
		categories = append(categories, marketplacev1.Category_builder{
			Id:   row.ID.String(),
			Name: row.Name,
		}.Build())
	}

	return adminv1.ListCategoriesResponse_builder{Categories: categories}.Build(), nil
}

// ListPublishers serves the publishing organizations. organization-api cannot:
// its GetOrganization is RLS-scoped to members, and a reviewer is not a member
// of the organization under review.
func (s *Server) ListPublishers(
	ctx context.Context,
	_ *adminv1.ListPublishersRequest,
) (*adminv1.ListPublishersResponse, error) {
	rows, err := s.queries.PublisherList(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("listing publishers: %w", err))
	}

	publishers := make([]*marketplacev1.Publisher, 0, len(rows))
	for _, row := range rows {
		publishers = append(publishers, marketplacev1.Publisher_builder{
			Id:          row.ID.String(),
			Name:        row.Name,
			DisplayName: row.Alias,
		}.Build())
	}

	return adminv1.ListPublishersResponse_builder{Publishers: publishers}.Build(), nil
}

// ListReviewers resolves the reviewer_user_id a Submission carries to a name.
// Reviewers are DCIM staff (dcim.users), the store authenticate checks the
// token against.
func (s *Server) ListReviewers(
	ctx context.Context,
	_ *adminv1.ListReviewersRequest,
) (*adminv1.ListReviewersResponse, error) {
	rows, err := s.queries.ReviewerList(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("listing reviewers: %w", err))
	}

	reviewers := make([]*adminv1.Reviewer, 0, len(rows))
	for _, row := range rows {
		reviewers = append(reviewers, adminv1.Reviewer_builder{
			Id:   row.ID.String(),
			Name: row.Name,
		}.Build())
	}

	return adminv1.ListReviewersResponse_builder{Reviewers: reviewers}.Build(), nil
}

// adminPluginRow is the shape the list and get rows share.
type adminPluginRow struct {
	ID               uuid.UUID
	Name             string
	DisplayName      string
	DescriptionShort string
	Description      string
	OrganizationID   uuid.UUID
	Image            string
	Created          pgtype.Timestamptz
	Updated          pgtype.Timestamptz
}

func pluginRowFromList(row *db.PluginListRow) *adminPluginRow {
	return &adminPluginRow{
		ID: row.ID, Name: row.Name, DisplayName: row.DisplayName,
		DescriptionShort: row.DescriptionShort, Description: row.Description,
		OrganizationID: row.OrganizationID, Image: row.Image,
		Created: row.Created, Updated: row.Updated,
	}
}

func pluginRowFromGet(row *db.PluginGetByIDRow) *adminPluginRow {
	return &adminPluginRow{
		ID: row.ID, Name: row.Name, DisplayName: row.DisplayName,
		DescriptionShort: row.DescriptionShort, Description: row.Description,
		OrganizationID: row.OrganizationID, Image: row.Image,
		Created: row.Created, Updated: row.Updated,
	}
}

func pluginFromRow(row *adminPluginRow, children *pluginChildren) *adminv1.Plugin {
	return adminv1.Plugin_builder{
		Id:               row.ID.String(),
		Name:             row.Name,
		DisplayName:      row.DisplayName,
		DescriptionShort: row.DescriptionShort,
		Description:      row.Description,
		OrganizationId:   row.OrganizationID.String(),
		Image:            row.Image,
		CategoryIds:      children.categories[row.ID],
		Tags:             children.tags[row.ID],
		Created:          timestamptzOrNil(row.Created),
		Updated:          timestamptzOrNil(row.Updated),
		Labels:           children.labels[row.ID],
	}.Build()
}

// pluginChildren is the child rows of a set of listings, keyed by plugin id.
type pluginChildren struct {
	tags       map[uuid.UUID][]string
	categories map[uuid.UUID][]string
	labels     map[uuid.UUID][]marketplacev1.PluginLabel
}

// loadPluginChildren reads every listing's tags, category ids and labels in
// three queries rather than three per listing.
func (s *Server) loadPluginChildren(
	ctx context.Context,
	pluginIDs []uuid.UUID,
) (*pluginChildren, error) {
	children := &pluginChildren{
		tags:       map[uuid.UUID][]string{},
		categories: map[uuid.UUID][]string{},
		labels:     map[uuid.UUID][]marketplacev1.PluginLabel{},
	}
	if len(pluginIDs) == 0 {
		return children, nil
	}

	tagRows, err := s.queries.PluginTagsListByPluginIDs(ctx, db.PluginTagsListByPluginIDsParams{
		PluginIds: pluginIDs,
	})
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("listing plugin tags: %w", err))
	}
	for _, row := range tagRows {
		children.tags[row.PluginID] = append(children.tags[row.PluginID], row.Name)
	}

	categoryRows, err := s.queries.PluginCategoriesListByPluginIDs(ctx, db.PluginCategoriesListByPluginIDsParams{
		PluginIds: pluginIDs,
	})
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("listing plugin categories: %w", err))
	}
	for _, row := range categoryRows {
		children.categories[row.PluginID] = append(children.categories[row.PluginID], row.CategoryID.String())
	}

	labelRows, err := s.queries.PluginLabelsListByPluginIDs(ctx, db.PluginLabelsListByPluginIDsParams{
		PluginIds: pluginIDs,
	})
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("listing plugin labels: %w", err))
	}
	for _, row := range labelRows {
		children.labels[row.PluginID] = append(children.labels[row.PluginID], labelFromDB(row.Name))
	}

	return children, nil
}

// pluginLookupError maps a miss to NOT_FOUND. Unlike the registry's, there is
// no tenancy dimension here: the admin role sees every listing, so a miss
// really is a listing that does not exist (or was soft-deleted).
func pluginLookupError(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return connect.NewError(connect.CodeNotFound, errors.New("plugin not found"))
	}
	return connect.NewError(connect.CodeInternal, fmt.Errorf("loading plugin: %w", err))
}

// writeError maps an RLS or grant rejection to PERMISSION_DENIED. Reaching it
// means the row passed the handler's own lookup but the database refused the
// write — including a column outside the admin role's fenced UPDATE grants, so
// the pg detail is logged before the response goes opaque.
func (s *Server) writeError(ctx context.Context, err error, action string) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == pgerrcode.InsufficientPrivilege {
		s.logger.WarnContext(ctx, "write refused with insufficient_privilege",
			"action", action,
			"message", pgErr.Message,
			"table", pgErr.TableName,
			"constraint", pgErr.ConstraintName,
		)
		return connect.NewError(connect.CodePermissionDenied, errors.New("permission denied"))
	}
	return connect.NewError(connect.CodeInternal, fmt.Errorf("%s: %w", action, err))
}

// menuIconURIs flattens the stored digest-to-data-URI map into URIs ordered by
// digest; an unreadable value yields none so the version still renders.
func menuIconURIs(raw []byte) []string {
	var icons map[string]string
	if err := json.Unmarshal(raw, &icons); err != nil {
		return nil
	}
	uris := make([]string, 0, len(icons))
	for _, digest := range slices.Sorted(maps.Keys(icons)) {
		uris = append(uris, icons[digest])
	}
	return uris
}
