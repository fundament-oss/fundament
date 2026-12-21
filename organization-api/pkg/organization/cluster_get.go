package organization

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"strings"

	"connectrpc.com/connect"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"google.golang.org/protobuf/types/known/timestamppb"

	"github.com/fundament-oss/fundament/common/authz"
	"github.com/fundament-oss/fundament/common/kubename"
	db "github.com/fundament-oss/fundament/organization-api/pkg/db/gen"
	organizationv1 "github.com/fundament-oss/fundament/organization-api/pkg/proto/gen/v1"
)

func (s *Server) GetClusterByName(
	ctx context.Context,
	req *organizationv1.GetClusterByNameRequest,
) (*organizationv1.GetClusterResponse, error) {
	cluster, err := s.queries.ClusterGetByName(ctx, db.ClusterGetByNameParams{
		Name: req.GetName(),
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, connect.NewError(connect.CodeNotFound, fmt.Errorf("cluster not found"))
		}
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("failed to get cluster: %w", err))
	}

	// Auth is done after the DB call because we dont know the cluster ID yet.
	// This does leave us open for enumeration attacks because attackers can distinguish between not found and permission denied.
	// We could always return cluster not found instead of permission errors.
	if err := s.checkPermission(ctx, authz.CanView(), authz.Cluster(cluster.ID)); err != nil {
		return nil, s.clusterGoneOr(ctx, cluster.ID, err)
	}

	// The by-name row has the by-ID row's columns; converting it whole keeps
	// a column from being left behind.
	row := db.ClusterGetByIDRow(cluster)
	details := clusterDetailsFromRow(&row)

	return organizationv1.GetClusterResponse_builder{
		Cluster: details,
	}.Build(), nil
}

func (s *Server) GetCluster(
	ctx context.Context,
	req *organizationv1.GetClusterRequest,
) (*organizationv1.GetClusterResponse, error) {
	clusterID := uuid.MustParse(req.GetClusterId())

	if err := s.checkPermission(ctx, authz.CanView(), authz.Cluster(clusterID)); err != nil {
		return nil, s.clusterGoneOr(ctx, clusterID, err)
	}

	cluster, err := s.queries.ClusterGetByID(ctx, db.ClusterGetByIDParams{
		ID: clusterID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, connect.NewError(connect.CodeNotFound, fmt.Errorf("cluster not found"))
		}
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("failed to get cluster: %w", err))
	}

	// A deleted cluster is returned, DELETING, until Gardener confirms it is
	// gone (see cluster_deletion.go).
	if clusterDeletionConfirmed(cluster.Deleted, cluster.ShootStatus) {
		return nil, connect.NewError(connect.CodeNotFound, fmt.Errorf("cluster not found"))
	}

	details := clusterDetailsFromRow(&cluster)

	return organizationv1.GetClusterResponse_builder{
		Cluster: details,
	}.Build(), nil
}

func (s *Server) GetClusterActivity(
	ctx context.Context,
	req *organizationv1.GetClusterActivityRequest,
) (*organizationv1.GetClusterActivityResponse, error) {
	clusterID := uuid.MustParse(req.GetClusterId())

	if err := s.checkPermission(ctx, authz.CanView(), authz.Cluster(clusterID)); err != nil {
		return nil, err
	}

	_, err := s.queries.ClusterGetByID(ctx, db.ClusterGetByIDParams{
		ID: clusterID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, connect.NewError(connect.CodeNotFound, fmt.Errorf("cluster not found"))
		}
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("failed to get cluster: %w", err))
	}

	limit := req.GetLimit()
	if limit <= 0 {
		limit = 50
	}

	events, err := s.queries.ClusterGetEvents(ctx, db.ClusterGetEventsParams{
		ClusterID: clusterID,
		Limit:     limit,
	})
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("failed to get cluster events: %w", err))
	}

	return organizationv1.GetClusterActivityResponse_builder{
		Events: clusterEventsFromRows(events),
	}.Build(), nil
}

func (s *Server) GetKubeconfig(
	ctx context.Context,
	req *organizationv1.GetKubeconfigRequest,
) (*organizationv1.GetKubeconfigResponse, error) {
	clusterID := uuid.MustParse(req.GetClusterId())

	if err := s.checkPermission(ctx, authz.CanView(), authz.Cluster(clusterID)); err != nil {
		return nil, err
	}

	cluster, err := s.queries.ClusterGetByID(ctx, db.ClusterGetByIDParams{
		ID: clusterID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, connect.NewError(connect.CodeNotFound, fmt.Errorf("cluster not found"))
		}
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("failed to get cluster: %w", err))
	}

	// The kubeconfig only names the cluster and the proxy, so it is handed out
	// from creation on; until the API server is up, kubectl gets the proxy's
	// explanation instead of an answer.
	if cluster.Deleted.Valid {
		return nil, connect.NewError(connect.CodeNotFound, fmt.Errorf("cluster not found"))
	}

	if s.config.KubeAPIProxyURL == "" {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("kube-api-proxy URL not configured"))
	}
	proxyURL := s.config.KubeAPIProxyURL + "/clusters/" + clusterID.String()

	org, err := s.queries.OrganizationGetByID(ctx, db.OrganizationGetByIDParams{ID: cluster.OrganizationID})
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("failed to get organization: %w", err))
	}

	kubeconfig := buildKubeconfig(kubeconfigEntryName(org.Name, cluster.Name, clusterID, s.rootURL), clusterID.String(), proxyURL, s.rootURL)

	return organizationv1.GetKubeconfigResponse_builder{
		KubeconfigContent: kubeconfig,
	}.Build(), nil
}

func clusterDetailsFromRow(row *db.ClusterGetByIDRow) *organizationv1.ClusterDetails {
	builder := organizationv1.ClusterDetails_builder{
		Id:                row.ID.String(),
		Name:              row.Name,
		Region:            row.Region,
		KubernetesVersion: row.KubernetesVersion,
		Status:            clusterStatusFromDB(row.Deleted, row.ShootStatus, row.ShootStatusMessage, row.ShootHealth, row.ShootUpdating, row.OutboxStatus, row.ReachedGardener),
		Created:           timestamppb.New(row.Created.Time),
		SyncState: syncStateFromRow(
			row.OutboxStatus,
			row.OutboxRetries,
			row.OutboxError,
			row.ShootStatus,
			row.ShootStatusMessage,
			row.ShootStatusUpdated,
			row.ShootUpdating,
		),
	}
	return builder.Build()
}

// kubeconfigEntryName names a cluster's kubeconfig cluster, context and user
// entries: "<org>--<cluster>--<host>", e.g.
// "acme-corp--production--fundament-poc-nl". kubectl, k9s, Lens and Headlamp
// all show it, and Headlamp puts it in URL paths, so it is reduced to
// [a-z0-9-]. Organization names already are; cluster names are free-form, so a
// cluster name that had to change gets a short suffix derived from its id,
// keeping clusters whose names reduce to the same slug apart. The host (and
// non-default port) of the installation's root URL keeps the same organization
// and cluster on two installations apart. The "--" keeps the parts apart in a
// merged kubeconfig ("acme" + "prod-eu" vs "acme-prod" + "eu"): organization
// names may not contain it, and slugify never produces it.
func kubeconfigEntryName(orgName, clusterName string, clusterID uuid.UUID, rootURL string) string {
	slug := slugify(clusterName)
	if slug != clusterName {
		suffix := kubename.HashHex(clusterID[:])[:4]
		if slug == "" {
			slug = suffix
		} else {
			slug += "-" + suffix
		}
	}
	host := rootURL
	u, err := url.Parse(rootURL)
	if err == nil {
		host = u.Host
	}
	return orgName + "--" + slug + "--" + slugify(host)
}

// slugify lowercases s, keeps [a-z0-9] and turns every other run of characters
// into a single '-', trimmed at both ends.
func slugify(s string) string {
	var b strings.Builder
	dash := false
	for _, r := range strings.ToLower(s) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			dash = false
			continue
		}
		if !dash && b.Len() > 0 {
			b.WriteByte('-')
			dash = true
		}
	}
	return strings.TrimSuffix(b.String(), "-")
}

// buildKubeconfig names the installation in the exec env: kubectl puts it
// after the shell's environment, so functl uses this installation's context
// even where the shell sets another FUNCTL_URL. It clears the endpoint
// variables, which belong to the shell's FUNCTL_URL: this installation's key
// must not go to them.
func buildKubeconfig(name, clusterID, serverURL, rootURL string) string {
	clusterName := name
	userName := name

	return fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- cluster:
    server: %s
  name: %s
contexts:
- context:
    cluster: %s
    user: %s
  name: %s
current-context: %s
users:
- name: %s
  user:
    exec:
      apiVersion: client.authentication.k8s.io/v1
      command: functl
      args:
      - cluster
      - token
      - %s
      env:
      - name: FUNCTL_URL
        value: %s
      - name: FUNCTL_API_ENDPOINT
        value: ""
      - name: FUNCTL_AUTHN_URL
        value: ""
      - name: FUNCTL_REGISTRY_URL
        value: ""
      interactiveMode: Never
      provideClusterInfo: false
`, serverURL, clusterName, clusterName, userName, clusterName, clusterName, userName, clusterID, rootURL)
}
