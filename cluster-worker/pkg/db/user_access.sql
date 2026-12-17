-- name: ResolveUserAccess :one
-- Determines the desired access level for a user on a cluster.
-- Returns 'admin' if the user is an accepted org admin, 'member' if the user
-- is an accepted org member and a project member on any project in the
-- cluster, or 'none' otherwise. A project membership without an organization
-- membership grants nothing: it would come back into effect with a new
-- invitation.
-- Used by the write path (UserSyncHandler). organization-api's
-- ClusterUserAccess (organization-api/pkg/db/cluster.sql) tells the
-- console the same thing; change them together.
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
    END AS access_level
FROM tenant.clusters
WHERE tenant.clusters.id = @cluster_id
LIMIT 1;

-- name: UserListForCluster :many
-- Returns all users who should have access to a cluster, with their access level.
-- Project members count only while they are accepted org members; org admins
-- are listed once, as admin.
-- Used by the reconciliation loop to compare against actual state on the shoot.
SELECT
    tenant.users.id AS user_id,
    tenant.users.email,
    CASE
        WHEN tenant.organizations_users.permission = 'admin'
            AND tenant.organizations_users.status = 'accepted'
            AND tenant.organizations_users.deleted IS NULL
            THEN 'admin'
        ELSE 'member'
    END AS access_level
FROM tenant.clusters
JOIN tenant.organizations_users
    ON tenant.organizations_users.organization_id = tenant.clusters.organization_id
    AND tenant.organizations_users.status = 'accepted'
    AND tenant.organizations_users.deleted IS NULL
JOIN tenant.users ON tenant.users.id = tenant.organizations_users.user_id AND tenant.users.deleted IS NULL
WHERE tenant.clusters.id = @cluster_id
    AND tenant.organizations_users.permission = 'admin'
UNION ALL
SELECT DISTINCT
    tenant.users.id AS user_id,
    tenant.users.email,
    'member' AS access_level
FROM tenant.clusters
JOIN tenant.projects
    ON tenant.projects.cluster_id = tenant.clusters.id AND tenant.projects.deleted IS NULL
JOIN tenant.project_members
    ON tenant.project_members.project_id = tenant.projects.id AND tenant.project_members.deleted IS NULL
JOIN tenant.users ON tenant.users.id = tenant.project_members.user_id AND tenant.users.deleted IS NULL
WHERE tenant.clusters.id = @cluster_id
    AND EXISTS (
        SELECT 1 FROM tenant.organizations_users
        WHERE tenant.organizations_users.organization_id = tenant.clusters.organization_id
            AND tenant.organizations_users.user_id = tenant.project_members.user_id
            AND tenant.organizations_users.permission != 'admin'
            AND tenant.organizations_users.status = 'accepted'
            AND tenant.organizations_users.deleted IS NULL
    );
