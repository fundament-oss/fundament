SET SESSION statement_timeout = 3000;
SET SESSION lock_timeout = 3000;

-- Carry each listing's logos over from its most recently published version
-- before the definition columns go.
WITH newest AS (
	SELECT DISTINCT ON (plugin_id) plugin_id, logo, logo_dark
	FROM "appstore"."plugin_definitions"
	WHERE published IS NOT NULL
	  AND deleted IS NULL
	ORDER BY plugin_id, published DESC
)
UPDATE "appstore"."plugins"
SET logo = newest.logo,
	logo_dark = newest.logo_dark
FROM newest
WHERE newest.plugin_id = plugins.id;

/* Hazards:
 - DELETES_DATA: Deletes all values in the column
*/
ALTER TABLE "appstore"."plugin_definitions" DROP COLUMN "logo";

/* Hazards:
 - DELETES_DATA: Deletes all values in the column
*/
ALTER TABLE "appstore"."plugin_definitions" DROP COLUMN "logo_dark";

/* Hazards:
 - AUTHZ_UPDATE: Revoking privileges could cause queries to fail if not correctly configured.
*/
REVOKE UPDATE ON "appstore"."plugins" FROM "fun_marketplace_registry_api";

/* Hazards:
 - AUTHZ_UPDATE: Granting privileges could allow unauthorized access to data.
*/
GRANT UPDATE ("visibility", "listing_draft", "updated", "deleted") ON "appstore"."plugins" TO "fun_marketplace_registry_api";

COMMENT ON COLUMN "appstore"."plugins"."logo" IS 'Logo as a data: URI, uploaded through UpdatePlugin. Empty means none.';

COMMENT ON COLUMN "appstore"."plugins"."logo_dark" IS 'Dark-mode logo as a data: URI, uploaded through UpdatePlugin. Empty means none.';

