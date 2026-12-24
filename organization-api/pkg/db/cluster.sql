-- name: ClusterList :many
-- List active clusters and clusters being deleted (not yet confirmed deleted in Gardener).
-- Excludes clusters where Gardener has confirmed deletion (shoot_status = 'deleted').
-- The sync state is the cluster's own latest sync row (view cluster_sync_state);
-- a node pool's sync state is the pool's own (node pool queries), never the
-- cluster's.
SELECT
    tenant.clusters.id,
    tenant.clusters.organization_id,
    tenant.clusters.name,
    tenant.clusters.region,
    tenant.clusters.kubernetes_version,
    tenant.clusters.created,
    tenant.clusters.deleted,
    tenant.clusters.shoot_status,
    tenant.clusters.shoot_status_message,
    tenant.clusters.shoot_status_updated,
    tenant.clusters.shoot_updating,
    tenant.clusters.shoot_health,
    tenant.cluster_sync_state.outbox_status,
    COALESCE(tenant.cluster_sync_state.outbox_retries, 0)::integer AS outbox_retries,
    tenant.cluster_sync_state.outbox_error,
    -- reached_gardener: a sync of the cluster ever completed. The same test as
    -- cluster-worker's ClusterHasEverBeenSynced; change them together.
    EXISTS (
        SELECT 1
        FROM tenant.cluster_outbox
        WHERE tenant.cluster_outbox.cluster_id = tenant.clusters.id
          AND tenant.cluster_outbox.status = 'completed'
    )::boolean AS reached_gardener,
    (SELECT COUNT(*)
     FROM tenant.projects
     WHERE projects.cluster_id = clusters.id AND projects.deleted IS NULL) AS project_count,
    (SELECT COUNT(*)
     FROM tenant.node_pools
     WHERE node_pools.cluster_id = clusters.id AND node_pools.deleted IS NULL) AS node_pool_count
FROM tenant.clusters
    LEFT JOIN tenant.cluster_sync_state ON tenant.cluster_sync_state.cluster_id = tenant.clusters.id
WHERE (tenant.clusters.deleted IS NULL OR tenant.clusters.shoot_status IS DISTINCT FROM 'deleted')
ORDER BY tenant.clusters.created DESC, tenant.clusters.id DESC;

-- name: ClusterGetByID :one
-- Get cluster by ID, including deleted clusters for direct access. Sync state
-- as in ClusterList.
SELECT
    tenant.clusters.id,
    tenant.clusters.organization_id,
    tenant.clusters.name,
    tenant.clusters.region,
    tenant.clusters.kubernetes_version,
    tenant.clusters.created,
    tenant.clusters.deleted,
    tenant.clusters.shoot_status,
    tenant.clusters.shoot_status_message,
    tenant.clusters.shoot_status_updated,
    tenant.clusters.shoot_updating,
    tenant.clusters.shoot_health,
    tenant.cluster_sync_state.outbox_status,
    COALESCE(tenant.cluster_sync_state.outbox_retries, 0)::integer AS outbox_retries,
    tenant.cluster_sync_state.outbox_error,
    -- reached_gardener: a sync of the cluster ever completed. The same test as
    -- cluster-worker's ClusterHasEverBeenSynced; change them together.
    EXISTS (
        SELECT 1
        FROM tenant.cluster_outbox
        WHERE tenant.cluster_outbox.cluster_id = tenant.clusters.id
          AND tenant.cluster_outbox.status = 'completed'
    )::boolean AS reached_gardener
FROM tenant.clusters
    LEFT JOIN tenant.cluster_sync_state ON tenant.cluster_sync_state.cluster_id = tenant.clusters.id
WHERE tenant.clusters.id = $1;

-- name: ClusterGetByName :one
-- Includes a deleted cluster until Gardener confirms its deletion, as
-- ClusterList does; ClusterCreate keeps its name taken until then, so at most
-- one row matches. Sync state as in ClusterList.
SELECT
    tenant.clusters.id,
    tenant.clusters.organization_id,
    tenant.clusters.name,
    tenant.clusters.region,
    tenant.clusters.kubernetes_version,
    tenant.clusters.created,
    tenant.clusters.deleted,
    tenant.clusters.shoot_status,
    tenant.clusters.shoot_status_message,
    tenant.clusters.shoot_status_updated,
    tenant.clusters.shoot_updating,
    tenant.clusters.shoot_health,
    tenant.cluster_sync_state.outbox_status,
    COALESCE(tenant.cluster_sync_state.outbox_retries, 0)::integer AS outbox_retries,
    tenant.cluster_sync_state.outbox_error,
    -- reached_gardener: a sync of the cluster ever completed. The same test as
    -- cluster-worker's ClusterHasEverBeenSynced; change them together.
    EXISTS (
        SELECT 1
        FROM tenant.cluster_outbox
        WHERE tenant.cluster_outbox.cluster_id = tenant.clusters.id
          AND tenant.cluster_outbox.status = 'completed'
    )::boolean AS reached_gardener
FROM tenant.clusters
    LEFT JOIN tenant.cluster_sync_state ON tenant.cluster_sync_state.cluster_id = tenant.clusters.id
WHERE tenant.clusters.name = $1
    AND (tenant.clusters.deleted IS NULL OR tenant.clusters.shoot_status IS DISTINCT FROM 'deleted');

-- name: ClusterCreate :one
-- Create a cluster if no active or pending-delete cluster with the same name exists.
-- Allows creation only after Gardener confirms deletion (shoot_status = 'deleted').
-- Returns NULL if blocked (caller should check for pgx.ErrNoRows).
-- The organization must be live. FOR NO KEY UPDATE waits for a funops
-- organization delete holding FOR UPDATE on the row; under read committed the
-- deleted check is then re-evaluated against the committed row, so the insert
-- finds nothing instead of creating a cluster nobody can manage. It also
-- serialises cluster creation per organization, which the quota trigger
-- (clusters_tr_verify_quota) relies on: it takes the same lock, and two
-- inserts that first held FOR SHARE would deadlock upgrading to it.
-- region_id/kubernetes_version_id are the catalog references (expand phase: the
-- legacy text columns are written alongside them).
INSERT INTO tenant.clusters (organization_id, name, region, kubernetes_version, region_id, kubernetes_version_id)
SELECT $1, $2, $3, $4, sqlc.narg('region_id'), sqlc.narg('kubernetes_version_id')
WHERE EXISTS (
    SELECT 1
    FROM tenant.organizations
    WHERE id = $1
      AND deleted IS NULL
    FOR NO KEY UPDATE
)
AND NOT EXISTS (
    SELECT 1
    FROM tenant.clusters
    WHERE organization_id = $1
      AND name = $2
      AND (deleted IS NULL OR shoot_status IS DISTINCT FROM 'deleted')
)
RETURNING id;

-- name: ClusterUpdate :execrows
-- kubernetes_version_id is resolved server-side from the catalog together with
-- the version text (expand phase: both columns updated in lockstep).
UPDATE tenant.clusters
SET kubernetes_version = COALESCE(sqlc.narg('kubernetes_version'), kubernetes_version),
    kubernetes_version_id = COALESCE(sqlc.narg('kubernetes_version_id'), kubernetes_version_id)
WHERE id = $1 AND deleted IS NULL
    -- The version the caller checked the request against; a concurrent update
    -- in between leaves the row alone.
    AND (sqlc.narg('expected_kubernetes_version')::text IS NULL
        OR kubernetes_version = sqlc.narg('expected_kubernetes_version'));

-- name: ClusterDeletionConfirmed :one
-- Whether the cluster is deleted and Gardener confirmed its Shoot is gone: the
-- point from which the authz-worker removes the cluster's tuple.
SELECT EXISTS (
    SELECT 1
    FROM tenant.clusters
    WHERE tenant.clusters.id = @cluster_id
      AND tenant.clusters.deleted IS NOT NULL
      AND tenant.clusters.shoot_status = 'deleted'
)::boolean;

-- name: NodePoolClusterDeletionConfirmed :one
-- ClusterDeletionConfirmed for the cluster of a node pool.
SELECT EXISTS (
    SELECT 1
    FROM tenant.node_pools
    JOIN tenant.clusters ON tenant.clusters.id = tenant.node_pools.cluster_id
    WHERE tenant.node_pools.id = @node_pool_id
      AND tenant.clusters.deleted IS NOT NULL
      AND tenant.clusters.shoot_status = 'deleted'
)::boolean;

-- name: ClusterDelete :execrows
UPDATE tenant.clusters
SET deleted = NOW()
WHERE id = $1 AND deleted IS NULL;

-- name: ClusterGetEvents :many
-- Get event history for a cluster
SELECT
    id,
    cluster_id,
    event_type,
    created,
    sync_action,
    message,
    attempt
FROM tenant.cluster_events
WHERE cluster_id = $1
ORDER BY created DESC, id DESC
LIMIT $2;

-- name: ClusterCreateSyncRequestedEvent :exec
-- Insert sync_requested event when cluster is created/updated.
INSERT INTO tenant.cluster_events (
    cluster_id,
    event_type,
    sync_action
)
VALUES ($1, 'sync_requested', $2);

-- name: ClusterDefaultsGet :one
-- The cluster's per-container resource defaults. A NULL column means no
-- default is set for that field.
SELECT
    default_memory_request_mi,
    default_memory_limit_mi,
    default_cpu_request_m,
    default_cpu_limit_m
FROM tenant.clusters
WHERE id = @id
  AND deleted IS NULL;

-- name: ClusterDefaultsUpdate :execrows
-- Replaces all four defaults: a NULL argument clears that default. Lowering a
-- default below an active project's raises cluster_defaults_below_project.
UPDATE tenant.clusters
SET default_memory_request_mi = @default_memory_request_mi,
    default_memory_limit_mi   = @default_memory_limit_mi,
    default_cpu_request_m     = @default_cpu_request_m,
    default_cpu_limit_m       = @default_cpu_limit_m
WHERE id = @id AND deleted IS NULL;

-- name: ClusterUserAccess :one
-- access_level is the access the user gets inside the cluster: 'admin' for an accepted
-- organization admin, 'member' for an accepted organization member who is a
-- member of one of the cluster's projects, 'none' otherwise. The console uses
-- it to know what in-cluster pages will work for the user. created lets the
-- caller tell a cluster whose authz tuples may not have synced yet.
-- The same rule as cluster-worker's ResolveUserAccess
-- (cluster-worker/pkg/db/user_access.sql), which grants that access; change
-- them together.
SELECT
    CASE
        WHEN EXISTS (
            SELECT 1
            FROM tenant.organizations_users
            WHERE tenant.organizations_users.organization_id = tenant.clusters.organization_id
                AND tenant.organizations_users.user_id = @user_id
                AND tenant.organizations_users.permission = 'admin'
                AND tenant.organizations_users.status = 'accepted'
                AND tenant.organizations_users.deleted IS NULL
        )
            THEN 'admin'
        WHEN EXISTS (
            SELECT 1
            FROM tenant.projects
            JOIN tenant.project_members
                ON tenant.project_members.project_id = tenant.projects.id
            WHERE tenant.projects.cluster_id = tenant.clusters.id
                AND tenant.projects.deleted IS NULL
                AND tenant.project_members.user_id = @user_id
                AND tenant.project_members.deleted IS NULL
        )
            AND EXISTS (
                SELECT 1
                FROM tenant.organizations_users
                WHERE tenant.organizations_users.organization_id = tenant.clusters.organization_id
                    AND tenant.organizations_users.user_id = @user_id
                    AND tenant.organizations_users.status = 'accepted'
                    AND tenant.organizations_users.deleted IS NULL
            )
            THEN 'member'
        ELSE 'none'
    END::text AS access_level,
    tenant.clusters.created
FROM tenant.clusters
WHERE tenant.clusters.id = @cluster_id;
