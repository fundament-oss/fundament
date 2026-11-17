-- Submission queries for admin.v1.ReviewService. The admin role's policies are
-- USING (true) — a reviewer acts on submissions from every publishing
-- organization — so unlike the registry's queries these filter nothing by
-- tenancy, only by lifecycle.
--
-- funops/pkg/db/plugin.sql carries the operator CLI's copy of the decision
-- transitions below; keep the two in step.

-- name: SubmissionList :many
-- Returns every round; the handler derives each round's own status (open,
-- withdrawn, rejected, changes requested, approving) from what the row records
-- and filters on that. Filtering here on plugin_definitions.status would be
-- wrong twice over: a version's closed rounds would surface under the status
-- its open round holds, and a decided round would change status when the
-- version moves on (FUN-20: the version's column stays authoritative, so a
-- round's outcome is derived, never stored).
SELECT
	submissions.id,
	plugin_definitions.plugin_id,
	submissions.plugin_definition_id,
	plugins.organization_id,
	submissions.submitter_user_id,
	plugin_definitions.status,
	submissions.submitted,
	submissions.reviewed,
	submissions.closed,
	submissions.reviewer_user_id,
	submissions.rejection_reason,
	submissions.feedback,
	plugin_definitions.logo,
	plugin_definitions.logo_dark
FROM appstore.submissions
JOIN appstore.plugin_definitions ON plugin_definitions.id = submissions.plugin_definition_id
JOIN appstore.plugins ON plugins.id = plugin_definitions.plugin_id
WHERE submissions.deleted IS NULL
  AND plugin_definitions.deleted IS NULL
  AND plugins.deleted IS NULL
ORDER BY submissions.submitted DESC;

-- name: SubmissionGetByID :one
SELECT
	submissions.id,
	plugin_definitions.plugin_id,
	submissions.plugin_definition_id,
	plugins.organization_id,
	submissions.submitter_user_id,
	plugin_definitions.status,
	submissions.submitted,
	submissions.reviewed,
	submissions.closed,
	submissions.reviewer_user_id,
	submissions.rejection_reason,
	submissions.feedback,
	plugin_definitions.logo,
	plugin_definitions.logo_dark
FROM appstore.submissions
JOIN appstore.plugin_definitions ON plugin_definitions.id = submissions.plugin_definition_id
JOIN appstore.plugins ON plugins.id = plugin_definitions.plugin_id
WHERE submissions.id = sqlc.arg('id')::uuid
  AND submissions.deleted IS NULL
  AND plugin_definitions.deleted IS NULL
  AND plugins.deleted IS NULL;

-- name: SubmissionLatestReviewedID :one
-- The newest decided round of a version. Approval is terminal, so on an
-- APPROVED version this is the approving round; every earlier reviewed round
-- without a rejection reason was a change request.
SELECT id
FROM appstore.submissions
WHERE plugin_definition_id = sqlc.arg('plugin_definition_id')::uuid
  AND reviewed IS NOT NULL
  AND deleted IS NULL
ORDER BY submitted DESC
LIMIT 1;

-- name: SubmissionDecide :execrows
-- Every decision closes the round in the same statement that records it, so
-- submissions_ck_reviewed and submissions_ck_closed hold. closed IS NULL is the
-- guard: zero rows means the round was decided or withdrawn underneath the
-- handler, and the caller must not report a decision it did not make.
UPDATE appstore.submissions SET
	reviewer_user_id = sqlc.arg('reviewer_user_id')::uuid,
	reviewed = now(),
	closed = now(),
	rejection_reason = sqlc.narg('rejection_reason')::text,
	feedback = sqlc.arg('feedback')::text
WHERE id = sqlc.arg('id')::uuid
  AND closed IS NULL
  AND deleted IS NULL;

-- name: PluginVersionApprove :execrows
-- Approval is the one transition that stamps published, which is what makes
-- the listing catalog-visible. The status guard mirrors the registry's
-- PluginVersionSetStatus: zero rows means the version left PENDING underneath
-- the handler.
UPDATE appstore.plugin_definitions SET
	status = 'approved',
	published = now()
WHERE id = sqlc.arg('id')::uuid
  AND status = 'pending'
  AND deleted IS NULL;

-- name: PluginVersionSetStatus :execrows
-- The non-publishing decisions: changes_requested and rejected. Only a PENDING
-- version can be decided, so the guard is a constant rather than a parameter.
UPDATE appstore.plugin_definitions SET status = sqlc.arg('status')::text
WHERE id = sqlc.arg('id')::uuid
  AND status = 'pending'
  AND deleted IS NULL;

-- name: ReviewerList :many
-- The staff who decided a round, so a Submission's reviewer_user_id resolves
-- to a name. Soft-deleted users stay in: someone who has since left still made
-- the decision. The role can read dcim.users.id and name only, not email.
SELECT dcim.users.id, dcim.users.name
FROM dcim.users
WHERE dcim.users.id IN (
	SELECT appstore.submissions.reviewer_user_id
	FROM appstore.submissions
	WHERE appstore.submissions.reviewer_user_id IS NOT NULL
	  AND appstore.submissions.deleted IS NULL
)
ORDER BY dcim.users.name, dcim.users.id;

-- Listing sync on approval: the fields definition.yaml owns are copied from
-- the approved manifest onto the listing when that version is the newest
-- published one (common/pluginlisting).

-- name: PluginVersionGetManifest :one
SELECT plugin_id, plugin_version, manifest
FROM appstore.plugin_definitions
WHERE id = sqlc.arg('id')::uuid
  AND deleted IS NULL;

-- name: PluginLockForSync :one
-- Serializes concurrent approvals of one plugin, so each sees the other's
-- published version before deciding which is newest.
SELECT id
FROM appstore.plugins
WHERE id = sqlc.arg('id')::uuid
  AND deleted IS NULL
FOR UPDATE;

-- name: PluginVersionsPublishedExcept :many
SELECT plugin_version
FROM appstore.plugin_definitions
WHERE plugin_id = sqlc.arg('plugin_id')::uuid
  AND id <> sqlc.arg('id')::uuid
  AND published IS NOT NULL
  AND deleted IS NULL;

-- name: PluginListingSync :exec
UPDATE appstore.plugins SET
	display_name = sqlc.arg('display_name')::text,
	description_short = sqlc.arg('description_short')::text,
	repository_url = sqlc.narg('repository_url')::text,
	license = sqlc.arg('license')::text,
	updated = now()
WHERE id = sqlc.arg('id')::uuid
  AND deleted IS NULL;

-- name: PluginTagsDeleteByPluginID :exec
-- An edge, not an entity: replacement removes it outright.
DELETE FROM appstore.plugins_tags
WHERE plugin_id = sqlc.arg('plugin_id')::uuid;

-- name: TagInsertIfMissing :exec
-- DO NOTHING, not DO UPDATE: tags are a vocabulary shared across publishers.
INSERT INTO appstore.tags (name) VALUES (sqlc.arg('name')::text)
ON CONFLICT (name, deleted) DO NOTHING;

-- name: TagGetByName :one
SELECT id
FROM appstore.tags
WHERE name = sqlc.arg('name')::text
  AND deleted IS NULL;

-- name: PluginTagInsert :exec
INSERT INTO appstore.plugins_tags (plugin_id, tag_id)
VALUES (sqlc.arg('plugin_id')::uuid, sqlc.arg('tag_id')::uuid)
ON CONFLICT DO NOTHING;
