SET SESSION statement_timeout = 3000;
SET SESSION lock_timeout = 3000;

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

