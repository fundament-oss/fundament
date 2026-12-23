-- ** Database generated with pgModeler (PostgreSQL Database Modeler).
-- ** pgModeler version: 2.0.0-beta
-- ** PostgreSQL version: 18.0
-- ** Project Site: pgmodeler.io
-- ** Model Author: ---

SET check_function_bodies = false;
-- ddl-end --

-- object: tenant | type: SCHEMA --
-- DROP SCHEMA IF EXISTS tenant CASCADE;
CREATE SCHEMA tenant;
-- ddl-end --
ALTER SCHEMA tenant OWNER TO fun_owner;
-- ddl-end --

-- object: appstore | type: SCHEMA --
-- DROP SCHEMA IF EXISTS appstore CASCADE;
CREATE SCHEMA appstore;
-- ddl-end --
ALTER SCHEMA appstore OWNER TO fun_owner;
-- ddl-end --

-- object: catalog | type: SCHEMA --
-- DROP SCHEMA IF EXISTS catalog CASCADE;
CREATE SCHEMA catalog;
-- ddl-end --
ALTER SCHEMA catalog OWNER TO fun_owner;
-- ddl-end --

-- object: authn | type: SCHEMA --
-- DROP SCHEMA IF EXISTS authn CASCADE;
CREATE SCHEMA authn;
-- ddl-end --
ALTER SCHEMA authn OWNER TO fun_owner;
-- ddl-end --

-- object: authz | type: SCHEMA --
-- DROP SCHEMA IF EXISTS authz CASCADE;
CREATE SCHEMA authz;
-- ddl-end --
ALTER SCHEMA authz OWNER TO fun_owner;
-- ddl-end --

-- object: dcim | type: SCHEMA --
-- DROP SCHEMA IF EXISTS dcim CASCADE;
CREATE SCHEMA dcim;
-- ddl-end --
ALTER SCHEMA dcim OWNER TO fun_owner;
-- ddl-end --

SET search_path TO pg_catalog,public,tenant,appstore,catalog,authn,authz,dcim;
-- ddl-end --

-- object: tenant.organizations | type: TABLE --
-- DROP TABLE IF EXISTS tenant.organizations CASCADE;
CREATE TABLE tenant.organizations (
	id uuid NOT NULL DEFAULT uuidv7(),
	name text NOT NULL,
	alias text NOT NULL,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	quota_clusters integer NOT NULL DEFAULT 1,
	listed_publicly boolean NOT NULL DEFAULT false,
	CONSTRAINT organizations_pk PRIMARY KEY (id),
	CONSTRAINT organizations_uq_name UNIQUE NULLS NOT DISTINCT (name,deleted),
	CONSTRAINT organizations_ck_name CHECK (name ~ '^[a-z][a-z0-9-]*[a-z0-9]$' AND name !~ '--'),
	CONSTRAINT organizations_ck_alias CHECK (char_length(alias) >= 1 AND char_length(alias) <= 255),
	CONSTRAINT organizations_ck_quota_clusters CHECK (quota_clusters >= 0)
);
-- ddl-end --
COMMENT ON COLUMN tenant.organizations.listed_publicly IS E'Whether the public platform overview (FUN-23) names this organization. Every live organization is counted there; one that is not listed appears without its name and alias.';
-- ddl-end --
ALTER TABLE tenant.organizations OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE tenant.organizations ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: tenant.projects | type: TABLE --
-- DROP TABLE IF EXISTS tenant.projects CASCADE;
CREATE TABLE tenant.projects (
	id uuid NOT NULL DEFAULT uuidv7(),
	cluster_id uuid NOT NULL,
	name text NOT NULL,
	alias text NOT NULL,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	default_memory_request_mi integer,
	default_memory_limit_mi integer,
	default_cpu_request_m integer,
	default_cpu_limit_m integer,
	CONSTRAINT projects_pk PRIMARY KEY (id),
	CONSTRAINT projects_uq_cluster_name UNIQUE NULLS NOT DISTINCT (cluster_id,name,deleted),
	CONSTRAINT projects_ck_alias CHECK (char_length(alias) >= 1 AND char_length(alias) <= 255),
	CONSTRAINT projects_ck_default_memory_request_mi CHECK (default_memory_request_mi IS NULL OR default_memory_request_mi > 0),
	CONSTRAINT projects_ck_default_memory_limit_mi CHECK (default_memory_limit_mi IS NULL OR default_memory_limit_mi > 0),
	CONSTRAINT projects_ck_default_cpu_request_m CHECK (default_cpu_request_m IS NULL OR default_cpu_request_m > 0),
	CONSTRAINT projects_ck_default_cpu_limit_m CHECK (default_cpu_limit_m IS NULL OR default_cpu_limit_m > 0),
	CONSTRAINT projects_ck_default_memory_limit_gte_request CHECK (default_memory_limit_mi IS NULL OR default_memory_request_mi IS NULL OR default_memory_limit_mi >= default_memory_request_mi),
	CONSTRAINT projects_ck_default_cpu_limit_gte_request CHECK (default_cpu_limit_m IS NULL OR default_cpu_request_m IS NULL OR default_cpu_limit_m >= default_cpu_request_m)
);
-- ddl-end --
ALTER TABLE tenant.projects OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE tenant.projects ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: tenant.namespaces | type: TABLE --
-- DROP TABLE IF EXISTS tenant.namespaces CASCADE;
CREATE TABLE tenant.namespaces (
	id uuid NOT NULL DEFAULT uuidv7(),
	project_id uuid NOT NULL,
	name text NOT NULL,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT namespaces_pk PRIMARY KEY (id),
	CONSTRAINT namespaces_ck_name CHECK (name = name),
	CONSTRAINT namespaces_uq_name UNIQUE NULLS NOT DISTINCT (project_id,name,deleted)
);
-- ddl-end --
ALTER TABLE tenant.namespaces OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE tenant.namespaces ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: tenant.clusters_tr_verify_deleted | type: FUNCTION --
-- DROP FUNCTION IF EXISTS tenant.clusters_tr_verify_deleted() CASCADE;
CREATE OR REPLACE FUNCTION tenant.clusters_tr_verify_deleted ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY INVOKER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
BEGIN
	IF NEW.deleted IS NOT NULL AND EXISTS (
		SELECT 1
		FROM tenant.projects
		WHERE
			cluster_id = NEW.id
			AND deleted IS NULL
	) THEN
		RAISE EXCEPTION 'Cannot delete cluster with undeleted projects';
	END IF;
	RETURN NEW;
END;
$function$;
-- ddl-end --
ALTER FUNCTION tenant.clusters_tr_verify_deleted() OWNER TO postgres;
-- ddl-end --

-- object: tenant.node_pool_outbox_trigger | type: FUNCTION --
-- DROP FUNCTION IF EXISTS tenant.node_pool_outbox_trigger() CASCADE;
CREATE OR REPLACE FUNCTION tenant.node_pool_outbox_trigger ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY DEFINER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
BEGIN
    INSERT INTO tenant.cluster_outbox (node_pool_id, event, source)
    VALUES (
        COALESCE(NEW.id, OLD.id),
        CASE
            WHEN TG_OP = 'INSERT' THEN 'created'
            WHEN OLD.deleted IS NULL AND NEW.deleted IS NOT NULL THEN 'deleted'
            ELSE 'updated'
        END,
        'trigger'
    );
    -- Wake the cluster's rows parked until its first pool. The cluster row is
    -- locked first: a worker about to park locks it too and rechecks the pools
    -- under that lock, so a pool is either seen by the recheck or finds the
    -- row parked. Only parked rows are touched: a claimed row is never one, so
    -- this never waits for a sync in progress.
    IF TG_OP = 'INSERT' AND NEW.deleted IS NULL THEN
        PERFORM 1 FROM tenant.clusters
        WHERE tenant.clusters.id = NEW.cluster_id
        FOR NO KEY UPDATE;
        UPDATE tenant.cluster_outbox
        SET retry_after = now()
        WHERE tenant.cluster_outbox.cluster_id = NEW.cluster_id
          AND tenant.cluster_outbox.status IN ('pending', 'retrying')
          AND tenant.cluster_outbox.retry_after = 'infinity';
    END IF;
    RETURN NULL;
END;
$function$;
-- ddl-end --
ALTER FUNCTION tenant.node_pool_outbox_trigger() OWNER TO fun_owner;
-- ddl-end --

-- object: tenant.node_pool_region_match_trigger | type: FUNCTION --
-- DROP FUNCTION IF EXISTS tenant.node_pool_region_match_trigger() CASCADE;
CREATE OR REPLACE FUNCTION tenant.node_pool_region_match_trigger ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY DEFINER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
BEGIN
    IF NEW.region_machine_type_id IS NOT NULL THEN
        IF (SELECT region_id FROM catalog.region_machine_types WHERE id = NEW.region_machine_type_id)
           IS DISTINCT FROM
           (SELECT region_id FROM tenant.clusters WHERE id = NEW.cluster_id)
        THEN
            RAISE EXCEPTION 'node_pool region_machine_type region does not match cluster region'
                        USING HINT = 'node_pool_region_mismatch';
        END IF;
    END IF;
    RETURN NULL;
END;
$function$;
-- ddl-end --
ALTER FUNCTION tenant.node_pool_region_match_trigger() OWNER TO fun_owner;
-- ddl-end --

-- object: tenant.organization_clusters_in_use | type: FUNCTION --
-- DROP FUNCTION IF EXISTS tenant.organization_clusters_in_use(uuid) CASCADE;
CREATE OR REPLACE FUNCTION tenant.organization_clusters_in_use (IN p_organization_id uuid)
	RETURNS bigint
	LANGUAGE plpgsql
	STABLE 
	CALLED ON NULL INPUT
	SECURITY INVOKER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
BEGIN
    -- What counts against quota_clusters: the organization's live clusters, and
    -- its deleted ones until Gardener confirms the shoot is gone, since those
    -- still hold machines. The same definition as OrganizationCountLiveClusters
    -- in funops.
    RETURN (
        SELECT count(*)
        FROM tenant.clusters
        WHERE tenant.clusters.organization_id = p_organization_id
          AND (tenant.clusters.deleted IS NULL OR tenant.clusters.shoot_status IS DISTINCT FROM 'deleted')
    );
END;
$function$;
-- ddl-end --
ALTER FUNCTION tenant.organization_clusters_in_use(uuid) OWNER TO fun_owner;
-- ddl-end --

-- object: tenant.organization_nodes_in_use | type: FUNCTION --
-- DROP FUNCTION IF EXISTS tenant.organization_nodes_in_use(uuid,uuid) CASCADE;
CREATE OR REPLACE FUNCTION tenant.organization_nodes_in_use (IN p_organization_id uuid, IN p_region_machine_type_id uuid)
	RETURNS bigint
	LANGUAGE plpgsql
	STABLE 
	CALLED ON NULL INPUT
	SECURITY INVOKER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
BEGIN
    -- What counts against a machine quota: the autoscale maxima of the live
    -- node pools of that machine type and region on the organization's
    -- clusters, deleted clusters included until their shoot is gone. A pool
    -- the migration could not link to the catalog is outside every quota and
    -- is not counted; the trigger stops it from growing.
    -- A pool without a catalog reference counts when its cluster's region and
    -- its machine type name resolve to the offering, as the trigger resolves it.
    RETURN (
        SELECT coalesce(sum(tenant.node_pools.autoscale_max), 0)
        FROM tenant.node_pools
        JOIN tenant.clusters ON tenant.clusters.id = tenant.node_pools.cluster_id
        WHERE tenant.clusters.organization_id = p_organization_id
          AND tenant.node_pools.deleted IS NULL
          AND (tenant.clusters.deleted IS NULL OR tenant.clusters.shoot_status IS DISTINCT FROM 'deleted')
          AND (tenant.node_pools.region_machine_type_id = p_region_machine_type_id
               OR (tenant.node_pools.region_machine_type_id IS NULL
                   AND EXISTS (
                       SELECT 1
                       FROM catalog.region_machine_types
                       JOIN catalog.machine_types ON catalog.machine_types.id = catalog.region_machine_types.machine_type_id
                       WHERE catalog.region_machine_types.id = p_region_machine_type_id
                         AND catalog.region_machine_types.region_id = tenant.clusters.region_id
                         AND catalog.machine_types.name = tenant.node_pools.machine_type)))
    );
END;
$function$;
-- ddl-end --
ALTER FUNCTION tenant.organization_nodes_in_use(uuid,uuid) OWNER TO fun_owner;
-- ddl-end --

-- object: tenant.clusters_tr_verify_quota | type: FUNCTION --
-- DROP FUNCTION IF EXISTS tenant.clusters_tr_verify_quota() CASCADE;
CREATE OR REPLACE FUNCTION tenant.clusters_tr_verify_quota ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY DEFINER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
DECLARE
    v_quota integer;
BEGIN
    -- Only creation is checked: a quota lowered below what an organization
    -- already runs leaves its clusters alone and stops the next one.
    IF NEW.deleted IS NOT NULL THEN
        RETURN NULL;
    END IF;

    -- FOR NO KEY UPDATE serialises the count with other cluster inserts for
    -- this organization, without blocking the key-share locks of foreign keys.
    SELECT tenant.organizations.quota_clusters INTO v_quota
    FROM tenant.organizations
    WHERE tenant.organizations.id = NEW.organization_id
    FOR NO KEY UPDATE;

    IF tenant.organization_clusters_in_use(NEW.organization_id) > v_quota THEN
        RAISE EXCEPTION 'the organization has reached its quota of % cluster(s)', v_quota
                    USING HINT = 'cluster_quota_exceeded';
    END IF;
    RETURN NULL;
END;
$function$;
-- ddl-end --
ALTER FUNCTION tenant.clusters_tr_verify_quota() OWNER TO fun_owner;
-- ddl-end --

-- object: tenant.node_pools_tr_verify_quota | type: FUNCTION --
-- DROP FUNCTION IF EXISTS tenant.node_pools_tr_verify_quota() CASCADE;
CREATE OR REPLACE FUNCTION tenant.node_pools_tr_verify_quota ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY DEFINER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
DECLARE
    v_organization_id uuid;
    v_offering uuid;
    v_quota integer;
    v_in_use bigint;
    v_machine_type text;
    v_region text;
BEGIN
    IF NEW.deleted IS NOT NULL THEN
        RETURN NULL;
    END IF;

    -- Only growth is checked: a pool that shrinks or keeps its maximum stays
    -- valid under a quota lowered below what the organization already runs.
    IF TG_OP = 'UPDATE'
       AND NEW.autoscale_max <= OLD.autoscale_max
       AND NEW.region_machine_type_id IS NOT DISTINCT FROM OLD.region_machine_type_id
    THEN
        RETURN NULL;
    END IF;

    SELECT tenant.clusters.organization_id INTO v_organization_id
    FROM tenant.clusters
    WHERE tenant.clusters.id = NEW.cluster_id;

    -- A pool from before the catalog carries no offering: match it on the
    -- cluster's region and its machine type name, as the migration did for
    -- the rows it could. One that matches nothing is outside every quota, so
    -- it may keep running but not grow.
    v_offering := NEW.region_machine_type_id;
    IF v_offering IS NULL THEN
        SELECT catalog.region_machine_types.id INTO v_offering
        FROM catalog.region_machine_types
        JOIN catalog.machine_types ON catalog.machine_types.id = catalog.region_machine_types.machine_type_id
        JOIN tenant.clusters ON tenant.clusters.region_id = catalog.region_machine_types.region_id
        WHERE tenant.clusters.id = NEW.cluster_id
          AND catalog.machine_types.name = NEW.machine_type;
        IF v_offering IS NULL THEN
            RAISE EXCEPTION 'node pool % has machine type %, which the catalog does not offer in its region, so no quota covers it; it cannot be added or grown until an operator links it', NEW.name, NEW.machine_type
                        USING HINT = 'node_pool_quota_unresolvable';
        END IF;
    END IF;

    -- Serialises the sum with the other node pool changes of the organization.
    PERFORM 1
    FROM tenant.organizations
    WHERE tenant.organizations.id = v_organization_id
    FOR NO KEY UPDATE;

    SELECT tenant.organization_machine_quotas.max_nodes INTO v_quota
    FROM tenant.organization_machine_quotas
    WHERE tenant.organization_machine_quotas.organization_id = v_organization_id
      AND tenant.organization_machine_quotas.region_machine_type_id = v_offering;
    v_quota := coalesce(v_quota, 0);

    -- No quota means no pool of this kind at all, however small: a maximum of
    -- 0 would otherwise slip under the sum check. It is told apart from a quota
    -- that is used up, as only an operator can make the machine type available.
    IF v_quota = 0 THEN
        SELECT catalog.machine_types.name, catalog.regions.name INTO v_machine_type, v_region
        FROM catalog.region_machine_types
        JOIN catalog.machine_types ON catalog.machine_types.id = catalog.region_machine_types.machine_type_id
        JOIN catalog.regions ON catalog.regions.id = catalog.region_machine_types.region_id
        WHERE catalog.region_machine_types.id = v_offering;
        RAISE EXCEPTION 'machine type % is not available for this organization in region %; ask a platform operator for access', v_machine_type, v_region
                    USING HINT = 'node_pool_machine_type_unavailable';
    END IF;

    v_in_use := tenant.organization_nodes_in_use(v_organization_id, v_offering);
    IF v_in_use > v_quota THEN
        SELECT catalog.machine_types.name, catalog.regions.name INTO v_machine_type, v_region
        FROM catalog.region_machine_types
        JOIN catalog.machine_types ON catalog.machine_types.id = catalog.region_machine_types.machine_type_id
        JOIN catalog.regions ON catalog.regions.id = catalog.region_machine_types.region_id
        WHERE catalog.region_machine_types.id = v_offering;
        RAISE EXCEPTION 'node pools of machine type % in region % would total % nodes, over the organization''s quota of %; lower a node pool''s maximum or ask a platform operator for a higher quota', v_machine_type, v_region, v_in_use, v_quota
                    USING HINT = 'node_pool_quota_exceeded';
    END IF;
    RETURN NULL;
END;
$function$;
-- ddl-end --
ALTER FUNCTION tenant.node_pools_tr_verify_quota() OWNER TO fun_owner;
-- ddl-end --

-- object: tenant.project_defaults_violation | type: FUNCTION --
-- DROP FUNCTION IF EXISTS tenant.project_defaults_violation(integer,integer,integer,integer,integer,integer,integer,integer) CASCADE;
CREATE OR REPLACE FUNCTION tenant.project_defaults_violation (IN p_cluster_memory_request_mi integer, IN p_cluster_memory_limit_mi integer, IN p_cluster_cpu_request_m integer, IN p_cluster_cpu_limit_m integer, IN p_project_memory_request_mi integer, IN p_project_memory_limit_mi integer, IN p_project_cpu_request_m integer, IN p_project_cpu_limit_m integer)
	RETURNS text
	LANGUAGE plpgsql
	IMMUTABLE 
	CALLED ON NULL INPUT
	SECURITY INVOKER
	PARALLEL SAFE
	COST 1
	AS 
$function$
BEGIN
    -- A project default may never be higher than the cluster's, per field and
    -- only where both are set: an unset cluster default is no ceiling at all.
    -- The effective pair (the project's value, else the cluster's) must also
    -- stay a valid LimitRange, which a mix of set and unset values can break
    -- even though neither row violates its own limit >= request constraint.
    -- A comparison against NULL yields NULL, so every check below is skipped
    -- unless both of its sides are set.

    -- CPU, in millicores.
    IF p_project_cpu_request_m > p_cluster_cpu_request_m THEN
        RETURN format('default CPU request %sm exceeds the cluster''s %sm',
                      p_project_cpu_request_m, p_cluster_cpu_request_m);
    END IF;

    IF p_project_cpu_limit_m > p_cluster_cpu_limit_m THEN
        RETURN format('default CPU limit %sm exceeds the cluster''s %sm',
                      p_project_cpu_limit_m, p_cluster_cpu_limit_m);
    END IF;

    IF COALESCE(p_project_cpu_request_m, p_cluster_cpu_request_m)
       > COALESCE(p_project_cpu_limit_m, p_cluster_cpu_limit_m)
    THEN
        RETURN format('effective default CPU request %sm exceeds the effective limit %sm',
                      COALESCE(p_project_cpu_request_m, p_cluster_cpu_request_m),
                      COALESCE(p_project_cpu_limit_m, p_cluster_cpu_limit_m));
    END IF;

    -- Memory, in mebibytes.
    IF p_project_memory_request_mi > p_cluster_memory_request_mi THEN
        RETURN format('default memory request %sMi exceeds the cluster''s %sMi',
                      p_project_memory_request_mi, p_cluster_memory_request_mi);
    END IF;

    IF p_project_memory_limit_mi > p_cluster_memory_limit_mi THEN
        RETURN format('default memory limit %sMi exceeds the cluster''s %sMi',
                      p_project_memory_limit_mi, p_cluster_memory_limit_mi);
    END IF;

    IF COALESCE(p_project_memory_request_mi, p_cluster_memory_request_mi)
       > COALESCE(p_project_memory_limit_mi, p_cluster_memory_limit_mi)
    THEN
        RETURN format('effective default memory request %sMi exceeds the effective limit %sMi',
                      COALESCE(p_project_memory_request_mi, p_cluster_memory_request_mi),
                      COALESCE(p_project_memory_limit_mi, p_cluster_memory_limit_mi));
    END IF;

    RETURN NULL;
END;
$function$;
-- ddl-end --
ALTER FUNCTION tenant.project_defaults_violation(integer,integer,integer,integer,integer,integer,integer,integer) OWNER TO fun_owner;
-- ddl-end --

-- object: tenant.projects_tr_verify_defaults | type: FUNCTION --
-- DROP FUNCTION IF EXISTS tenant.projects_tr_verify_defaults() CASCADE;
CREATE OR REPLACE FUNCTION tenant.projects_tr_verify_defaults ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY DEFINER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
DECLARE
    v_cluster tenant.clusters;
    v_reason text;
BEGIN
    IF NEW.deleted IS NOT NULL THEN
        RETURN NULL;
    END IF;

    -- FOR SHARE, not a plain read: a cluster lowering its defaults holds the
    -- lock on its row, so under READ COMMITTED this check waits for it instead
    -- of passing against values that transaction is about to replace. The
    -- trigger body is volatile, so its query takes a fresh snapshot and sees
    -- whichever transaction committed first.
    SELECT * INTO v_cluster
    FROM tenant.clusters
    WHERE tenant.clusters.id = NEW.cluster_id
    FOR SHARE;

    v_reason := tenant.project_defaults_violation(
        v_cluster.default_memory_request_mi, v_cluster.default_memory_limit_mi,
        v_cluster.default_cpu_request_m, v_cluster.default_cpu_limit_m,
        NEW.default_memory_request_mi, NEW.default_memory_limit_mi,
        NEW.default_cpu_request_m, NEW.default_cpu_limit_m);
    IF v_reason IS NOT NULL THEN
        RAISE EXCEPTION '%', v_reason
                    USING HINT = 'project_defaults_exceed_cluster';
    END IF;

    RETURN NULL;
END;
$function$;
-- ddl-end --
ALTER FUNCTION tenant.projects_tr_verify_defaults() OWNER TO fun_owner;
-- ddl-end --

-- object: tenant.clusters_tr_verify_defaults | type: FUNCTION --
-- DROP FUNCTION IF EXISTS tenant.clusters_tr_verify_defaults() CASCADE;
CREATE OR REPLACE FUNCTION tenant.clusters_tr_verify_defaults ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY DEFINER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
DECLARE
    v_project tenant.projects;
    v_reason text;
BEGIN
    -- Lowering a cluster default below a project's is rejected rather than
    -- cascaded: the message names the project to lower first.
    FOR v_project IN
        SELECT *
        FROM tenant.projects
        WHERE tenant.projects.cluster_id = NEW.id
          AND tenant.projects.deleted IS NULL
        ORDER BY tenant.projects.name
    LOOP
        v_reason := tenant.project_defaults_violation(
            NEW.default_memory_request_mi, NEW.default_memory_limit_mi,
            NEW.default_cpu_request_m, NEW.default_cpu_limit_m,
            v_project.default_memory_request_mi, v_project.default_memory_limit_mi,
            v_project.default_cpu_request_m, v_project.default_cpu_limit_m);
        IF v_reason IS NOT NULL THEN
            RAISE EXCEPTION 'project %: %', v_project.name, v_reason
                        USING HINT = 'cluster_defaults_below_project';
        END IF;
    END LOOP;

    RETURN NULL;
END;
$function$;
-- ddl-end --
ALTER FUNCTION tenant.clusters_tr_verify_defaults() OWNER TO fun_owner;
-- ddl-end --

-- object: tenant.clusters_defaults_outbox_trigger | type: FUNCTION --
-- DROP FUNCTION IF EXISTS tenant.clusters_defaults_outbox_trigger() CASCADE;
CREATE OR REPLACE FUNCTION tenant.clusters_defaults_outbox_trigger ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY DEFINER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
BEGIN
    -- Reconcile the LimitRange of every active namespace on the cluster. No
    -- INSERT branch: a new cluster has no projects yet.
    IF NEW.deleted IS NULL
       AND (OLD.default_memory_request_mi IS DISTINCT FROM NEW.default_memory_request_mi
            OR OLD.default_memory_limit_mi IS DISTINCT FROM NEW.default_memory_limit_mi
            OR OLD.default_cpu_request_m IS DISTINCT FROM NEW.default_cpu_request_m
            OR OLD.default_cpu_limit_m IS DISTINCT FROM NEW.default_cpu_limit_m)
    THEN
        INSERT INTO tenant.cluster_outbox (namespace_id, event, source)
        SELECT tenant.namespaces.id, 'updated', 'trigger'
        FROM tenant.namespaces
        JOIN tenant.projects ON tenant.projects.id = tenant.namespaces.project_id
        WHERE tenant.projects.cluster_id = NEW.id
          AND tenant.projects.deleted IS NULL
          AND tenant.namespaces.deleted IS NULL;
    END IF;

    RETURN NULL;
END;
$function$;
-- ddl-end --
ALTER FUNCTION tenant.clusters_defaults_outbox_trigger() OWNER TO fun_owner;
-- ddl-end --

-- object: tenant.projects_defaults_outbox_trigger | type: FUNCTION --
-- DROP FUNCTION IF EXISTS tenant.projects_defaults_outbox_trigger() CASCADE;
CREATE OR REPLACE FUNCTION tenant.projects_defaults_outbox_trigger ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY DEFINER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
BEGIN
    -- Reconcile the LimitRange of the project's active namespaces. No INSERT
    -- branch: a new project has no namespaces yet.
    IF NEW.deleted IS NULL
       AND (OLD.default_memory_request_mi IS DISTINCT FROM NEW.default_memory_request_mi
            OR OLD.default_memory_limit_mi IS DISTINCT FROM NEW.default_memory_limit_mi
            OR OLD.default_cpu_request_m IS DISTINCT FROM NEW.default_cpu_request_m
            OR OLD.default_cpu_limit_m IS DISTINCT FROM NEW.default_cpu_limit_m)
    THEN
        INSERT INTO tenant.cluster_outbox (namespace_id, event, source)
        SELECT tenant.namespaces.id, 'updated', 'trigger'
        FROM tenant.namespaces
        WHERE tenant.namespaces.project_id = NEW.id
          AND tenant.namespaces.deleted IS NULL;
    END IF;

    RETURN NULL;
END;
$function$;
-- ddl-end --
ALTER FUNCTION tenant.projects_defaults_outbox_trigger() OWNER TO fun_owner;
-- ddl-end --

-- object: tenant.namespace_outbox_trigger | type: FUNCTION --
-- DROP FUNCTION IF EXISTS tenant.namespace_outbox_trigger() CASCADE;
CREATE OR REPLACE FUNCTION tenant.namespace_outbox_trigger ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY DEFINER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
BEGIN
    IF TG_OP = 'INSERT' OR NEW IS DISTINCT FROM OLD THEN
        INSERT INTO tenant.cluster_outbox (namespace_id, event, source)
        VALUES (
            COALESCE(NEW.id, OLD.id),
            CASE
                WHEN TG_OP = 'INSERT' THEN 'created'
                WHEN OLD.deleted IS NULL AND NEW.deleted IS NOT NULL THEN 'deleted'
                ELSE 'updated'
            END,
            'trigger'
        );
    END IF;
    RETURN NULL;
END;
$function$;
-- ddl-end --
ALTER FUNCTION tenant.namespace_outbox_trigger() OWNER TO fun_owner;
-- ddl-end --

-- object: tenant.cluster_outbox_cluster_trigger | type: FUNCTION --
-- DROP FUNCTION IF EXISTS tenant.cluster_outbox_cluster_trigger() CASCADE;
CREATE OR REPLACE FUNCTION tenant.cluster_outbox_cluster_trigger ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY DEFINER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
BEGIN
    IF TG_OP = 'INSERT'
       OR OLD.deleted IS DISTINCT FROM NEW.deleted
       OR OLD.region IS DISTINCT FROM NEW.region
       OR OLD.kubernetes_version IS DISTINCT FROM NEW.kubernetes_version
    THEN
        INSERT INTO tenant.cluster_outbox (cluster_id, event, source)
        VALUES (COALESCE(NEW.id, OLD.id),
                CASE
                    WHEN TG_OP = 'INSERT' THEN 'created'
                    WHEN OLD.deleted IS NULL AND NEW.deleted IS NOT NULL THEN 'deleted'
                    ELSE 'updated'
                END,
                'trigger');
    END IF;
    -- A row parked until the cluster's first node pool would wait forever once
    -- the cluster is deleted: wake the cluster's parked rows, so they run the
    -- delete path and complete. This update holds the cluster row, which a
    -- worker about to park locks before it rechecks (see the node pool trigger).
    IF TG_OP = 'UPDATE' AND OLD.deleted IS NULL AND NEW.deleted IS NOT NULL THEN
        UPDATE tenant.cluster_outbox
        SET retry_after = now()
        WHERE tenant.cluster_outbox.cluster_id = NEW.id
          AND tenant.cluster_outbox.status IN ('pending', 'retrying')
          AND tenant.cluster_outbox.retry_after = 'infinity';
    END IF;
    RETURN NEW;
END;
$function$;
-- ddl-end --
ALTER FUNCTION tenant.cluster_outbox_cluster_trigger() OWNER TO fun_owner;
-- ddl-end --

-- object: tenant.cluster_outbox_organization_user_trigger | type: FUNCTION --
-- DROP FUNCTION IF EXISTS tenant.cluster_outbox_organization_user_trigger() CASCADE;
CREATE OR REPLACE FUNCTION tenant.cluster_outbox_organization_user_trigger ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY DEFINER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
BEGIN
    IF TG_OP = 'INSERT' OR NEW IS DISTINCT FROM OLD THEN
        INSERT INTO tenant.cluster_outbox (organization_user_id, event, source)
        VALUES (
            COALESCE(NEW.id, OLD.id),
            CASE
                WHEN TG_OP = 'INSERT' THEN 'created'
                WHEN OLD.deleted IS NULL AND NEW.deleted IS NOT NULL THEN 'deleted'
                ELSE 'updated'
            END,
            'trigger'
        );
    END IF;
    RETURN COALESCE(NEW, OLD);
END;
$function$;
-- ddl-end --
ALTER FUNCTION tenant.cluster_outbox_organization_user_trigger() OWNER TO fun_owner;
-- ddl-end --

-- object: tenant.organizations_users_tr_remove_project_memberships | type: FUNCTION --
-- DROP FUNCTION IF EXISTS tenant.organizations_users_tr_remove_project_memberships() CASCADE;
CREATE OR REPLACE FUNCTION tenant.organizations_users_tr_remove_project_memberships ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY DEFINER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
BEGIN
    -- A user who leaves the organization leaves its projects too: a project
    -- membership left behind keeps its RBAC on the clusters and comes back into
    -- effect when the user is invited again. Every writer that revokes a
    -- membership is covered, the organization-api and funops alike. The
    -- protect_last_admin trigger refuses this while the user is the only admin
    -- of a project.
    -- Deleted projects are skipped: their memberships grant nothing, and
    -- protect_last_admin would refuse removing their only admin.
    -- The query takes a fresh snapshot, so it also sees a project membership
    -- added by a transaction this row update waited for.
    IF OLD.deleted IS NULL AND NEW.deleted IS NOT NULL THEN
        UPDATE tenant.project_members
        SET deleted = now()
        WHERE tenant.project_members.user_id = NEW.user_id
            AND tenant.project_members.deleted IS NULL
            AND tenant.project_members.project_id IN (
                SELECT tenant.projects.id
                FROM tenant.projects
                JOIN tenant.clusters ON tenant.clusters.id = tenant.projects.cluster_id
                WHERE tenant.clusters.organization_id = NEW.organization_id
                    AND tenant.projects.deleted IS NULL
            );
    END IF;
    RETURN NEW;
END;
$function$;
-- ddl-end --
ALTER FUNCTION tenant.organizations_users_tr_remove_project_memberships() OWNER TO fun_owner;
-- ddl-end --

-- object: tenant.cluster_outbox_project_member_trigger | type: FUNCTION --
-- DROP FUNCTION IF EXISTS tenant.cluster_outbox_project_member_trigger() CASCADE;
CREATE OR REPLACE FUNCTION tenant.cluster_outbox_project_member_trigger ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY DEFINER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
BEGIN
    IF TG_OP = 'INSERT' OR NEW IS DISTINCT FROM OLD THEN
        INSERT INTO tenant.cluster_outbox (project_member_id, event, source)
        VALUES (
            COALESCE(NEW.id, OLD.id),
            CASE
                WHEN TG_OP = 'INSERT' THEN 'created'
                WHEN OLD.deleted IS NULL AND NEW.deleted IS NOT NULL THEN 'deleted'
                ELSE 'updated'
            END,
            'trigger'
        );
    END IF;
    RETURN COALESCE(NEW, OLD);
END;
$function$;
-- ddl-end --
ALTER FUNCTION tenant.cluster_outbox_project_member_trigger() OWNER TO fun_owner;
-- ddl-end --

-- object: tenant.cluster_outbox_notify | type: FUNCTION --
-- DROP FUNCTION IF EXISTS tenant.cluster_outbox_notify() CASCADE;
CREATE OR REPLACE FUNCTION tenant.cluster_outbox_notify ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY INVOKER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
BEGIN
    PERFORM pg_notify('cluster_outbox', '');
    RETURN NEW;
END;
$function$;
-- ddl-end --
ALTER FUNCTION tenant.cluster_outbox_notify() OWNER TO fun_owner;
-- ddl-end --

-- object: appstore.plugin_image_analysis_enqueue | type: FUNCTION --
-- DROP FUNCTION IF EXISTS appstore.plugin_image_analysis_enqueue() CASCADE;
CREATE OR REPLACE FUNCTION appstore.plugin_image_analysis_enqueue ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY DEFINER
	PARALLEL UNSAFE
	COST 1
	SET search_path = pg_catalog
	AS 
$function$
BEGIN
    INSERT INTO appstore.plugin_image_analyses (plugin_definition_id)
    VALUES (NEW.plugin_definition_id)
    ON CONFLICT ON CONSTRAINT plugin_image_analyses_uq_plugin_definition_id DO UPDATE
    SET status = 'pending',
        status_info = NULL,
        retries = 0,
        retry_after = NULL
    WHERE appstore.plugin_image_analyses.status = 'failed';
    PERFORM pg_notify('plugin_image_analysis', '');
    RETURN NEW;
END;
$function$;
-- ddl-end --
ALTER FUNCTION appstore.plugin_image_analysis_enqueue() OWNER TO fun_owner;
-- ddl-end --
COMMENT ON FUNCTION appstore.plugin_image_analysis_enqueue() IS E'Queues the image analysis of a submitted version. SECURITY DEFINER because the registry role inserts submissions and holds no grant on the analysis table. A resubmission retries an analysis that failed, for example once the publisher made the image public.';
-- ddl-end --

-- object: authn.current_user_id | type: FUNCTION --
-- DROP FUNCTION IF EXISTS authn.current_user_id() CASCADE;
CREATE OR REPLACE FUNCTION authn.current_user_id ()
	RETURNS uuid
	LANGUAGE sql
	STABLE 
	CALLED ON NULL INPUT
	SECURITY INVOKER
	PARALLEL SAFE
	COST 1
	AS 
$function$
SELECT NULLIF(current_setting('app.current_user_id', true), '')::uuid
$function$;
-- ddl-end --
ALTER FUNCTION authn.current_user_id() OWNER TO fun_fundament_api;
-- ddl-end --

-- object: authn.current_organization_id | type: FUNCTION --
-- DROP FUNCTION IF EXISTS authn.current_organization_id() CASCADE;
CREATE OR REPLACE FUNCTION authn.current_organization_id ()
	RETURNS uuid
	LANGUAGE sql
	STABLE 
	CALLED ON NULL INPUT
	SECURITY INVOKER
	PARALLEL SAFE
	COST 1
	AS 
$function$
SELECT NULLIF(current_setting('app.current_organization_id', true), '')::uuid
$function$;
-- ddl-end --
ALTER FUNCTION authn.current_organization_id() OWNER TO fun_fundament_api;
-- ddl-end --

-- object: authn.is_project_in_organization | type: FUNCTION --
-- DROP FUNCTION IF EXISTS authn.is_project_in_organization(uuid) CASCADE;
CREATE OR REPLACE FUNCTION authn.is_project_in_organization (IN p_project_id uuid)
	RETURNS boolean
	LANGUAGE sql
	STABLE 
	CALLED ON NULL INPUT
	SECURITY DEFINER
	PARALLEL SAFE
	COST 1
	AS 
$function$
SELECT EXISTS (
    SELECT 1 FROM tenant.projects
    JOIN tenant.clusters ON tenant.clusters.id = tenant.projects.cluster_id
    WHERE tenant.projects.id = p_project_id
    AND tenant.clusters.organization_id = authn.current_organization_id()
)
$function$;
-- ddl-end --
ALTER FUNCTION authn.is_project_in_organization(uuid) OWNER TO fun_authz;
-- ddl-end --

-- object: authn.is_cluster_in_organization | type: FUNCTION --
-- DROP FUNCTION IF EXISTS authn.is_cluster_in_organization(uuid) CASCADE;
CREATE OR REPLACE FUNCTION authn.is_cluster_in_organization (IN p_cluster_id uuid)
	RETURNS boolean
	LANGUAGE sql
	STABLE 
	CALLED ON NULL INPUT
	SECURITY DEFINER
	PARALLEL SAFE
	COST 1
	AS 
$function$
SELECT EXISTS (
    SELECT 1 FROM tenant.clusters
    WHERE id = p_cluster_id
    AND organization_id = authn.current_organization_id()
)
$function$;
-- ddl-end --
ALTER FUNCTION authn.is_cluster_in_organization(uuid) OWNER TO fun_authz;
-- ddl-end --

-- object: authn.is_organization_member | type: FUNCTION --
-- DROP FUNCTION IF EXISTS authn.is_organization_member(uuid) CASCADE;
CREATE OR REPLACE FUNCTION authn.is_organization_member (IN p_organization_id uuid)
	RETURNS boolean
	LANGUAGE sql
	STABLE 
	CALLED ON NULL INPUT
	SECURITY DEFINER
	PARALLEL SAFE
	COST 1
	AS 
$function$
SELECT EXISTS (
    SELECT 1 FROM tenant.organizations_users
    WHERE organization_id = p_organization_id
    AND user_id = authn.current_user_id()
    AND deleted IS NULL
)
$function$;
-- ddl-end --
ALTER FUNCTION authn.is_organization_member(uuid) OWNER TO fun_authz;
-- ddl-end --

-- object: tenant.projects_tr_verify_deleted | type: FUNCTION --
-- DROP FUNCTION IF EXISTS tenant.projects_tr_verify_deleted() CASCADE;
CREATE OR REPLACE FUNCTION tenant.projects_tr_verify_deleted ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY INVOKER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
BEGIN
	IF NEW.deleted IS NOT NULL AND EXISTS (
		SELECT 1
		FROM tenant.namespaces
		WHERE
			project_id = NEW.id
			AND deleted IS NULL
	) THEN
		RAISE EXCEPTION 'Cannot delete project with undeleted namespaces';
	END IF;
	RETURN NEW;
END;
$function$;
-- ddl-end --
ALTER FUNCTION tenant.projects_tr_verify_deleted() OWNER TO postgres;
-- ddl-end --

-- object: tenant.project_members_tr_protect_last_admin | type: FUNCTION --
-- DROP FUNCTION IF EXISTS tenant.project_members_tr_protect_last_admin() CASCADE;
CREATE OR REPLACE FUNCTION tenant.project_members_tr_protect_last_admin ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY INVOKER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
DECLARE
    admin_count integer;
BEGIN
    -- Only check if we're soft-deleting an admin or demoting an admin (UPDATE role from admin)
    IF OLD.role = 'admin' AND OLD.deleted IS NULL THEN
        -- Check if this is a soft delete (setting deleted) or role demotion
        IF (NEW.deleted IS NOT NULL) OR (NEW.role != 'admin') THEN
            -- Lock the project so concurrent removals or demotions of its admins
            -- take turns: each counts the admins only after the previous one has
            -- committed, and the last one is refused instead of both passing.
            PERFORM 1
            FROM tenant.projects
            WHERE id = OLD.project_id
            FOR NO KEY UPDATE;

            SELECT COUNT(*) INTO admin_count
            FROM tenant.project_members
            WHERE project_id = OLD.project_id
            AND role = 'admin'
            AND id != OLD.id
            AND deleted IS NULL;

            IF admin_count = 0 THEN
                RAISE EXCEPTION 'Cannot remove or demote the last admin of a project'
                            USING HINT = 'project_contains_one_admin';
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$function$;
-- ddl-end --
ALTER FUNCTION tenant.project_members_tr_protect_last_admin() OWNER TO postgres;
-- ddl-end --

-- object: tenant.projects_tr_require_admin | type: FUNCTION --
-- DROP FUNCTION IF EXISTS tenant.projects_tr_require_admin() CASCADE;
CREATE OR REPLACE FUNCTION tenant.projects_tr_require_admin ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY INVOKER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM tenant.project_members
        WHERE project_id = NEW.id
        AND role = 'admin'
        AND deleted IS NULL
    ) THEN
        RAISE EXCEPTION 'Project must have at least one admin';
    END IF;
    RETURN NEW;
END;
$function$;
-- ddl-end --
ALTER FUNCTION tenant.projects_tr_require_admin() OWNER TO postgres;
-- ddl-end --

-- object: tenant.users | type: TABLE --
-- DROP TABLE IF EXISTS tenant.users CASCADE;
CREATE TABLE tenant.users (
	id uuid NOT NULL DEFAULT uuidv7(),
	name text NOT NULL,
	external_ref text,
	email text,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT users_pk PRIMARY KEY (id)
);
-- ddl-end --
ALTER TABLE tenant.users OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE tenant.users ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: users_uq_external_ref | type: INDEX --
-- DROP INDEX IF EXISTS tenant.users_uq_external_ref CASCADE;
CREATE UNIQUE INDEX users_uq_external_ref ON tenant.users
USING btree
(
	external_ref
)
WHERE (deleted IS NULL);
-- ddl-end --

-- object: users_uq_email | type: INDEX --
-- DROP INDEX IF EXISTS tenant.users_uq_email CASCADE;
CREATE UNIQUE INDEX users_uq_email ON tenant.users
USING btree
(
	(lower(email))
)
WHERE (deleted IS NULL);
-- ddl-end --

-- object: authn.api_keys | type: TABLE --
-- DROP TABLE IF EXISTS authn.api_keys CASCADE;
CREATE TABLE authn.api_keys (
	id uuid NOT NULL DEFAULT uuidv7(),
	organization_id uuid NOT NULL,
	user_id uuid NOT NULL,
	name text NOT NULL,
	token_hash bytea NOT NULL,
	token_prefix text NOT NULL,
	expires timestamptz,
	revoked timestamptz,
	last_used timestamptz,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT api_keys_pk PRIMARY KEY (id),
	CONSTRAINT api_keys_uq_token_hash UNIQUE (token_hash),
	CONSTRAINT api_keys_uq_name UNIQUE NULLS NOT DISTINCT (organization_id,name,deleted)
);
-- ddl-end --
ALTER TABLE authn.api_keys OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE authn.api_keys ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: api_keys_organization_policy | type: POLICY --
-- DROP POLICY IF EXISTS api_keys_organization_policy ON authn.api_keys CASCADE;
CREATE POLICY api_keys_organization_policy ON authn.api_keys
	AS PERMISSIVE
	FOR ALL
	TO fun_fundament_api
	USING (organization_id = current_setting('app.current_organization_id')::uuid);
-- ddl-end --

-- object: authn.api_key_get_by_hash | type: FUNCTION --
-- DROP FUNCTION IF EXISTS authn.api_key_get_by_hash(bytea) CASCADE;
CREATE OR REPLACE FUNCTION authn.api_key_get_by_hash (IN p_token_hash bytea)
	RETURNS SETOF authn.api_keys
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY DEFINER
	PARALLEL UNSAFE
	COST 10
	ROWS 1
	AS 
$function$
BEGIN
	RETURN QUERY SELECT * FROM authn.api_keys WHERE token_hash = p_token_hash;
END;
$function$;
-- ddl-end --
ALTER FUNCTION authn.api_key_get_by_hash(bytea) OWNER TO fun_owner;
-- ddl-end --

-- object: authn.api_key_update_last_used | type: FUNCTION --
-- DROP FUNCTION IF EXISTS authn.api_key_update_last_used(uuid) CASCADE;
CREATE OR REPLACE FUNCTION authn.api_key_update_last_used (IN p_id uuid)
	RETURNS void
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY DEFINER
	PARALLEL UNSAFE
	COST 10
	AS 
$function$
BEGIN
	-- Every token exchange calls this; last_used only tells a user roughly when
	-- a key was used, so it is written at most once a minute.
	UPDATE authn.api_keys SET last_used = NOW()
	WHERE id = p_id
	  AND (last_used IS NULL OR last_used < NOW() - interval '1 minute');
END;
$function$;
-- ddl-end --
ALTER FUNCTION authn.api_key_update_last_used(uuid) OWNER TO fun_owner;
-- ddl-end --

-- object: catalog.kubernetes_versions | type: TABLE --
-- DROP TABLE IF EXISTS catalog.kubernetes_versions CASCADE;
CREATE TABLE catalog.kubernetes_versions (
	id uuid NOT NULL DEFAULT uuidv7(),
	version text NOT NULL,
	CONSTRAINT kubernetes_versions_pk PRIMARY KEY (id),
	CONSTRAINT kubernetes_versions_uq_version UNIQUE (version)
);
-- ddl-end --
ALTER TABLE catalog.kubernetes_versions OWNER TO fun_owner;
-- ddl-end --

-- object: catalog.machine_types | type: TABLE --
-- DROP TABLE IF EXISTS catalog.machine_types CASCADE;
CREATE TABLE catalog.machine_types (
	id uuid NOT NULL DEFAULT uuidv7(),
	name text NOT NULL,
	lcpu integer NOT NULL,
	memory bigint NOT NULL,
	CONSTRAINT machine_types_pk PRIMARY KEY (id),
	CONSTRAINT machine_types_uq_name UNIQUE (name)
);
-- ddl-end --
ALTER TABLE catalog.machine_types OWNER TO fun_owner;
-- ddl-end --

-- object: catalog.regions | type: TABLE --
-- DROP TABLE IF EXISTS catalog.regions CASCADE;
CREATE TABLE catalog.regions (
	id uuid NOT NULL DEFAULT uuidv7(),
	name text NOT NULL,
	cloud_profile text NOT NULL,
	cloud_profile_region text NOT NULL,
	CONSTRAINT regions_pk PRIMARY KEY (id),
	CONSTRAINT regions_uq_name UNIQUE (name)
);
-- ddl-end --
ALTER TABLE catalog.regions OWNER TO fun_owner;
-- ddl-end --

-- object: catalog.region_kubernetes_versions | type: TABLE --
-- DROP TABLE IF EXISTS catalog.region_kubernetes_versions CASCADE;
CREATE TABLE catalog.region_kubernetes_versions (
	region_id uuid NOT NULL,
	kubernetes_version_id uuid NOT NULL,
	CONSTRAINT region_kubernetes_versions_pk PRIMARY KEY (region_id,kubernetes_version_id)
);
-- ddl-end --
ALTER TABLE catalog.region_kubernetes_versions OWNER TO fun_owner;
-- ddl-end --

-- object: catalog.region_machine_types | type: TABLE --
-- DROP TABLE IF EXISTS catalog.region_machine_types CASCADE;
CREATE TABLE catalog.region_machine_types (
	id uuid NOT NULL DEFAULT uuidv7(),
	region_id uuid NOT NULL,
	machine_type_id uuid NOT NULL,
	CONSTRAINT region_machine_types_pk PRIMARY KEY (id),
	CONSTRAINT region_machine_types_uq UNIQUE (region_id,machine_type_id)
);
-- ddl-end --
ALTER TABLE catalog.region_machine_types OWNER TO fun_owner;
-- ddl-end --

-- object: tenant.organization_machine_quotas | type: TABLE --
-- DROP TABLE IF EXISTS tenant.organization_machine_quotas CASCADE;
CREATE TABLE tenant.organization_machine_quotas (
	organization_id uuid NOT NULL,
	region_machine_type_id uuid NOT NULL,
	max_nodes integer NOT NULL,
	created timestamptz NOT NULL DEFAULT now(),
	updated timestamptz NOT NULL DEFAULT now(),
	CONSTRAINT organization_machine_quotas_pk PRIMARY KEY (organization_id,region_machine_type_id),
	CONSTRAINT organization_machine_quotas_ck_max_nodes CHECK (max_nodes >= 0)
);
-- ddl-end --
ALTER TABLE tenant.organization_machine_quotas OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE tenant.organization_machine_quotas ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: organization_machine_quotas_organization_select | type: POLICY --
-- DROP POLICY IF EXISTS organization_machine_quotas_organization_select ON tenant.organization_machine_quotas CASCADE;
CREATE POLICY organization_machine_quotas_organization_select ON tenant.organization_machine_quotas
	AS PERMISSIVE
	FOR SELECT
	TO fun_fundament_api
	USING (organization_id = authn.current_organization_id());
-- ddl-end --

-- object: tenant.clusters | type: TABLE --
-- DROP TABLE IF EXISTS tenant.clusters CASCADE;
CREATE TABLE tenant.clusters (
	id uuid NOT NULL DEFAULT uuidv7(),
	organization_id uuid NOT NULL,
	name text NOT NULL,
	region text NOT NULL,
	kubernetes_version text NOT NULL,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	synced timestamptz,
	shoot_status text,
	shoot_status_message text,
	shoot_status_updated timestamptz,
	shoot_health text,
	shoot_updating boolean NOT NULL DEFAULT false,
	shoot_api_available timestamptz,
	region_id uuid,
	kubernetes_version_id uuid,
	default_memory_request_mi integer,
	default_memory_limit_mi integer,
	default_cpu_request_m integer,
	default_cpu_limit_m integer,
	CONSTRAINT clusters_pk PRIMARY KEY (id),
	CONSTRAINT clusters_uq_name UNIQUE NULLS NOT DISTINCT (organization_id,name,deleted),
	CONSTRAINT clusters_ck_shoot_health CHECK (shoot_health IN ('healthy','unhealthy')),
	CONSTRAINT clusters_ck_default_memory_request_mi CHECK (default_memory_request_mi IS NULL OR default_memory_request_mi > 0),
	CONSTRAINT clusters_ck_default_memory_limit_mi CHECK (default_memory_limit_mi IS NULL OR default_memory_limit_mi > 0),
	CONSTRAINT clusters_ck_default_cpu_request_m CHECK (default_cpu_request_m IS NULL OR default_cpu_request_m > 0),
	CONSTRAINT clusters_ck_default_cpu_limit_m CHECK (default_cpu_limit_m IS NULL OR default_cpu_limit_m > 0),
	CONSTRAINT clusters_ck_default_memory_limit_gte_request CHECK (default_memory_limit_mi IS NULL OR default_memory_request_mi IS NULL OR default_memory_limit_mi >= default_memory_request_mi),
	CONSTRAINT clusters_ck_default_cpu_limit_gte_request CHECK (default_cpu_limit_m IS NULL OR default_cpu_request_m IS NULL OR default_cpu_limit_m >= default_cpu_request_m)
);
-- ddl-end --
ALTER TABLE tenant.clusters OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE tenant.clusters ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: verify_deleted | type: TRIGGER --
-- verify_deleted ON tenant.clusters CASCADE;
CREATE CONSTRAINT TRIGGER verify_deleted
	AFTER INSERT OR UPDATE
	ON tenant.clusters
	NOT DEFERRABLE 
	FOR EACH ROW
	EXECUTE PROCEDURE tenant.clusters_tr_verify_deleted();
-- ddl-end --

-- object: organization_isolation | type: POLICY --
-- DROP POLICY IF EXISTS organization_isolation ON tenant.clusters CASCADE;
CREATE POLICY organization_isolation ON tenant.clusters
	AS PERMISSIVE
	FOR ALL
	TO fun_fundament_api
	USING (organization_id = authn.current_organization_id());
-- ddl-end --

-- object: cluster_worker_all_access | type: POLICY --
-- DROP POLICY IF EXISTS cluster_worker_all_access ON tenant.clusters CASCADE;
CREATE POLICY cluster_worker_all_access ON tenant.clusters
	AS PERMISSIVE
	FOR ALL
	TO fun_cluster_worker
	USING (true);
-- ddl-end --

-- object: clusters_authn_api_policy | type: POLICY --
-- DROP POLICY IF EXISTS clusters_authn_api_policy ON tenant.clusters CASCADE;
CREATE POLICY clusters_authn_api_policy ON tenant.clusters
	AS PERMISSIVE
	FOR SELECT
	TO fun_authn_api
	USING (true);
-- ddl-end --

-- object: clusters_idx_needs_sync | type: INDEX --
-- DROP INDEX IF EXISTS tenant.clusters_idx_needs_sync CASCADE;
CREATE INDEX clusters_idx_needs_sync ON tenant.clusters
USING btree
(
	created
)
WHERE (synced IS NULL);
-- ddl-end --

-- object: tenant.node_pools | type: TABLE --
-- DROP TABLE IF EXISTS tenant.node_pools CASCADE;
CREATE TABLE tenant.node_pools (
	id uuid NOT NULL DEFAULT uuidv7(),
	cluster_id uuid NOT NULL,
	name text NOT NULL,
	machine_type text NOT NULL,
	autoscale_min integer NOT NULL,
	autoscale_max integer NOT NULL,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	region_machine_type_id uuid,
	status text,
	status_message text,
	status_updated timestamptz,
	CONSTRAINT node_pools_pk PRIMARY KEY (id),
	CONSTRAINT node_pools_uq_name UNIQUE NULLS NOT DISTINCT (cluster_id,name,deleted),
	CONSTRAINT node_pools_ck_status CHECK (status IN ('progressing','waiting','error','ready'))
);
-- ddl-end --
ALTER TABLE tenant.node_pools OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE tenant.node_pools ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: node_pools_organization_policy | type: POLICY --
-- DROP POLICY IF EXISTS node_pools_organization_policy ON tenant.node_pools CASCADE;
CREATE POLICY node_pools_organization_policy ON tenant.node_pools
	AS PERMISSIVE
	FOR ALL
	TO fun_fundament_api
	USING (authn.is_cluster_in_organization(cluster_id));
-- ddl-end --

-- object: node_pools_cluster_worker_read | type: POLICY --
-- DROP POLICY IF EXISTS node_pools_cluster_worker_read ON tenant.node_pools CASCADE;
CREATE POLICY node_pools_cluster_worker_read ON tenant.node_pools
	AS PERMISSIVE
	FOR SELECT
	TO fun_cluster_worker
	USING (true);
-- ddl-end --

-- object: node_pools_cluster_worker_update | type: POLICY --
-- DROP POLICY IF EXISTS node_pools_cluster_worker_update ON tenant.node_pools CASCADE;
CREATE POLICY node_pools_cluster_worker_update ON tenant.node_pools
	AS PERMISSIVE
	FOR UPDATE
	TO fun_cluster_worker
	USING (true);
-- ddl-end --

-- object: appstore.plugins | type: TABLE --
-- DROP TABLE IF EXISTS appstore.plugins CASCADE;
CREATE TABLE appstore.plugins (
	id uuid NOT NULL DEFAULT uuidv7(),
	organization_id uuid NOT NULL,
	name text NOT NULL,
	display_name text NOT NULL DEFAULT '',
	description_short text NOT NULL DEFAULT '',
	description text NOT NULL,
	author_name text,
	author_url text,
	repository_url text,
	image text NOT NULL DEFAULT '',
	logo text NOT NULL DEFAULT '',
	logo_dark text NOT NULL DEFAULT '',
	listing_draft jsonb,
	license text NOT NULL DEFAULT '',
	visibility text NOT NULL DEFAULT 'public',
	updated timestamptz NOT NULL DEFAULT now(),
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT plugins_uq_name UNIQUE NULLS NOT DISTINCT (organization_id,name,deleted),
	CONSTRAINT plugins_ck_visibility CHECK (visibility IN ('public', 'restricted')),
	CONSTRAINT plugins_pk PRIMARY KEY (id),
	CONSTRAINT plugins_ck_name CHECK (name ~ '^[a-z][a-z0-9-]*[a-z0-9]$' AND name !~ '--')
);
-- ddl-end --
COMMENT ON COLUMN appstore.plugins.organization_id IS E'Owning organization. Gates who may publish/edit this plugin (RLS). Catalog visibility is NOT org-scoped — reads stay global.';
-- ddl-end --
COMMENT ON COLUMN appstore.plugins.name IS E'Stable identifier, matching the plugin''s definition.yaml metadata.name (e.g. "cert-manager"). Used as the PluginInstallation resource name in the cluster — not for display.';
-- ddl-end --
COMMENT ON COLUMN appstore.plugins.display_name IS E'Human-readable name shown in the Console, matching the plugin''s definition.yaml metadata.displayName (e.g. "Cert Manager").';
-- ddl-end --
COMMENT ON COLUMN appstore.plugins.logo IS E'Logo as a data: URI, uploaded through UpdatePlugin. Empty means none.';
-- ddl-end --
COMMENT ON COLUMN appstore.plugins.logo_dark IS E'Dark-mode logo as a data: URI, uploaded through UpdatePlugin. Empty means none.';
-- ddl-end --
COMMENT ON COLUMN appstore.plugins.listing_draft IS E'Listing edits from UpdatePlugin awaiting review, as a pluginlisting.Draft. Copied onto a submission when a version is submitted and applied when that version is approved; NULL when the listing has no pending edits.';
-- ddl-end --
COMMENT ON COLUMN appstore.plugins.visibility IS E'RESTRICTED listings are hidden from the public catalog entirely. Written by the registry API''s UpdatePlugin.';
-- ddl-end --
COMMENT ON COLUMN appstore.plugins.updated IS E'Set by the application on every UpdatePlugin; there is no trigger.';
-- ddl-end --
ALTER TABLE appstore.plugins OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE appstore.plugins ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: plugins_insert_owner | type: POLICY --
-- DROP POLICY IF EXISTS plugins_insert_owner ON appstore.plugins CASCADE;
CREATE POLICY plugins_insert_owner ON appstore.plugins
	AS PERMISSIVE
	FOR INSERT
	TO fun_fundament_api
	WITH CHECK (organization_id = authn.current_organization_id());
-- ddl-end --

-- object: plugins_update_owner | type: POLICY --
-- DROP POLICY IF EXISTS plugins_update_owner ON appstore.plugins CASCADE;
CREATE POLICY plugins_update_owner ON appstore.plugins
	AS PERMISSIVE
	FOR UPDATE
	TO fun_fundament_api
	USING (organization_id = authn.current_organization_id())
	WITH CHECK (organization_id = authn.current_organization_id());
-- ddl-end --

-- object: plugins_all_registry | type: POLICY --
-- DROP POLICY IF EXISTS plugins_all_registry ON appstore.plugins CASCADE;
CREATE POLICY plugins_all_registry ON appstore.plugins
	AS PERMISSIVE
	FOR ALL
	TO fun_marketplace_registry_api
	USING (organization_id = authn.current_organization_id())
	WITH CHECK (organization_id = authn.current_organization_id());
-- ddl-end --

-- object: appstore.plugin_definitions | type: TABLE --
-- DROP TABLE IF EXISTS appstore.plugin_definitions CASCADE;
CREATE TABLE appstore.plugin_definitions (
	id uuid NOT NULL DEFAULT uuidv7(),
	plugin_id uuid NOT NULL,
	plugin_version text NOT NULL,
	manifest bytea NOT NULL,
	hash text NOT NULL,
	image text NOT NULL DEFAULT '',
	menu_icons jsonb NOT NULL DEFAULT '{}',
	status text NOT NULL DEFAULT 'draft',
	published timestamptz,
	release_notes text NOT NULL DEFAULT '',
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT plugin_definitions_uq_plugin_version UNIQUE NULLS NOT DISTINCT (plugin_id,plugin_version,deleted),
	CONSTRAINT plugin_definitions_pk PRIMARY KEY (id),
	CONSTRAINT plugin_definitions_ck_status CHECK (status IN ('draft', 'pending', 'changes_requested', 'approved', 'rejected', 'withdrawn'))
);
-- ddl-end --
COMMENT ON COLUMN appstore.plugin_definitions.image IS E'Denormalized from the manifest at write time so lists never parse YAML; the pinned manifest stays the source of truth.';
-- ddl-end --
COMMENT ON COLUMN appstore.plugin_definitions.menu_icons IS E'Map of sha256: digest to data: URI for menu icons, written at publish.';
-- ddl-end --
COMMENT ON COLUMN appstore.plugin_definitions.published IS E'Null until the version is live. The public catalog''s entire visibility predicate.';
-- ddl-end --
ALTER TABLE appstore.plugin_definitions OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE appstore.plugin_definitions ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: plugin_definitions_select_all | type: POLICY --
-- DROP POLICY IF EXISTS plugin_definitions_select_all ON appstore.plugin_definitions CASCADE;
CREATE POLICY plugin_definitions_select_all ON appstore.plugin_definitions
	AS PERMISSIVE
	FOR SELECT
	TO fun_fundament_api
	USING (true);
-- ddl-end --

-- object: plugin_definitions_insert_owner | type: POLICY --
-- DROP POLICY IF EXISTS plugin_definitions_insert_owner ON appstore.plugin_definitions CASCADE;
CREATE POLICY plugin_definitions_insert_owner ON appstore.plugin_definitions
	AS PERMISSIVE
	FOR INSERT
	TO fun_fundament_api
	WITH CHECK (EXISTS (SELECT 1 FROM appstore.plugins WHERE appstore.plugins.id = appstore.plugin_definitions.plugin_id AND appstore.plugins.organization_id = authn.current_organization_id()));
-- ddl-end --

-- object: plugin_definitions_update_owner | type: POLICY --
-- DROP POLICY IF EXISTS plugin_definitions_update_owner ON appstore.plugin_definitions CASCADE;
CREATE POLICY plugin_definitions_update_owner ON appstore.plugin_definitions
	AS PERMISSIVE
	FOR UPDATE
	TO fun_fundament_api
	USING (EXISTS (SELECT 1 FROM appstore.plugins WHERE appstore.plugins.id = appstore.plugin_definitions.plugin_id AND appstore.plugins.organization_id = authn.current_organization_id()));
-- ddl-end --

-- object: plugin_definitions_select_catalog | type: POLICY --
-- DROP POLICY IF EXISTS plugin_definitions_select_catalog ON appstore.plugin_definitions CASCADE;
CREATE POLICY plugin_definitions_select_catalog ON appstore.plugin_definitions
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_catalog_api
	USING (deleted IS NULL AND published IS NOT NULL);
-- ddl-end --

-- object: plugins_select_catalog | type: POLICY --
-- DROP POLICY IF EXISTS plugins_select_catalog ON appstore.plugins CASCADE;
CREATE POLICY plugins_select_catalog ON appstore.plugins
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_catalog_api
	USING (deleted IS NULL AND visibility = 'public');
-- ddl-end --

-- object: appstore.plugin_labels | type: TABLE --
-- DROP TABLE IF EXISTS appstore.plugin_labels CASCADE;
CREATE TABLE appstore.plugin_labels (
	id uuid NOT NULL DEFAULT uuidv7(),
	plugin_id uuid NOT NULL,
	name text NOT NULL,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT plugin_labels_pk PRIMARY KEY (id),
	CONSTRAINT plugin_labels_uq_name UNIQUE NULLS NOT DISTINCT (plugin_id,name,deleted),
	CONSTRAINT plugin_labels_ck_name CHECK (name IN ('core', 'rijksoverheid', 'support_9_to_17'))
);
-- ddl-end --
COMMENT ON COLUMN appstore.plugin_labels.deleted IS E'Revoking a trust label is a soft delete, so the grant and its withdrawal both stay auditable.';
-- ddl-end --
ALTER TABLE appstore.plugin_labels OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE appstore.plugin_labels ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: plugin_labels_select_catalog | type: POLICY --
-- DROP POLICY IF EXISTS plugin_labels_select_catalog ON appstore.plugin_labels CASCADE;
CREATE POLICY plugin_labels_select_catalog ON appstore.plugin_labels
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_catalog_api, fun_marketplace_install_api
	USING (deleted IS NULL AND EXISTS (SELECT 1 FROM appstore.plugins WHERE appstore.plugins.id = appstore.plugin_labels.plugin_id));
-- ddl-end --

-- object: appstore.plugin_features | type: TABLE --
-- DROP TABLE IF EXISTS appstore.plugin_features CASCADE;
CREATE TABLE appstore.plugin_features (
	id uuid NOT NULL DEFAULT uuidv7(),
	plugin_id uuid NOT NULL,
	title text NOT NULL,
	body text NOT NULL,
	"position" integer NOT NULL DEFAULT 0,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT plugin_features_pk PRIMARY KEY (id)
);
-- ddl-end --
ALTER TABLE appstore.plugin_features OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE appstore.plugin_features ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: plugin_features_select_catalog | type: POLICY --
-- DROP POLICY IF EXISTS plugin_features_select_catalog ON appstore.plugin_features CASCADE;
CREATE POLICY plugin_features_select_catalog ON appstore.plugin_features
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_catalog_api, fun_marketplace_install_api
	USING (deleted IS NULL AND EXISTS (SELECT 1 FROM appstore.plugins WHERE appstore.plugins.id = appstore.plugin_features.plugin_id));
-- ddl-end --

-- object: plugin_definitions_idx_published | type: INDEX --
-- DROP INDEX IF EXISTS appstore.plugin_definitions_idx_published CASCADE;
CREATE INDEX plugin_definitions_idx_published ON appstore.plugin_definitions
USING btree
(
	plugin_id,
	published
)
WHERE (published IS NOT NULL AND deleted IS NULL);
-- ddl-end --

-- object: appstore.submissions | type: TABLE --
-- DROP TABLE IF EXISTS appstore.submissions CASCADE;
CREATE TABLE appstore.submissions (
	id uuid NOT NULL DEFAULT uuidv7(),
	plugin_definition_id uuid NOT NULL,
	submitter_user_id uuid NOT NULL,
	reviewer_user_id uuid,
	rejection_reason text,
	feedback text NOT NULL DEFAULT '',
	submitted timestamptz NOT NULL DEFAULT now(),
	reviewed timestamptz,
	closed timestamptz,
	listing_draft jsonb,
	deleted timestamptz,
	CONSTRAINT submissions_pk PRIMARY KEY (id),
	CONSTRAINT submissions_ck_rejection_reason CHECK (rejection_reason IS NULL OR rejection_reason IN ('incomplete_metadata', 'duplicate', 'security_concerns', 'naming_guidelines', 'out_of_scope', 'other')),
	CONSTRAINT submissions_ck_reviewed CHECK ((reviewed IS NULL) = (reviewer_user_id IS NULL)),
	CONSTRAINT submissions_ck_closed CHECK (reviewed IS NULL OR closed IS NOT NULL)
);
-- ddl-end --
COMMENT ON TABLE appstore.submissions IS E'One review round for one plugin version. The version''s own status column stays authoritative; this table records who submitted, who decided, when and why.';
-- ddl-end --
COMMENT ON COLUMN appstore.submissions.reviewer_user_id IS E'The deciding Fundament staff member, a dcim.users id. No foreign key: the reviewer store was undecided when the first rows were written.';
-- ddl-end --
COMMENT ON COLUMN appstore.submissions.submitted IS E'A submission is created by being submitted, so this is also its creation timestamp and there is no separate created column.';
-- ddl-end --
COMMENT ON COLUMN appstore.submissions.closed IS E'Set by any terminal outcome. A withdrawal closes a round without a reviewer, which is why this is separate from reviewed.';
-- ddl-end --
COMMENT ON COLUMN appstore.submissions.listing_draft IS E'The listing''s pending edits as they stood when this round was submitted: what the reviewer sees and what approval applies. Later edits wait for the next round.';
-- ddl-end --
ALTER TABLE appstore.submissions OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE appstore.submissions ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: submissions_uq_open | type: INDEX --
-- DROP INDEX IF EXISTS appstore.submissions_uq_open CASCADE;
CREATE UNIQUE INDEX submissions_uq_open ON appstore.submissions
USING btree
(
	plugin_definition_id
)
WHERE (closed IS NULL AND deleted IS NULL);
-- ddl-end --

-- object: submissions_idx_plugin_definition_id | type: INDEX --
-- DROP INDEX IF EXISTS appstore.submissions_idx_plugin_definition_id CASCADE;
CREATE INDEX submissions_idx_plugin_definition_id ON appstore.submissions
USING btree
(
	plugin_definition_id
);
-- ddl-end --

-- object: appstore.plugin_image_analyses | type: TABLE --
-- DROP TABLE IF EXISTS appstore.plugin_image_analyses CASCADE;
CREATE TABLE appstore.plugin_image_analyses (
	id uuid NOT NULL DEFAULT uuidv7(),
	plugin_definition_id uuid NOT NULL,
	status text NOT NULL DEFAULT 'pending',
	status_info text,
	retries integer NOT NULL DEFAULT 0,
	retry_after timestamptz,
	image_digest text NOT NULL DEFAULT '',
	platform text NOT NULL DEFAULT '',
	platforms jsonb NOT NULL DEFAULT '[]',
	packages jsonb NOT NULL DEFAULT '[]',
	files jsonb NOT NULL DEFAULT '[]',
	files_truncated boolean NOT NULL DEFAULT false,
	sbom bytea,
	created timestamptz NOT NULL DEFAULT now(),
	analyzed timestamptz,
	deleted timestamptz,
	CONSTRAINT plugin_image_analyses_pk PRIMARY KEY (id),
	CONSTRAINT plugin_image_analyses_uq_plugin_definition_id UNIQUE NULLS NOT DISTINCT (plugin_definition_id,deleted),
	CONSTRAINT plugin_image_analyses_ck_status CHECK (status IN ('pending', 'running', 'retrying', 'completed', 'failed')),
	CONSTRAINT plugin_image_analyses_ck_analyzed CHECK ((status = 'completed') = (analyzed IS NOT NULL))
);
-- ddl-end --
COMMENT ON TABLE appstore.plugin_image_analyses IS E'What a plugin version''s container image contains: its packages (from a Trivy SBOM) and its files, shown to the reviewer as a diff against the version before it (FUN-24). Doubles as the queue of marketplace-analysis-worker, one row per version.';
-- ddl-end --
COMMENT ON COLUMN appstore.plugin_image_analyses.status_info IS E'Why the last attempt failed, worded for the reviewer.';
-- ddl-end --
COMMENT ON COLUMN appstore.plugin_image_analyses.retry_after IS E'For a retrying row, when it may be claimed again. For a running row, when its lease expires: a worker that died mid-analysis leaves the row claimable again after that.';
-- ddl-end --
COMMENT ON COLUMN appstore.plugin_image_analyses.image_digest IS E'Digest of the platform manifest that was analyzed. Differs from the reference''s digest when that points at an index.';
-- ddl-end --
COMMENT ON COLUMN appstore.plugin_image_analyses.platforms IS E'Every platform the image index offers, so the reviewer sees which one was analyzed. Empty for a single-platform image.';
-- ddl-end --
COMMENT ON COLUMN appstore.plugin_image_analyses.packages IS E'Packages from the SBOM, normalized to {purl, name, version, type, licenses}.';
-- ddl-end --
COMMENT ON COLUMN appstore.plugin_image_analyses.files IS E'The flattened filesystem as {path, size, mode, sha256}, sorted by path and capped (see files_truncated).';
-- ddl-end --
COMMENT ON COLUMN appstore.plugin_image_analyses.sbom IS E'The CycloneDX JSON Trivy produced, verbatim, for download.';
-- ddl-end --
ALTER TABLE appstore.plugin_image_analyses OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE appstore.plugin_image_analyses ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: plugin_image_analyses_idx_claimable | type: INDEX --
-- DROP INDEX IF EXISTS appstore.plugin_image_analyses_idx_claimable CASCADE;
CREATE INDEX plugin_image_analyses_idx_claimable ON appstore.plugin_image_analyses
USING btree
(
	created
)
WHERE (status IN ('pending', 'running', 'retrying') AND deleted IS NULL);
-- ddl-end --

-- object: appstore.plugin_allowed_organizations | type: TABLE --
-- DROP TABLE IF EXISTS appstore.plugin_allowed_organizations CASCADE;
CREATE TABLE appstore.plugin_allowed_organizations (
	plugin_id uuid NOT NULL,
	organization_id uuid NOT NULL,
	created timestamptz NOT NULL DEFAULT now(),
	CONSTRAINT plugin_allowed_organizations_pk PRIMARY KEY (plugin_id,organization_id)
);
-- ddl-end --
COMMENT ON TABLE appstore.plugin_allowed_organizations IS E'Organizations permitted to install a RESTRICTED listing. A pure association table, replaced wholesale by UpdatePlugin, so it carries no deleted column.';
-- ddl-end --
ALTER TABLE appstore.plugin_allowed_organizations OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE appstore.plugin_allowed_organizations ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: plugin_allowed_organizations_idx_organization_id | type: INDEX --
-- DROP INDEX IF EXISTS appstore.plugin_allowed_organizations_idx_organization_id CASCADE;
CREATE INDEX plugin_allowed_organizations_idx_organization_id ON appstore.plugin_allowed_organizations
USING btree
(
	organization_id
);
-- ddl-end --

-- object: appstore.presets | type: TABLE --
-- DROP TABLE IF EXISTS appstore.presets CASCADE;
CREATE TABLE appstore.presets (
	id uuid NOT NULL DEFAULT uuidv7(),
	name text NOT NULL,
	description text,
	CONSTRAINT presets_pk PRIMARY KEY (id),
	CONSTRAINT presets_uq_name UNIQUE (name)
);
-- ddl-end --
ALTER TABLE appstore.presets OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE appstore.presets ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: appstore.preset_plugins | type: TABLE --
-- DROP TABLE IF EXISTS appstore.preset_plugins CASCADE;
CREATE TABLE appstore.preset_plugins (
	preset_id uuid NOT NULL,
	plugin_id uuid NOT NULL,
	CONSTRAINT preset_plugins_pk PRIMARY KEY (preset_id,plugin_id)
);
-- ddl-end --
ALTER TABLE appstore.preset_plugins OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE appstore.preset_plugins ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: appstore.tags | type: TABLE --
-- DROP TABLE IF EXISTS appstore.tags CASCADE;
CREATE TABLE appstore.tags (
	id uuid NOT NULL DEFAULT uuidv7(),
	name text NOT NULL,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT tags_uq_name UNIQUE NULLS NOT DISTINCT (name,deleted),
	CONSTRAINT tags_pk PRIMARY KEY (id)
);
-- ddl-end --
ALTER TABLE appstore.tags OWNER TO fun_owner;
-- ddl-end --

-- object: appstore.plugins_tags | type: TABLE --
-- DROP TABLE IF EXISTS appstore.plugins_tags CASCADE;
CREATE TABLE appstore.plugins_tags (
	plugin_id uuid NOT NULL,
	tag_id uuid NOT NULL,
	CONSTRAINT plugins_tags_pk PRIMARY KEY (plugin_id,tag_id)
);
-- ddl-end --
ALTER TABLE appstore.plugins_tags OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE appstore.plugins_tags ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: plugins_tags_all_api | type: POLICY --
-- DROP POLICY IF EXISTS plugins_tags_all_api ON appstore.plugins_tags CASCADE;
CREATE POLICY plugins_tags_all_api ON appstore.plugins_tags
	AS PERMISSIVE
	FOR ALL
	TO fun_fundament_api
	USING (true);
-- ddl-end --

-- object: plugins_tags_select_catalog | type: POLICY --
-- DROP POLICY IF EXISTS plugins_tags_select_catalog ON appstore.plugins_tags CASCADE;
CREATE POLICY plugins_tags_select_catalog ON appstore.plugins_tags
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_catalog_api, fun_marketplace_install_api
	USING (EXISTS (SELECT 1 FROM appstore.plugins WHERE appstore.plugins.id = appstore.plugins_tags.plugin_id));
-- ddl-end --

-- object: appstore.categories | type: TABLE --
-- DROP TABLE IF EXISTS appstore.categories CASCADE;
CREATE TABLE appstore.categories (
	id uuid NOT NULL DEFAULT uuidv7(),
	name text NOT NULL,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT categories_uq_name UNIQUE NULLS NOT DISTINCT (name,deleted),
	CONSTRAINT categories_pk PRIMARY KEY (id)
);
-- ddl-end --
ALTER TABLE appstore.categories OWNER TO fun_owner;
-- ddl-end --

-- object: appstore.categories_plugins | type: TABLE --
-- DROP TABLE IF EXISTS appstore.categories_plugins CASCADE;
CREATE TABLE appstore.categories_plugins (
	plugin_id uuid NOT NULL,
	category_id uuid NOT NULL,
	CONSTRAINT categories_plugins_pk PRIMARY KEY (plugin_id,category_id)
);
-- ddl-end --
ALTER TABLE appstore.categories_plugins OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE appstore.categories_plugins ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: presets_all_api | type: POLICY --
-- DROP POLICY IF EXISTS presets_all_api ON appstore.presets CASCADE;
CREATE POLICY presets_all_api ON appstore.presets
	AS PERMISSIVE
	FOR ALL
	TO fun_fundament_api
	USING (true);
-- ddl-end --

-- object: presets_select_catalog | type: POLICY --
-- DROP POLICY IF EXISTS presets_select_catalog ON appstore.presets CASCADE;
CREATE POLICY presets_select_catalog ON appstore.presets
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_catalog_api
	USING (true);
-- ddl-end --

-- object: preset_plugins_all_api | type: POLICY --
-- DROP POLICY IF EXISTS preset_plugins_all_api ON appstore.preset_plugins CASCADE;
CREATE POLICY preset_plugins_all_api ON appstore.preset_plugins
	AS PERMISSIVE
	FOR ALL
	TO fun_fundament_api
	USING (true);
-- ddl-end --

-- object: preset_plugins_select_catalog | type: POLICY --
-- DROP POLICY IF EXISTS preset_plugins_select_catalog ON appstore.preset_plugins CASCADE;
CREATE POLICY preset_plugins_select_catalog ON appstore.preset_plugins
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_catalog_api
	USING (EXISTS (SELECT 1 FROM appstore.plugins WHERE appstore.plugins.id = appstore.preset_plugins.plugin_id));
-- ddl-end --

-- object: categories_plugins_all_api | type: POLICY --
-- DROP POLICY IF EXISTS categories_plugins_all_api ON appstore.categories_plugins CASCADE;
CREATE POLICY categories_plugins_all_api ON appstore.categories_plugins
	AS PERMISSIVE
	FOR ALL
	TO fun_fundament_api
	USING (true);
-- ddl-end --

-- object: categories_plugins_select_catalog | type: POLICY --
-- DROP POLICY IF EXISTS categories_plugins_select_catalog ON appstore.categories_plugins CASCADE;
CREATE POLICY categories_plugins_select_catalog ON appstore.categories_plugins
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_catalog_api, fun_marketplace_install_api
	USING (EXISTS (SELECT 1 FROM appstore.plugins WHERE appstore.plugins.id = appstore.categories_plugins.plugin_id));
-- ddl-end --

-- object: appstore.plugin_documentation_links | type: TABLE --
-- DROP TABLE IF EXISTS appstore.plugin_documentation_links CASCADE;
CREATE TABLE appstore.plugin_documentation_links (
	id uuid NOT NULL DEFAULT uuidv7(),
	plugin_id uuid NOT NULL,
	title text NOT NULL,
	url_name text NOT NULL,
	url text NOT NULL,
	"position" integer NOT NULL DEFAULT 0,
	deleted timestamptz,
	CONSTRAINT plugin_documentation_links_pk PRIMARY KEY (id)
);
-- ddl-end --
COMMENT ON COLUMN appstore.plugin_documentation_links."position" IS E'Render order within a listing, matching appstore.plugin_features.position.';
-- ddl-end --
COMMENT ON COLUMN appstore.plugin_documentation_links.deleted IS E'UpdatePlugin replaces links wholesale; a dropped link is soft-deleted rather than removed, per the project-wide rule.';
-- ddl-end --
ALTER TABLE appstore.plugin_documentation_links OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE appstore.plugin_documentation_links ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: plugin_documentation_links_all_api | type: POLICY --
-- DROP POLICY IF EXISTS plugin_documentation_links_all_api ON appstore.plugin_documentation_links CASCADE;
CREATE POLICY plugin_documentation_links_all_api ON appstore.plugin_documentation_links
	AS PERMISSIVE
	FOR ALL
	TO fun_fundament_api
	USING (true);
-- ddl-end --

-- object: plugin_documentation_links_select_catalog | type: POLICY --
-- DROP POLICY IF EXISTS plugin_documentation_links_select_catalog ON appstore.plugin_documentation_links CASCADE;
CREATE POLICY plugin_documentation_links_select_catalog ON appstore.plugin_documentation_links
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_catalog_api, fun_marketplace_install_api
	USING (EXISTS (SELECT 1 FROM appstore.plugins WHERE appstore.plugins.id = appstore.plugin_documentation_links.plugin_id));
-- ddl-end --

-- object: plugin_definitions_all_registry | type: POLICY --
-- DROP POLICY IF EXISTS plugin_definitions_all_registry ON appstore.plugin_definitions CASCADE;
CREATE POLICY plugin_definitions_all_registry ON appstore.plugin_definitions
	AS PERMISSIVE
	FOR ALL
	TO fun_marketplace_registry_api
	USING (EXISTS (SELECT 1 FROM appstore.plugins WHERE appstore.plugins.id = appstore.plugin_definitions.plugin_id AND appstore.plugins.organization_id = authn.current_organization_id()))
	WITH CHECK (EXISTS (SELECT 1 FROM appstore.plugins WHERE appstore.plugins.id = appstore.plugin_definitions.plugin_id AND appstore.plugins.organization_id = authn.current_organization_id()));
-- ddl-end --

-- object: submissions_all_registry | type: POLICY --
-- DROP POLICY IF EXISTS submissions_all_registry ON appstore.submissions CASCADE;
CREATE POLICY submissions_all_registry ON appstore.submissions
	AS PERMISSIVE
	FOR ALL
	TO fun_marketplace_registry_api
	USING (EXISTS (SELECT 1 FROM appstore.plugin_definitions JOIN appstore.plugins ON appstore.plugins.id = appstore.plugin_definitions.plugin_id WHERE appstore.plugin_definitions.id = appstore.submissions.plugin_definition_id AND appstore.plugins.organization_id = authn.current_organization_id()))
	WITH CHECK (EXISTS (SELECT 1 FROM appstore.plugin_definitions JOIN appstore.plugins ON appstore.plugins.id = appstore.plugin_definitions.plugin_id WHERE appstore.plugin_definitions.id = appstore.submissions.plugin_definition_id AND appstore.plugins.organization_id = authn.current_organization_id()));
-- ddl-end --

-- object: plugin_features_select_registry | type: POLICY --
-- DROP POLICY IF EXISTS plugin_features_select_registry ON appstore.plugin_features CASCADE;
CREATE POLICY plugin_features_select_registry ON appstore.plugin_features
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_registry_api
	USING (EXISTS (SELECT 1 FROM appstore.plugins WHERE appstore.plugins.id = appstore.plugin_features.plugin_id AND appstore.plugins.organization_id = authn.current_organization_id()));
-- ddl-end --

-- object: plugin_documentation_links_select_registry | type: POLICY --
-- DROP POLICY IF EXISTS plugin_documentation_links_select_registry ON appstore.plugin_documentation_links CASCADE;
CREATE POLICY plugin_documentation_links_select_registry ON appstore.plugin_documentation_links
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_registry_api
	USING (EXISTS (SELECT 1 FROM appstore.plugins WHERE appstore.plugins.id = appstore.plugin_documentation_links.plugin_id AND appstore.plugins.organization_id = authn.current_organization_id()));
-- ddl-end --

-- object: plugins_tags_all_registry | type: POLICY --
-- DROP POLICY IF EXISTS plugins_tags_all_registry ON appstore.plugins_tags CASCADE;
CREATE POLICY plugins_tags_all_registry ON appstore.plugins_tags
	AS PERMISSIVE
	FOR ALL
	TO fun_marketplace_registry_api
	USING (EXISTS (SELECT 1 FROM appstore.plugins WHERE appstore.plugins.id = appstore.plugins_tags.plugin_id AND appstore.plugins.organization_id = authn.current_organization_id()))
	WITH CHECK (EXISTS (SELECT 1 FROM appstore.plugins WHERE appstore.plugins.id = appstore.plugins_tags.plugin_id AND appstore.plugins.organization_id = authn.current_organization_id()));
-- ddl-end --

-- object: categories_plugins_all_registry | type: POLICY --
-- DROP POLICY IF EXISTS categories_plugins_all_registry ON appstore.categories_plugins CASCADE;
CREATE POLICY categories_plugins_all_registry ON appstore.categories_plugins
	AS PERMISSIVE
	FOR ALL
	TO fun_marketplace_registry_api
	USING (EXISTS (SELECT 1 FROM appstore.plugins WHERE appstore.plugins.id = appstore.categories_plugins.plugin_id AND appstore.plugins.organization_id = authn.current_organization_id()))
	WITH CHECK (EXISTS (SELECT 1 FROM appstore.plugins WHERE appstore.plugins.id = appstore.categories_plugins.plugin_id AND appstore.plugins.organization_id = authn.current_organization_id()));
-- ddl-end --

-- object: plugin_allowed_organizations_all_registry | type: POLICY --
-- DROP POLICY IF EXISTS plugin_allowed_organizations_all_registry ON appstore.plugin_allowed_organizations CASCADE;
CREATE POLICY plugin_allowed_organizations_all_registry ON appstore.plugin_allowed_organizations
	AS PERMISSIVE
	FOR ALL
	TO fun_marketplace_registry_api
	USING (EXISTS (SELECT 1 FROM appstore.plugins WHERE appstore.plugins.id = appstore.plugin_allowed_organizations.plugin_id AND appstore.plugins.organization_id = authn.current_organization_id()))
	WITH CHECK (EXISTS (SELECT 1 FROM appstore.plugins WHERE appstore.plugins.id = appstore.plugin_allowed_organizations.plugin_id AND appstore.plugins.organization_id = authn.current_organization_id()));
-- ddl-end --

-- object: plugin_labels_select_registry | type: POLICY --
-- DROP POLICY IF EXISTS plugin_labels_select_registry ON appstore.plugin_labels CASCADE;
CREATE POLICY plugin_labels_select_registry ON appstore.plugin_labels
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_registry_api
	USING (deleted IS NULL AND EXISTS (SELECT 1 FROM appstore.plugins WHERE appstore.plugins.id = appstore.plugin_labels.plugin_id AND appstore.plugins.organization_id = authn.current_organization_id()));
-- ddl-end --

-- object: plugins_select_admin | type: POLICY --
-- DROP POLICY IF EXISTS plugins_select_admin ON appstore.plugins CASCADE;
CREATE POLICY plugins_select_admin ON appstore.plugins
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_admin_api
	USING (true);
-- ddl-end --

-- object: plugins_update_admin | type: POLICY --
-- DROP POLICY IF EXISTS plugins_update_admin ON appstore.plugins CASCADE;
CREATE POLICY plugins_update_admin ON appstore.plugins
	AS PERMISSIVE
	FOR UPDATE
	TO fun_marketplace_admin_api
	USING (true)
	WITH CHECK (true);
-- ddl-end --

-- object: plugin_definitions_select_admin | type: POLICY --
-- DROP POLICY IF EXISTS plugin_definitions_select_admin ON appstore.plugin_definitions CASCADE;
CREATE POLICY plugin_definitions_select_admin ON appstore.plugin_definitions
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_admin_api
	USING (true);
-- ddl-end --

-- object: plugin_definitions_update_admin | type: POLICY --
-- DROP POLICY IF EXISTS plugin_definitions_update_admin ON appstore.plugin_definitions CASCADE;
CREATE POLICY plugin_definitions_update_admin ON appstore.plugin_definitions
	AS PERMISSIVE
	FOR UPDATE
	TO fun_marketplace_admin_api
	USING (true)
	WITH CHECK (true);
-- ddl-end --

-- object: submissions_select_admin | type: POLICY --
-- DROP POLICY IF EXISTS submissions_select_admin ON appstore.submissions CASCADE;
CREATE POLICY submissions_select_admin ON appstore.submissions
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_admin_api
	USING (true);
-- ddl-end --

-- object: submissions_update_admin | type: POLICY --
-- DROP POLICY IF EXISTS submissions_update_admin ON appstore.submissions CASCADE;
CREATE POLICY submissions_update_admin ON appstore.submissions
	AS PERMISSIVE
	FOR UPDATE
	TO fun_marketplace_admin_api
	USING (true)
	WITH CHECK (true);
-- ddl-end --

-- object: plugin_image_analyses_select_admin | type: POLICY --
-- DROP POLICY IF EXISTS plugin_image_analyses_select_admin ON appstore.plugin_image_analyses CASCADE;
CREATE POLICY plugin_image_analyses_select_admin ON appstore.plugin_image_analyses
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_admin_api
	USING (true);
-- ddl-end --

-- object: plugin_image_analyses_all_analysis_worker | type: POLICY --
-- DROP POLICY IF EXISTS plugin_image_analyses_all_analysis_worker ON appstore.plugin_image_analyses CASCADE;
CREATE POLICY plugin_image_analyses_all_analysis_worker ON appstore.plugin_image_analyses
	AS PERMISSIVE
	FOR ALL
	TO fun_marketplace_analysis_worker
	USING (true)
	WITH CHECK (true);
-- ddl-end --

-- object: plugin_definitions_select_analysis_worker | type: POLICY --
-- DROP POLICY IF EXISTS plugin_definitions_select_analysis_worker ON appstore.plugin_definitions CASCADE;
CREATE POLICY plugin_definitions_select_analysis_worker ON appstore.plugin_definitions
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_analysis_worker
	USING (true);
-- ddl-end --

-- object: plugins_tags_select_admin | type: POLICY --
-- DROP POLICY IF EXISTS plugins_tags_select_admin ON appstore.plugins_tags CASCADE;
CREATE POLICY plugins_tags_select_admin ON appstore.plugins_tags
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_admin_api
	USING (true);
-- ddl-end --

-- object: plugins_tags_insert_admin | type: POLICY --
-- DROP POLICY IF EXISTS plugins_tags_insert_admin ON appstore.plugins_tags CASCADE;
CREATE POLICY plugins_tags_insert_admin ON appstore.plugins_tags
	AS PERMISSIVE
	FOR INSERT
	TO fun_marketplace_admin_api
	WITH CHECK (true);
-- ddl-end --

-- object: plugins_tags_delete_admin | type: POLICY --
-- DROP POLICY IF EXISTS plugins_tags_delete_admin ON appstore.plugins_tags CASCADE;
CREATE POLICY plugins_tags_delete_admin ON appstore.plugins_tags
	AS PERMISSIVE
	FOR DELETE
	TO fun_marketplace_admin_api
	USING (true);
-- ddl-end --

-- object: categories_plugins_select_admin | type: POLICY --
-- DROP POLICY IF EXISTS categories_plugins_select_admin ON appstore.categories_plugins CASCADE;
CREATE POLICY categories_plugins_select_admin ON appstore.categories_plugins
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_admin_api
	USING (true);
-- ddl-end --

-- object: categories_plugins_insert_admin | type: POLICY --
-- DROP POLICY IF EXISTS categories_plugins_insert_admin ON appstore.categories_plugins CASCADE;
CREATE POLICY categories_plugins_insert_admin ON appstore.categories_plugins
	AS PERMISSIVE
	FOR INSERT
	TO fun_marketplace_admin_api
	WITH CHECK (true);
-- ddl-end --

-- object: categories_plugins_delete_admin | type: POLICY --
-- DROP POLICY IF EXISTS categories_plugins_delete_admin ON appstore.categories_plugins CASCADE;
CREATE POLICY categories_plugins_delete_admin ON appstore.categories_plugins
	AS PERMISSIVE
	FOR DELETE
	TO fun_marketplace_admin_api
	USING (true);
-- ddl-end --

-- object: plugin_features_all_admin | type: POLICY --
-- DROP POLICY IF EXISTS plugin_features_all_admin ON appstore.plugin_features CASCADE;
CREATE POLICY plugin_features_all_admin ON appstore.plugin_features
	AS PERMISSIVE
	FOR ALL
	TO fun_marketplace_admin_api
	USING (true)
	WITH CHECK (true);
-- ddl-end --

-- object: plugin_documentation_links_all_admin | type: POLICY --
-- DROP POLICY IF EXISTS plugin_documentation_links_all_admin ON appstore.plugin_documentation_links CASCADE;
CREATE POLICY plugin_documentation_links_all_admin ON appstore.plugin_documentation_links
	AS PERMISSIVE
	FOR ALL
	TO fun_marketplace_admin_api
	USING (true)
	WITH CHECK (true);
-- ddl-end --

-- object: plugin_labels_select_admin | type: POLICY --
-- DROP POLICY IF EXISTS plugin_labels_select_admin ON appstore.plugin_labels CASCADE;
CREATE POLICY plugin_labels_select_admin ON appstore.plugin_labels
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_admin_api
	USING (true);
-- ddl-end --

-- object: plugin_allowed_organizations_select_api | type: POLICY --
-- DROP POLICY IF EXISTS plugin_allowed_organizations_select_api ON appstore.plugin_allowed_organizations CASCADE;
CREATE POLICY plugin_allowed_organizations_select_api ON appstore.plugin_allowed_organizations
	AS PERMISSIVE
	FOR SELECT
	TO fun_fundament_api
	USING (organization_id = authn.current_organization_id());
-- ddl-end --

-- object: plugin_allowed_organizations_select_install | type: POLICY --
-- DROP POLICY IF EXISTS plugin_allowed_organizations_select_install ON appstore.plugin_allowed_organizations CASCADE;
CREATE POLICY plugin_allowed_organizations_select_install ON appstore.plugin_allowed_organizations
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_install_api
	USING (appstore.plugin_allowed_organizations.organization_id = authn.current_organization_id());
-- ddl-end --

-- object: plugins_select_all | type: POLICY --
-- DROP POLICY IF EXISTS plugins_select_all ON appstore.plugins CASCADE;
CREATE POLICY plugins_select_all ON appstore.plugins
	AS PERMISSIVE
	FOR SELECT
	TO fun_fundament_api
	USING (visibility = 'public' OR organization_id = authn.current_organization_id() OR EXISTS (SELECT 1 FROM appstore.plugin_allowed_organizations WHERE appstore.plugin_allowed_organizations.plugin_id = appstore.plugins.id AND appstore.plugin_allowed_organizations.organization_id = authn.current_organization_id()));
-- ddl-end --

-- object: plugins_select_install | type: POLICY --
-- DROP POLICY IF EXISTS plugins_select_install ON appstore.plugins CASCADE;
CREATE POLICY plugins_select_install ON appstore.plugins
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_install_api
	USING (appstore.plugins.deleted IS NULL AND (appstore.plugins.visibility = 'public' OR appstore.plugins.organization_id = authn.current_organization_id() OR EXISTS (SELECT 1 FROM appstore.plugin_allowed_organizations WHERE appstore.plugin_allowed_organizations.plugin_id = appstore.plugins.id AND appstore.plugin_allowed_organizations.organization_id = authn.current_organization_id())));
-- ddl-end --

-- object: plugin_definitions_select_install | type: POLICY --
-- DROP POLICY IF EXISTS plugin_definitions_select_install ON appstore.plugin_definitions CASCADE;
CREATE POLICY plugin_definitions_select_install ON appstore.plugin_definitions
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_install_api
	USING (appstore.plugin_definitions.deleted IS NULL AND EXISTS (SELECT 1 FROM appstore.plugins WHERE appstore.plugins.id = appstore.plugin_definitions.plugin_id AND appstore.plugins.deleted IS NULL AND (appstore.plugin_definitions.published IS NOT NULL OR appstore.plugins.organization_id = authn.current_organization_id())));
-- ddl-end --

-- object: require_admin | type: TRIGGER --
-- require_admin ON tenant.projects CASCADE;
CREATE CONSTRAINT TRIGGER require_admin
	AFTER INSERT 
	ON tenant.projects
	DEFERRABLE INITIALLY DEFERRED
	FOR EACH ROW
	EXECUTE PROCEDURE tenant.projects_tr_require_admin();
-- ddl-end --

-- object: verify_deleted | type: TRIGGER --
-- verify_deleted ON tenant.projects CASCADE;
CREATE CONSTRAINT TRIGGER verify_deleted
	AFTER UPDATE
	ON tenant.projects
	NOT DEFERRABLE 
	FOR EACH ROW
	EXECUTE PROCEDURE tenant.projects_tr_verify_deleted();
-- ddl-end --

-- object: tenant.project_members | type: TABLE --
-- DROP TABLE IF EXISTS tenant.project_members CASCADE;
CREATE TABLE tenant.project_members (
	id uuid NOT NULL DEFAULT uuidv7(),
	project_id uuid NOT NULL,
	user_id uuid NOT NULL,
	role text NOT NULL,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT project_members_pk PRIMARY KEY (id),
	CONSTRAINT project_members_ck_role CHECK (role IN ('admin', 'viewer')),
	CONSTRAINT project_members_uq_project_user UNIQUE NULLS NOT DISTINCT (project_id,user_id,deleted)
);
-- ddl-end --
ALTER TABLE tenant.project_members OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE tenant.project_members ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: project_members_idx_project_id | type: INDEX --
-- DROP INDEX IF EXISTS tenant.project_members_idx_project_id CASCADE;
CREATE INDEX project_members_idx_project_id ON tenant.project_members
USING btree
(
	project_id
);
-- ddl-end --

-- object: protect_last_admin | type: TRIGGER --
-- DROP TRIGGER IF EXISTS protect_last_admin ON tenant.project_members CASCADE;
CREATE OR REPLACE TRIGGER protect_last_admin
	BEFORE UPDATE
	ON tenant.project_members
	FOR EACH ROW
	EXECUTE PROCEDURE tenant.project_members_tr_protect_last_admin();
-- ddl-end --

-- object: project_members_organization_policy | type: POLICY --
-- DROP POLICY IF EXISTS project_members_organization_policy ON tenant.project_members CASCADE;
CREATE POLICY project_members_organization_policy ON tenant.project_members
	AS PERMISSIVE
	FOR ALL
	TO fun_fundament_api
	USING (authn.is_project_in_organization(project_id));
-- ddl-end --

-- object: project_members_authn_api_policy | type: POLICY --
-- DROP POLICY IF EXISTS project_members_authn_api_policy ON tenant.project_members CASCADE;
CREATE POLICY project_members_authn_api_policy ON tenant.project_members
	AS PERMISSIVE
	FOR SELECT
	TO fun_authn_api
	USING (true);
-- ddl-end --

-- object: projects_organization_policy | type: POLICY --
-- DROP POLICY IF EXISTS projects_organization_policy ON tenant.projects CASCADE;
CREATE POLICY projects_organization_policy ON tenant.projects
	AS PERMISSIVE
	FOR ALL
	TO fun_fundament_api
	USING (authn.is_cluster_in_organization(cluster_id));
-- ddl-end --

-- object: projects_cluster_worker_policy | type: POLICY --
-- DROP POLICY IF EXISTS projects_cluster_worker_policy ON tenant.projects CASCADE;
CREATE POLICY projects_cluster_worker_policy ON tenant.projects
	AS PERMISSIVE
	FOR SELECT
	TO fun_cluster_worker
	USING (true);
-- ddl-end --

-- object: projects_authn_api_policy | type: POLICY --
-- DROP POLICY IF EXISTS projects_authn_api_policy ON tenant.projects CASCADE;
CREATE POLICY projects_authn_api_policy ON tenant.projects
	AS PERMISSIVE
	FOR SELECT
	TO fun_authn_api
	USING (true);
-- ddl-end --

-- object: namespaces_organization_policy | type: POLICY --
-- DROP POLICY IF EXISTS namespaces_organization_policy ON tenant.namespaces CASCADE;
CREATE POLICY namespaces_organization_policy ON tenant.namespaces
	AS PERMISSIVE
	FOR ALL
	TO fun_fundament_api
	USING (authn.is_project_in_organization(project_id));
-- ddl-end --

-- object: namespaces_cluster_worker_policy | type: POLICY --
-- DROP POLICY IF EXISTS namespaces_cluster_worker_policy ON tenant.namespaces CASCADE;
CREATE POLICY namespaces_cluster_worker_policy ON tenant.namespaces
	AS PERMISSIVE
	FOR SELECT
	TO fun_cluster_worker
	USING (true);
-- ddl-end --

-- object: organizations_organization_policy | type: POLICY --
-- DROP POLICY IF EXISTS organizations_organization_policy ON tenant.organizations CASCADE;
CREATE POLICY organizations_organization_policy ON tenant.organizations
	AS PERMISSIVE
	FOR ALL
	TO fun_fundament_api
	USING (id = authn.current_organization_id());
-- ddl-end --

-- object: organizations_user_select_policy | type: POLICY --
-- DROP POLICY IF EXISTS organizations_user_select_policy ON tenant.organizations CASCADE;
CREATE POLICY organizations_user_select_policy ON tenant.organizations
	AS PERMISSIVE
	FOR SELECT
	TO fun_fundament_api
	USING (authn.is_organization_member(id));
-- ddl-end --

-- object: organizations_select_plugin_publishers | type: POLICY --
-- DROP POLICY IF EXISTS organizations_select_plugin_publishers ON tenant.organizations CASCADE;
CREATE POLICY organizations_select_plugin_publishers ON tenant.organizations
	AS PERMISSIVE
	FOR SELECT
	TO fun_fundament_api
	USING (EXISTS (SELECT 1 FROM appstore.plugins WHERE appstore.plugins.organization_id = tenant.organizations.id AND appstore.plugins.deleted IS NULL));
-- ddl-end --

-- object: organizations_authn_api_policy | type: POLICY --
-- DROP POLICY IF EXISTS organizations_authn_api_policy ON tenant.organizations CASCADE;
CREATE POLICY organizations_authn_api_policy ON tenant.organizations
	AS PERMISSIVE
	FOR ALL
	TO fun_authn_api
	USING (true);
-- ddl-end --

-- object: organizations_cluster_worker_policy | type: POLICY --
-- DROP POLICY IF EXISTS organizations_cluster_worker_policy ON tenant.organizations CASCADE;
CREATE POLICY organizations_cluster_worker_policy ON tenant.organizations
	AS PERMISSIVE
	FOR SELECT
	TO fun_cluster_worker
	USING (true);
-- ddl-end --

-- object: organizations_select_catalog | type: POLICY --
-- DROP POLICY IF EXISTS organizations_select_catalog ON tenant.organizations CASCADE;
CREATE POLICY organizations_select_catalog ON tenant.organizations
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_catalog_api
	USING (deleted IS NULL AND EXISTS (SELECT 1 FROM appstore.plugins WHERE appstore.plugins.organization_id = tenant.organizations.id AND appstore.plugins.deleted IS NULL AND appstore.plugins.visibility = 'public'));
-- ddl-end --

-- object: organizations_select_install | type: POLICY --
-- DROP POLICY IF EXISTS organizations_select_install ON tenant.organizations CASCADE;
CREATE POLICY organizations_select_install ON tenant.organizations
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_install_api
	USING (tenant.organizations.deleted IS NULL AND EXISTS (SELECT 1 FROM appstore.plugins WHERE appstore.plugins.organization_id = tenant.organizations.id AND appstore.plugins.deleted IS NULL));
-- ddl-end --

-- object: organizations_select_admin | type: POLICY --
-- DROP POLICY IF EXISTS organizations_select_admin ON tenant.organizations CASCADE;
CREATE POLICY organizations_select_admin ON tenant.organizations
	AS PERMISSIVE
	FOR SELECT
	TO fun_marketplace_admin_api
	USING (deleted IS NULL AND EXISTS (SELECT 1 FROM appstore.plugins WHERE appstore.plugins.organization_id = tenant.organizations.id AND appstore.plugins.deleted IS NULL));
-- ddl-end --

-- object: tenant.cluster_events | type: TABLE --
-- DROP TABLE IF EXISTS tenant.cluster_events CASCADE;
CREATE TABLE tenant.cluster_events (
	id uuid NOT NULL DEFAULT uuidv7(),
	cluster_id uuid NOT NULL,
	event_type text NOT NULL,
	created timestamptz NOT NULL DEFAULT now(),
	sync_action text,
	message text,
	attempt integer,
	CONSTRAINT cluster_events_pk PRIMARY KEY (id),
	CONSTRAINT cluster_events_ck_event_type CHECK (event_type IN ('sync_requested','sync_claimed','sync_succeeded','sync_failed','status_progressing','status_ready','status_error','status_deleted','status_healthy','status_unhealthy','status_warning','status_lost','status_api_available','user_sync_succeeded','user_sync_failed','nodepool_waiting','nodepool_error','nodepool_ready','sync_waiting_for_precondition')),
	CONSTRAINT cluster_events_ck_sync_action CHECK (sync_action IN ('sync','delete'))
);
-- ddl-end --
ALTER TABLE tenant.cluster_events OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE tenant.cluster_events ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: cluster_events_worker_all_access | type: POLICY --
-- DROP POLICY IF EXISTS cluster_events_worker_all_access ON tenant.cluster_events CASCADE;
CREATE POLICY cluster_events_worker_all_access ON tenant.cluster_events
	AS PERMISSIVE
	FOR ALL
	TO fun_cluster_worker
	USING (true);
-- ddl-end --

-- object: cluster_events_organization_isolation | type: POLICY --
-- DROP POLICY IF EXISTS cluster_events_organization_isolation ON tenant.cluster_events CASCADE;
CREATE POLICY cluster_events_organization_isolation ON tenant.cluster_events
	AS PERMISSIVE
	FOR ALL
	TO fun_fundament_api
	USING (EXISTS (
    SELECT 1 FROM tenant.clusters c
    WHERE c.id = cluster_events.cluster_id
    AND c.organization_id = authn.current_organization_id()
));
-- ddl-end --

-- object: cluster_events_idx_cluster_created | type: INDEX --
-- DROP INDEX IF EXISTS tenant.cluster_events_idx_cluster_created CASCADE;
CREATE INDEX cluster_events_idx_cluster_created ON tenant.cluster_events
USING btree
(
	cluster_id DESC NULLS LAST,
	created DESC NULLS LAST
);
-- ddl-end --

-- object: tenant.cluster_outbox | type: TABLE --
-- DROP TABLE IF EXISTS tenant.cluster_outbox CASCADE;
CREATE TABLE tenant.cluster_outbox (
	id uuid NOT NULL DEFAULT uuidv7(),
	cluster_id uuid,
	organization_user_id uuid,
	project_member_id uuid,
	node_pool_id uuid,
	namespace_id uuid,
	event text NOT NULL DEFAULT 'updated',
	source text NOT NULL DEFAULT 'trigger',
	status text NOT NULL DEFAULT 'pending',
	retries integer NOT NULL DEFAULT 0,
	retry_after timestamptz,
	processed timestamptz,
	failed timestamptz,
	status_info text,
	created timestamptz NOT NULL DEFAULT now(),
	deferrals integer NOT NULL DEFAULT 0,
	CONSTRAINT cluster_outbox_pk PRIMARY KEY (id),
	CONSTRAINT cluster_outbox_ck_single_fk CHECK (num_nonnulls(cluster_id, organization_user_id, project_member_id, node_pool_id, namespace_id) = 1),
	CONSTRAINT cluster_outbox_ck_status CHECK (status IN ('pending', 'completed', 'retrying', 'failed')),
	CONSTRAINT cluster_outbox_ck_event CHECK (event IN ('created', 'updated', 'deleted', 'reconcile', 'ready', 'api_available')),
	CONSTRAINT cluster_outbox_ck_source CHECK (source IN ('trigger', 'reconcile', 'manual', 'status'))
);
-- ddl-end --
ALTER TABLE tenant.cluster_outbox OWNER TO fun_owner;
-- ddl-end --

-- object: cluster_outbox_status_retry_idx | type: INDEX --
-- DROP INDEX IF EXISTS tenant.cluster_outbox_status_retry_idx CASCADE;
CREATE INDEX cluster_outbox_status_retry_idx ON tenant.cluster_outbox
USING btree
(
	status,
	retry_after,
	id
);
-- ddl-end --

-- object: cluster_outbox_idx_cluster_id | type: INDEX --
-- DROP INDEX IF EXISTS tenant.cluster_outbox_idx_cluster_id CASCADE;
CREATE INDEX cluster_outbox_idx_cluster_id ON tenant.cluster_outbox
USING btree
(
	cluster_id,
	id DESC NULLS LAST
);
-- ddl-end --

-- object: cluster_outbox_idx_node_pool_id | type: INDEX --
-- DROP INDEX IF EXISTS tenant.cluster_outbox_idx_node_pool_id CASCADE;
CREATE INDEX cluster_outbox_idx_node_pool_id ON tenant.cluster_outbox
USING btree
(
	node_pool_id,
	id DESC NULLS LAST
);
-- ddl-end --

-- object: cluster_outbox_idx_namespace_id | type: INDEX --
-- DROP INDEX IF EXISTS tenant.cluster_outbox_idx_namespace_id CASCADE;
CREATE INDEX cluster_outbox_idx_namespace_id ON tenant.cluster_outbox
USING btree
(
	namespace_id,
	id DESC NULLS LAST
);
-- ddl-end --

-- object: cluster_outbox_uq_ns_reconcile | type: INDEX --
-- DROP INDEX IF EXISTS tenant.cluster_outbox_uq_ns_reconcile CASCADE;
CREATE UNIQUE INDEX cluster_outbox_uq_ns_reconcile ON tenant.cluster_outbox
USING btree
(
	namespace_id
)
WHERE (source = 'reconcile' AND status IN ('pending', 'retrying'));
-- ddl-end --

-- object: node_pools_idx_cluster_id | type: INDEX --
-- DROP INDEX IF EXISTS tenant.node_pools_idx_cluster_id CASCADE;
CREATE INDEX node_pools_idx_cluster_id ON tenant.node_pools
USING btree
(
	cluster_id
);
-- ddl-end --

-- object: authz.outbox | type: TABLE --
-- DROP TABLE IF EXISTS authz.outbox CASCADE;
CREATE TABLE authz.outbox (
	id uuid NOT NULL DEFAULT uuidv7(),
	project_id uuid,
	project_member_id uuid,
	cluster_id uuid,
	node_pool_id uuid,
	namespace_id uuid,
	api_key_id uuid,
	organization_user_id uuid,
	plugin_id uuid,
	created timestamptz NOT NULL DEFAULT now(),
	processed timestamptz,
	retries integer NOT NULL DEFAULT 0,
	retry_after timestamptz,
	failed timestamptz,
	status text NOT NULL DEFAULT 'pending',
	status_info text,
	CONSTRAINT outbox_pk PRIMARY KEY (id),
	CONSTRAINT outbox_ck_single_fk CHECK (num_nonnulls(
	project_id,
	project_member_id,
	cluster_id,
	node_pool_id,
	namespace_id,
	api_key_id,
	organization_user_id,
	plugin_id
) = 1),
	CONSTRAINT outbox_ck_status CHECK (status IN ('pending', 'completed', 'retrying', 'failed'))
);
-- ddl-end --
ALTER TABLE authz.outbox OWNER TO fun_owner;
-- ddl-end --

-- object: outbox_idx_unprocessed | type: INDEX --
-- DROP INDEX IF EXISTS authz.outbox_idx_unprocessed CASCADE;
CREATE INDEX outbox_idx_unprocessed ON authz.outbox
USING btree
(
	created
)
WHERE (processed IS NULL);
-- ddl-end --

-- object: authz.projects_sync_trigger | type: FUNCTION --
-- DROP FUNCTION IF EXISTS authz.projects_sync_trigger() CASCADE;
CREATE OR REPLACE FUNCTION authz.projects_sync_trigger ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY INVOKER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
BEGIN
    -- Only insert into outbox if this is an INSERT or if data actually changed
    IF TG_OP = 'INSERT' OR NEW IS DISTINCT FROM OLD THEN
        INSERT INTO authz.outbox (project_id)
        VALUES (COALESCE(NEW.id, OLD.id));
    END IF;
    RETURN COALESCE(NEW, OLD);
END;
$function$;
-- ddl-end --
ALTER FUNCTION authz.projects_sync_trigger() OWNER TO fun_owner;
-- ddl-end --

-- object: authz.project_members_sync_trigger | type: FUNCTION --
-- DROP FUNCTION IF EXISTS authz.project_members_sync_trigger() CASCADE;
CREATE OR REPLACE FUNCTION authz.project_members_sync_trigger ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY INVOKER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
BEGIN
    -- Only insert into outbox if this is an INSERT or if data actually changed
    IF TG_OP = 'INSERT' OR NEW IS DISTINCT FROM OLD THEN
        INSERT INTO authz.outbox (project_member_id)
        VALUES (COALESCE(NEW.id, OLD.id));
    END IF;
    RETURN COALESCE(NEW, OLD);
END;
$function$;
-- ddl-end --
ALTER FUNCTION authz.project_members_sync_trigger() OWNER TO fun_owner;
-- ddl-end --

-- object: authz.clusters_sync_trigger | type: FUNCTION --
-- DROP FUNCTION IF EXISTS authz.clusters_sync_trigger() CASCADE;
CREATE OR REPLACE FUNCTION authz.clusters_sync_trigger ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY INVOKER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
BEGIN
    -- Only insert into outbox if this is an INSERT or if data actually changed
    IF TG_OP = 'INSERT' OR NEW IS DISTINCT FROM OLD THEN
        INSERT INTO authz.outbox (cluster_id)
        VALUES (COALESCE(NEW.id, OLD.id));
    END IF;
    RETURN COALESCE(NEW, OLD);
END;
$function$;
-- ddl-end --
ALTER FUNCTION authz.clusters_sync_trigger() OWNER TO fun_owner;
-- ddl-end --

-- object: authz.node_pools_sync_trigger | type: FUNCTION --
-- DROP FUNCTION IF EXISTS authz.node_pools_sync_trigger() CASCADE;
CREATE OR REPLACE FUNCTION authz.node_pools_sync_trigger ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY INVOKER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
BEGIN
    -- Only insert into outbox if this is an INSERT or if data actually changed
    IF TG_OP = 'INSERT' OR NEW IS DISTINCT FROM OLD THEN
        INSERT INTO authz.outbox (node_pool_id)
        VALUES (COALESCE(NEW.id, OLD.id));
    END IF;
    RETURN COALESCE(NEW, OLD);
END;
$function$;
-- ddl-end --
ALTER FUNCTION authz.node_pools_sync_trigger() OWNER TO fun_owner;
-- ddl-end --

-- object: authz.namespaces_sync_trigger | type: FUNCTION --
-- DROP FUNCTION IF EXISTS authz.namespaces_sync_trigger() CASCADE;
CREATE OR REPLACE FUNCTION authz.namespaces_sync_trigger ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY INVOKER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
BEGIN
    -- Only insert into outbox if this is an INSERT or if data actually changed
    IF TG_OP = 'INSERT' OR NEW IS DISTINCT FROM OLD THEN
        INSERT INTO authz.outbox (namespace_id)
        VALUES (COALESCE(NEW.id, OLD.id));
    END IF;
    RETURN COALESCE(NEW, OLD);
END;
$function$;
-- ddl-end --
ALTER FUNCTION authz.namespaces_sync_trigger() OWNER TO fun_owner;
-- ddl-end --

-- object: authz.api_keys_sync_trigger | type: FUNCTION --
-- DROP FUNCTION IF EXISTS authz.api_keys_sync_trigger() CASCADE;
CREATE OR REPLACE FUNCTION authz.api_keys_sync_trigger ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY INVOKER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
BEGIN
    -- Only the columns authz-worker's api key handler reads (GetApiKeyByID)
    -- decide a key's tuples. last_used changes on token exchanges and must
    -- not queue work for the worker.
    IF TG_OP = 'INSERT'
        OR (NEW.organization_id, NEW.user_id, NEW.expires, NEW.revoked, NEW.deleted)
            IS DISTINCT FROM (OLD.organization_id, OLD.user_id, OLD.expires, OLD.revoked, OLD.deleted) THEN
        INSERT INTO authz.outbox (api_key_id)
        VALUES (COALESCE(NEW.id, OLD.id));
    END IF;
    RETURN COALESCE(NEW, OLD);
END;
$function$;
-- ddl-end --
ALTER FUNCTION authz.api_keys_sync_trigger() OWNER TO fun_owner;
-- ddl-end --

-- object: authz.plugins_sync_trigger | type: FUNCTION --
-- DROP FUNCTION IF EXISTS authz.plugins_sync_trigger() CASCADE;
CREATE OR REPLACE FUNCTION authz.plugins_sync_trigger ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY INVOKER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
BEGIN
    -- Only insert into outbox if this is an INSERT, DELETE, or if data actually changed
    IF TG_OP = 'INSERT' OR NEW IS DISTINCT FROM OLD THEN
        INSERT INTO authz.outbox (plugin_id)
        VALUES (COALESCE(NEW.id, OLD.id));
    END IF;
    RETURN COALESCE(NEW, OLD);
END;
$function$;
-- ddl-end --
ALTER FUNCTION authz.plugins_sync_trigger() OWNER TO fun_owner;
-- ddl-end --

-- object: authz.organizations_users_sync_trigger | type: FUNCTION --
-- DROP FUNCTION IF EXISTS authz.organizations_users_sync_trigger() CASCADE;
CREATE OR REPLACE FUNCTION authz.organizations_users_sync_trigger ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY INVOKER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
BEGIN
    -- Only insert into outbox if this is an INSERT or if data actually changed
    IF TG_OP = 'INSERT' OR NEW IS DISTINCT FROM OLD THEN
        INSERT INTO authz.outbox (organization_user_id)
        VALUES (COALESCE(NEW.id, OLD.id));
    END IF;
    RETURN COALESCE(NEW, OLD);
END;
$function$;
-- ddl-end --
ALTER FUNCTION authz.organizations_users_sync_trigger() OWNER TO fun_owner;
-- ddl-end --

-- object: authz.outbox_notify_trigger | type: FUNCTION --
-- DROP FUNCTION IF EXISTS authz.outbox_notify_trigger() CASCADE;
CREATE OR REPLACE FUNCTION authz.outbox_notify_trigger ()
	RETURNS trigger
	LANGUAGE plpgsql
	VOLATILE 
	CALLED ON NULL INPUT
	SECURITY INVOKER
	PARALLEL UNSAFE
	COST 1
	AS 
$function$
BEGIN
    PERFORM pg_notify('authz_outbox', '');
    RETURN NEW;
END;
$function$;
-- ddl-end --
ALTER FUNCTION authz.outbox_notify_trigger() OWNER TO fun_owner;
-- ddl-end --

-- object: project_members_outbox | type: TRIGGER --
-- DROP TRIGGER IF EXISTS project_members_outbox ON tenant.project_members CASCADE;
CREATE OR REPLACE TRIGGER project_members_outbox
	AFTER INSERT OR UPDATE
	ON tenant.project_members
	FOR EACH ROW
	EXECUTE PROCEDURE authz.project_members_sync_trigger();
-- ddl-end --

-- object: projects_outbox | type: TRIGGER --
-- DROP TRIGGER IF EXISTS projects_outbox ON tenant.projects CASCADE;
CREATE OR REPLACE TRIGGER projects_outbox
	AFTER INSERT OR UPDATE
	ON tenant.projects
	FOR EACH ROW
	EXECUTE PROCEDURE authz.projects_sync_trigger();
-- ddl-end --

-- object: clusters_outbox | type: TRIGGER --
-- DROP TRIGGER IF EXISTS clusters_outbox ON tenant.clusters CASCADE;
CREATE OR REPLACE TRIGGER clusters_outbox
	AFTER INSERT OR UPDATE
	ON tenant.clusters
	FOR EACH ROW
	EXECUTE PROCEDURE authz.clusters_sync_trigger();
-- ddl-end --

-- object: node_pools_outbox | type: TRIGGER --
-- DROP TRIGGER IF EXISTS node_pools_outbox ON tenant.node_pools CASCADE;
CREATE OR REPLACE TRIGGER node_pools_outbox
	AFTER INSERT OR UPDATE OF cluster_id,name,machine_type,region_machine_type_id,autoscale_min,autoscale_max,deleted
	ON tenant.node_pools
	FOR EACH ROW
	EXECUTE PROCEDURE authz.node_pools_sync_trigger();
-- ddl-end --

-- object: node_pool_outbox | type: TRIGGER --
-- DROP TRIGGER IF EXISTS node_pool_outbox ON tenant.node_pools CASCADE;
CREATE OR REPLACE TRIGGER node_pool_outbox
	AFTER INSERT OR UPDATE OF name,machine_type,region_machine_type_id,autoscale_min,autoscale_max,deleted
	ON tenant.node_pools
	FOR EACH ROW
	EXECUTE PROCEDURE tenant.node_pool_outbox_trigger();
-- ddl-end --

-- object: region_match | type: TRIGGER --
-- region_match ON tenant.node_pools CASCADE;
CREATE CONSTRAINT TRIGGER region_match
	AFTER INSERT OR UPDATE
	ON tenant.node_pools
	NOT DEFERRABLE 
	FOR EACH ROW
	EXECUTE PROCEDURE tenant.node_pool_region_match_trigger();
-- ddl-end --

-- object: verify_quota | type: TRIGGER --
-- verify_quota ON tenant.node_pools CASCADE;
CREATE CONSTRAINT TRIGGER verify_quota
	AFTER INSERT OR UPDATE OF autoscale_max,region_machine_type_id
	ON tenant.node_pools
	NOT DEFERRABLE 
	FOR EACH ROW
	EXECUTE PROCEDURE tenant.node_pools_tr_verify_quota();
-- ddl-end --

-- object: verify_quota | type: TRIGGER --
-- verify_quota ON tenant.clusters CASCADE;
CREATE CONSTRAINT TRIGGER verify_quota
	AFTER INSERT 
	ON tenant.clusters
	NOT DEFERRABLE 
	FOR EACH ROW
	EXECUTE PROCEDURE tenant.clusters_tr_verify_quota();
-- ddl-end --

-- object: verify_defaults | type: TRIGGER --
-- verify_defaults ON tenant.projects CASCADE;
CREATE CONSTRAINT TRIGGER verify_defaults
	AFTER INSERT OR UPDATE OF cluster_id,default_memory_request_mi,default_memory_limit_mi,default_cpu_request_m,default_cpu_limit_m
	ON tenant.projects
	NOT DEFERRABLE 
	FOR EACH ROW
	EXECUTE PROCEDURE tenant.projects_tr_verify_defaults();
-- ddl-end --

-- object: defaults_outbox | type: TRIGGER --
-- DROP TRIGGER IF EXISTS defaults_outbox ON tenant.projects CASCADE;
CREATE OR REPLACE TRIGGER defaults_outbox
	AFTER UPDATE OF default_memory_request_mi,default_memory_limit_mi,default_cpu_request_m,default_cpu_limit_m
	ON tenant.projects
	FOR EACH ROW
	EXECUTE PROCEDURE tenant.projects_defaults_outbox_trigger();
-- ddl-end --

-- object: verify_defaults | type: TRIGGER --
-- verify_defaults ON tenant.clusters CASCADE;
CREATE CONSTRAINT TRIGGER verify_defaults
	AFTER UPDATE OF default_memory_request_mi,default_memory_limit_mi,default_cpu_request_m,default_cpu_limit_m
	ON tenant.clusters
	NOT DEFERRABLE 
	FOR EACH ROW
	EXECUTE PROCEDURE tenant.clusters_tr_verify_defaults();
-- ddl-end --

-- object: defaults_outbox | type: TRIGGER --
-- DROP TRIGGER IF EXISTS defaults_outbox ON tenant.clusters CASCADE;
CREATE OR REPLACE TRIGGER defaults_outbox
	AFTER UPDATE OF default_memory_request_mi,default_memory_limit_mi,default_cpu_request_m,default_cpu_limit_m
	ON tenant.clusters
	FOR EACH ROW
	EXECUTE PROCEDURE tenant.clusters_defaults_outbox_trigger();
-- ddl-end --

-- object: namespace_outbox | type: TRIGGER --
-- DROP TRIGGER IF EXISTS namespace_outbox ON tenant.namespaces CASCADE;
CREATE OR REPLACE TRIGGER namespace_outbox
	AFTER INSERT OR UPDATE OF name,deleted
	ON tenant.namespaces
	FOR EACH ROW
	EXECUTE PROCEDURE tenant.namespace_outbox_trigger();
-- ddl-end --

-- object: namespaces_idx_project_id | type: INDEX --
-- DROP INDEX IF EXISTS tenant.namespaces_idx_project_id CASCADE;
CREATE INDEX namespaces_idx_project_id ON tenant.namespaces
USING btree
(
	project_id
)
WHERE (deleted IS NULL);
-- ddl-end --

-- object: namespaces_outbox | type: TRIGGER --
-- DROP TRIGGER IF EXISTS namespaces_outbox ON tenant.namespaces CASCADE;
CREATE OR REPLACE TRIGGER namespaces_outbox
	AFTER INSERT OR UPDATE
	ON tenant.namespaces
	FOR EACH ROW
	EXECUTE PROCEDURE authz.namespaces_sync_trigger();
-- ddl-end --

-- object: api_keys_outbox | type: TRIGGER --
-- DROP TRIGGER IF EXISTS api_keys_outbox ON authn.api_keys CASCADE;
CREATE OR REPLACE TRIGGER api_keys_outbox
	AFTER INSERT OR UPDATE
	ON authn.api_keys
	FOR EACH ROW
	EXECUTE PROCEDURE authz.api_keys_sync_trigger();
-- ddl-end --

-- object: plugins_outbox | type: TRIGGER --
-- DROP TRIGGER IF EXISTS plugins_outbox ON appstore.plugins CASCADE;
CREATE OR REPLACE TRIGGER plugins_outbox
	AFTER INSERT OR UPDATE
	ON appstore.plugins
	FOR EACH ROW
	EXECUTE PROCEDURE authz.plugins_sync_trigger();
-- ddl-end --

-- object: outbox_notify | type: TRIGGER --
-- DROP TRIGGER IF EXISTS outbox_notify ON authz.outbox CASCADE;
CREATE OR REPLACE TRIGGER outbox_notify
	AFTER INSERT 
	ON authz.outbox
	FOR EACH ROW
	EXECUTE PROCEDURE authz.outbox_notify_trigger();
-- ddl-end --

-- object: cluster_outbox_cluster | type: TRIGGER --
-- DROP TRIGGER IF EXISTS cluster_outbox_cluster ON tenant.clusters CASCADE;
CREATE OR REPLACE TRIGGER cluster_outbox_cluster
	AFTER INSERT OR UPDATE
	ON tenant.clusters
	FOR EACH ROW
	EXECUTE PROCEDURE tenant.cluster_outbox_cluster_trigger();
-- ddl-end --

-- object: cluster_outbox_notify | type: TRIGGER --
-- DROP TRIGGER IF EXISTS cluster_outbox_notify ON tenant.cluster_outbox CASCADE;
CREATE OR REPLACE TRIGGER cluster_outbox_notify
	AFTER INSERT 
	ON tenant.cluster_outbox
	FOR EACH ROW
	EXECUTE PROCEDURE tenant.cluster_outbox_notify();
-- ddl-end --

-- object: tenant.organizations_users | type: TABLE --
-- DROP TABLE IF EXISTS tenant.organizations_users CASCADE;
CREATE TABLE tenant.organizations_users (
	id uuid NOT NULL DEFAULT uuidv7(),
	organization_id uuid NOT NULL,
	user_id uuid NOT NULL,
	permission text NOT NULL,
	status text NOT NULL,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT organizations_users_ck_permission CHECK (permission IN ('admin', 'viewer')),
	CONSTRAINT organizations_users_pk PRIMARY KEY (id),
	CONSTRAINT organizations_users_ck_status CHECK (status IN ('pending', 'accepted', 'declined', 'revoked'))
);
-- ddl-end --
ALTER TABLE tenant.organizations_users OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE tenant.organizations_users ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: organizations_users_organization_policy | type: POLICY --
-- DROP POLICY IF EXISTS organizations_users_organization_policy ON tenant.organizations_users CASCADE;
CREATE POLICY organizations_users_organization_policy ON tenant.organizations_users
	AS PERMISSIVE
	FOR ALL
	TO fun_fundament_api
	USING (organization_id = authn.current_organization_id());
-- ddl-end --

-- object: organizations_users_user_select_policy | type: POLICY --
-- DROP POLICY IF EXISTS organizations_users_user_select_policy ON tenant.organizations_users CASCADE;
CREATE POLICY organizations_users_user_select_policy ON tenant.organizations_users
	AS PERMISSIVE
	FOR SELECT
	TO fun_fundament_api
	USING (user_id = authn.current_user_id());
-- ddl-end --

-- object: organizations_users_user_update_policy | type: POLICY --
-- DROP POLICY IF EXISTS organizations_users_user_update_policy ON tenant.organizations_users CASCADE;
CREATE POLICY organizations_users_user_update_policy ON tenant.organizations_users
	AS PERMISSIVE
	FOR UPDATE
	TO fun_fundament_api
	USING (user_id = authn.current_user_id());
-- ddl-end --

-- object: organizations_users_authn_api_policy | type: POLICY --
-- DROP POLICY IF EXISTS organizations_users_authn_api_policy ON tenant.organizations_users CASCADE;
CREATE POLICY organizations_users_authn_api_policy ON tenant.organizations_users
	AS PERMISSIVE
	FOR ALL
	TO fun_authn_api
	USING (true);
-- ddl-end --

-- object: organizations_users_authz_worker_policy | type: POLICY --
-- DROP POLICY IF EXISTS organizations_users_authz_worker_policy ON tenant.organizations_users CASCADE;
CREATE POLICY organizations_users_authz_worker_policy ON tenant.organizations_users
	AS PERMISSIVE
	FOR SELECT
	TO fun_authz_worker
	USING (true);
-- ddl-end --

-- object: organizations_users_outbox | type: TRIGGER --
-- DROP TRIGGER IF EXISTS organizations_users_outbox ON tenant.organizations_users CASCADE;
CREATE OR REPLACE TRIGGER organizations_users_outbox
	AFTER INSERT OR UPDATE
	ON tenant.organizations_users
	FOR EACH ROW
	EXECUTE PROCEDURE authz.organizations_users_sync_trigger();
-- ddl-end --

-- object: users_select_policy | type: POLICY --
-- DROP POLICY IF EXISTS users_select_policy ON tenant.users CASCADE;
CREATE POLICY users_select_policy ON tenant.users
	AS PERMISSIVE
	FOR SELECT
	TO fun_fundament_api
	USING (true);
-- ddl-end --

-- object: users_insert_policy | type: POLICY --
-- DROP POLICY IF EXISTS users_insert_policy ON tenant.users CASCADE;
CREATE POLICY users_insert_policy ON tenant.users
	AS PERMISSIVE
	FOR INSERT
	TO fun_fundament_api
	WITH CHECK (true);
-- ddl-end --

-- object: users_authn_api_policy | type: POLICY --
-- DROP POLICY IF EXISTS users_authn_api_policy ON tenant.users CASCADE;
CREATE POLICY users_authn_api_policy ON tenant.users
	AS PERMISSIVE
	FOR ALL
	TO fun_authn_api
	USING (true);
-- ddl-end --

-- object: organizations_users_uq_user | type: INDEX --
-- DROP INDEX IF EXISTS tenant.organizations_users_uq_user CASCADE;
CREATE UNIQUE INDEX organizations_users_uq_user ON tenant.organizations_users
USING btree
(
	organization_id,
	user_id
)
WHERE (deleted IS NULL AND status NOT IN ('declined', 'revoked'));
-- ddl-end --

-- object: organizations_users_cluster_worker_policy | type: POLICY --
-- DROP POLICY IF EXISTS organizations_users_cluster_worker_policy ON tenant.organizations_users CASCADE;
CREATE POLICY organizations_users_cluster_worker_policy ON tenant.organizations_users
	AS PERMISSIVE
	FOR SELECT
	TO fun_cluster_worker
	USING (true);
-- ddl-end --

-- object: project_members_cluster_worker_policy | type: POLICY --
-- DROP POLICY IF EXISTS project_members_cluster_worker_policy ON tenant.project_members CASCADE;
CREATE POLICY project_members_cluster_worker_policy ON tenant.project_members
	AS PERMISSIVE
	FOR SELECT
	TO fun_cluster_worker
	USING (true);
-- ddl-end --

-- object: users_cluster_worker_policy | type: POLICY --
-- DROP POLICY IF EXISTS users_cluster_worker_policy ON tenant.users CASCADE;
CREATE POLICY users_cluster_worker_policy ON tenant.users
	AS PERMISSIVE
	FOR SELECT
	TO fun_cluster_worker
	USING (true);
-- ddl-end --

-- object: cluster_outbox_organization_user | type: TRIGGER --
-- DROP TRIGGER IF EXISTS cluster_outbox_organization_user ON tenant.organizations_users CASCADE;
CREATE OR REPLACE TRIGGER cluster_outbox_organization_user
	AFTER INSERT OR UPDATE
	ON tenant.organizations_users
	FOR EACH ROW
	EXECUTE PROCEDURE tenant.cluster_outbox_organization_user_trigger();
-- ddl-end --

-- object: remove_project_memberships | type: TRIGGER --
-- DROP TRIGGER IF EXISTS remove_project_memberships ON tenant.organizations_users CASCADE;
CREATE OR REPLACE TRIGGER remove_project_memberships
	AFTER UPDATE
	ON tenant.organizations_users
	FOR EACH ROW
	EXECUTE PROCEDURE tenant.organizations_users_tr_remove_project_memberships();
-- ddl-end --

-- object: cluster_outbox_project_member | type: TRIGGER --
-- DROP TRIGGER IF EXISTS cluster_outbox_project_member ON tenant.project_members CASCADE;
CREATE OR REPLACE TRIGGER cluster_outbox_project_member
	AFTER INSERT OR UPDATE
	ON tenant.project_members
	FOR EACH ROW
	EXECUTE PROCEDURE tenant.cluster_outbox_project_member_trigger();
-- ddl-end --

-- object: plugin_image_analysis_enqueue | type: TRIGGER --
-- DROP TRIGGER IF EXISTS plugin_image_analysis_enqueue ON appstore.submissions CASCADE;
CREATE OR REPLACE TRIGGER plugin_image_analysis_enqueue
	AFTER INSERT 
	ON appstore.submissions
	FOR EACH ROW
	EXECUTE PROCEDURE appstore.plugin_image_analysis_enqueue();
-- ddl-end --

-- object: tenant.idempotency_keys | type: TABLE --
-- DROP TABLE IF EXISTS tenant.idempotency_keys CASCADE;
CREATE TABLE tenant.idempotency_keys (
	id uuid NOT NULL DEFAULT uuidv7(),
	idempotency_key uuid NOT NULL,
	user_id uuid NOT NULL,
	project_id uuid,
	project_member_id uuid,
	cluster_id uuid,
	node_pool_id uuid,
	namespace_id uuid,
	api_key_id uuid,
	organization_user_id uuid,
	procedure text NOT NULL,
	request_hash bytea NOT NULL,
	response_bytes bytea,
	created timestamptz NOT NULL DEFAULT now(),
	expires timestamptz NOT NULL,
	CONSTRAINT idempotency_keys_pk PRIMARY KEY (id),
	CONSTRAINT idempotency_keys_uq_key_user UNIQUE (idempotency_key,user_id),
	CONSTRAINT idempotency_keys_ck_single_fk CHECK (num_nonnulls(
	project_id,
	project_member_id,
	cluster_id,
	node_pool_id,
	namespace_id,
	api_key_id,
	organization_user_id
) <= 1)
);
-- ddl-end --
ALTER TABLE tenant.idempotency_keys OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE tenant.idempotency_keys ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: idempotency_keys_idx_expires | type: INDEX --
-- DROP INDEX IF EXISTS tenant.idempotency_keys_idx_expires CASCADE;
CREATE INDEX idempotency_keys_idx_expires ON tenant.idempotency_keys
USING btree
(
	expires
);
-- ddl-end --

-- object: idempotency_keys_fundament_api_policy | type: POLICY --
-- DROP POLICY IF EXISTS idempotency_keys_fundament_api_policy ON tenant.idempotency_keys CASCADE;
CREATE POLICY idempotency_keys_fundament_api_policy ON tenant.idempotency_keys
	AS PERMISSIVE
	FOR ALL
	TO fun_fundament_api
	USING (user_id = authn.current_user_id());
-- ddl-end --

-- object: idempotency_keys_cleanup_policy | type: POLICY --
-- DROP POLICY IF EXISTS idempotency_keys_cleanup_policy ON tenant.idempotency_keys CASCADE;
CREATE POLICY idempotency_keys_cleanup_policy ON tenant.idempotency_keys
	AS PERMISSIVE
	FOR DELETE
	TO fun_fundament_api
	USING (expires < now());
-- ddl-end --

-- object: dcim.sites | type: TABLE --
-- DROP TABLE IF EXISTS dcim.sites CASCADE;
CREATE TABLE dcim.sites (
	id uuid NOT NULL DEFAULT uuidv7(),
	name text NOT NULL,
	address text,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT sites_pk PRIMARY KEY (id),
	CONSTRAINT sites_uq_name UNIQUE NULLS NOT DISTINCT (name,deleted)
);
-- ddl-end --
ALTER TABLE dcim.sites OWNER TO fun_owner;
-- ddl-end --

-- object: dcim.rooms | type: TABLE --
-- DROP TABLE IF EXISTS dcim.rooms CASCADE;
CREATE TABLE dcim.rooms (
	id uuid NOT NULL DEFAULT uuidv7(),
	site_id uuid NOT NULL,
	name text NOT NULL,
	floor text,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT rooms_pk PRIMARY KEY (id),
	CONSTRAINT rooms_uq_site_name UNIQUE NULLS NOT DISTINCT (site_id,name,deleted)
);
-- ddl-end --
ALTER TABLE dcim.rooms OWNER TO fun_owner;
-- ddl-end --

-- object: dcim.rack_rows | type: TABLE --
-- DROP TABLE IF EXISTS dcim.rack_rows CASCADE;
CREATE TABLE dcim.rack_rows (
	id uuid NOT NULL DEFAULT uuidv7(),
	room_id uuid NOT NULL,
	name text NOT NULL,
	position_x double precision,
	position_y double precision,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT rack_rows_pk PRIMARY KEY (id),
	CONSTRAINT rack_rows_uq_room_name UNIQUE NULLS NOT DISTINCT (room_id,name,deleted)
);
-- ddl-end --
ALTER TABLE dcim.rack_rows OWNER TO fun_owner;
-- ddl-end --

-- object: dcim.racks | type: TABLE --
-- DROP TABLE IF EXISTS dcim.racks CASCADE;
CREATE TABLE dcim.racks (
	id uuid NOT NULL DEFAULT uuidv7(),
	rack_row_id uuid NOT NULL,
	name text NOT NULL,
	total_units integer NOT NULL,
	position_in_row integer NOT NULL,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT racks_pk PRIMARY KEY (id),
	CONSTRAINT racks_uq_rack_row_name UNIQUE NULLS NOT DISTINCT (rack_row_id,name,deleted)
);
-- ddl-end --
ALTER TABLE dcim.racks OWNER TO fun_owner;
-- ddl-end --

-- object: dcim.device_catalogs | type: TABLE --
-- DROP TABLE IF EXISTS dcim.device_catalogs CASCADE;
CREATE TABLE dcim.device_catalogs (
	id uuid NOT NULL DEFAULT uuidv7(),
	manufacturer text NOT NULL,
	model text NOT NULL,
	part_number text,
	category text NOT NULL,
	form_factor text,
	rack_units integer,
	weight_kg numeric,
	power_draw_w numeric,
	specs jsonb,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT device_catalogs_pk PRIMARY KEY (id),
	CONSTRAINT device_catalogs_uq_manufacturer_model UNIQUE NULLS NOT DISTINCT (manufacturer,model,deleted),
	CONSTRAINT device_catalogs_ck_category CHECK (category IN ('server','switch','pdu','patch_panel','sfp','nic','cpu','dimm','disk','cable','adapter','power_supply','cable_manager','console_server','storage','cooling','firewall','kvm','gpu','transceiver','other'))
);
-- ddl-end --
ALTER TABLE dcim.device_catalogs OWNER TO fun_owner;
-- ddl-end --

-- object: dcim.port_definitions | type: TABLE --
-- DROP TABLE IF EXISTS dcim.port_definitions CASCADE;
CREATE TABLE dcim.port_definitions (
	id uuid NOT NULL DEFAULT uuidv7(),
	device_catalog_id uuid NOT NULL,
	name text NOT NULL,
	port_type text NOT NULL,
	media_type text,
	speed text,
	max_power_w numeric,
	direction text NOT NULL,
	ordinal integer NOT NULL,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT port_definitions_pk PRIMARY KEY (id),
	CONSTRAINT port_definitions_uq_catalog_name UNIQUE NULLS NOT DISTINCT (device_catalog_id,name,deleted),
	CONSTRAINT port_definitions_ck_port_type CHECK (port_type IN ('network','power_in','power_out','slot','bay','console')),
	CONSTRAINT port_definitions_ck_direction CHECK (direction IN ('in','out','bidir'))
);
-- ddl-end --
ALTER TABLE dcim.port_definitions OWNER TO fun_owner;
-- ddl-end --

-- object: dcim.port_compatibilities | type: TABLE --
-- DROP TABLE IF EXISTS dcim.port_compatibilities CASCADE;
CREATE TABLE dcim.port_compatibilities (
	id uuid NOT NULL DEFAULT uuidv7(),
	port_definition_id uuid NOT NULL,
	compatible_category text NOT NULL,
	compatible_catalog_id uuid,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT port_compatibilities_pk PRIMARY KEY (id),
	CONSTRAINT port_compatibilities_ck_compatible_category CHECK (compatible_category IN ('server','switch','pdu','patch_panel','sfp','nic','cpu','dimm','disk','cable','adapter','power_supply','cable_manager','console_server'))
);
-- ddl-end --
ALTER TABLE dcim.port_compatibilities OWNER TO fun_owner;
-- ddl-end --

-- object: dcim.assets | type: TABLE --
-- DROP TABLE IF EXISTS dcim.assets CASCADE;
CREATE TABLE dcim.assets (
	id uuid NOT NULL DEFAULT uuidv7(),
	device_catalog_id uuid NOT NULL,
	serial_number text,
	asset_tag text,
	purchase_date date,
	purchase_order text,
	warranty_expiry date,
	status text NOT NULL DEFAULT 'in_stock',
	notes text,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT assets_pk PRIMARY KEY (id),
	CONSTRAINT assets_uq_serial_number UNIQUE (serial_number,deleted),
	CONSTRAINT assets_uq_asset_tag UNIQUE (asset_tag,deleted),
	CONSTRAINT assets_ck_status CHECK (status IN ('in_stock','deployed','rma','decommissioned','in_transit','reserved'))
);
-- ddl-end --
ALTER TABLE dcim.assets OWNER TO fun_owner;
-- ddl-end --

-- object: dcim.asset_events | type: TABLE --
-- DROP TABLE IF EXISTS dcim.asset_events CASCADE;
CREATE TABLE dcim.asset_events (
	id uuid NOT NULL DEFAULT uuidv7(),
	asset_id uuid NOT NULL,
	event_type text NOT NULL,
	details text,
	performed_by text,
	created timestamptz NOT NULL DEFAULT now(),
	CONSTRAINT asset_events_pk PRIMARY KEY (id),
	CONSTRAINT asset_events_ck_event_type CHECK (event_type IN ('received','deployed','moved','rma_sent','rma_received','decommissioned','reserved','note'))
);
-- ddl-end --
ALTER TABLE dcim.asset_events OWNER TO fun_owner;
-- ddl-end --

-- object: dcim.logical_designs | type: TABLE --
-- DROP TABLE IF EXISTS dcim.logical_designs CASCADE;
CREATE TABLE dcim.logical_designs (
	id uuid NOT NULL DEFAULT uuidv7(),
	name text NOT NULL,
	version integer NOT NULL DEFAULT 1,
	description text,
	status text NOT NULL DEFAULT 'draft',
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT logical_designs_pk PRIMARY KEY (id),
	CONSTRAINT logical_designs_uq_name UNIQUE NULLS NOT DISTINCT (name,deleted),
	CONSTRAINT logical_designs_ck_status CHECK (status IN ('draft','active','archived'))
);
-- ddl-end --
ALTER TABLE dcim.logical_designs OWNER TO fun_owner;
-- ddl-end --

-- object: dcim.logical_devices | type: TABLE --
-- DROP TABLE IF EXISTS dcim.logical_devices CASCADE;
CREATE TABLE dcim.logical_devices (
	id uuid NOT NULL DEFAULT uuidv7(),
	logical_design_id uuid NOT NULL,
	label text NOT NULL,
	role text NOT NULL,
	device_catalog_id uuid,
	requirements text,
	notes text,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT logical_devices_pk PRIMARY KEY (id),
	CONSTRAINT logical_devices_uq_design_label UNIQUE NULLS NOT DISTINCT (logical_design_id,label,deleted),
	CONSTRAINT logical_devices_ck_role CHECK (role IN ('compute','tor','spine','core','pdu','patch_panel','storage','firewall','load_balancer','console_server','cable_manager','adapter'))
);
-- ddl-end --
ALTER TABLE dcim.logical_devices OWNER TO fun_owner;
-- ddl-end --

-- object: dcim.logical_connections | type: TABLE --
-- DROP TABLE IF EXISTS dcim.logical_connections CASCADE;
CREATE TABLE dcim.logical_connections (
	id uuid NOT NULL DEFAULT uuidv7(),
	logical_design_id uuid NOT NULL,
	a_logical_device_id uuid NOT NULL,
	a_port_role text,
	b_logical_device_id uuid NOT NULL,
	b_port_role text,
	connection_type text NOT NULL,
	requirements text,
	label text,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT logical_connections_pk PRIMARY KEY (id),
	CONSTRAINT logical_connections_ck_connection_type CHECK (connection_type IN ('network','power','console'))
);
-- ddl-end --
ALTER TABLE dcim.logical_connections OWNER TO fun_owner;
-- ddl-end --

-- object: dcim.logical_device_layouts | type: TABLE --
-- DROP TABLE IF EXISTS dcim.logical_device_layouts CASCADE;
CREATE TABLE dcim.logical_device_layouts (
	id uuid NOT NULL DEFAULT uuidv7(),
	logical_device_id uuid NOT NULL,
	position_x numeric NOT NULL,
	position_y numeric NOT NULL,
	created timestamptz NOT NULL DEFAULT now(),
	updated timestamptz NOT NULL DEFAULT now(),
	CONSTRAINT logical_device_layouts_pk PRIMARY KEY (id),
	CONSTRAINT logical_device_layouts_uq_device UNIQUE (logical_device_id)
);
-- ddl-end --
ALTER TABLE dcim.logical_device_layouts OWNER TO fun_owner;
-- ddl-end --

-- object: dcim.placements | type: TABLE --
-- DROP TABLE IF EXISTS dcim.placements CASCADE;
CREATE TABLE dcim.placements (
	id uuid NOT NULL DEFAULT uuidv7(),
	asset_id uuid NOT NULL,
	rack_id uuid,
	start_unit integer,
	slot_type text,
	parent_placement_id uuid,
	port_definition_id uuid,
	logical_device_id uuid,
	external_ref text,
	notes text,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT placements_pk PRIMARY KEY (id),
	CONSTRAINT placements_ck_slot_type CHECK (slot_type IS NULL OR slot_type IN ('unit','power','zero_u')),
	CONSTRAINT placements_ck_exclusive_arc CHECK ((rack_id IS NOT NULL AND slot_type IS NOT NULL AND parent_placement_id IS NULL AND port_definition_id IS NULL) OR (rack_id IS NULL AND start_unit IS NULL AND slot_type IS NULL AND parent_placement_id IS NOT NULL AND port_definition_id IS NOT NULL)),
	CONSTRAINT placements_ck_unit_start CHECK (slot_type != 'unit' OR start_unit IS NOT NULL)
);
-- ddl-end --
ALTER TABLE dcim.placements OWNER TO fun_owner;
-- ddl-end --

-- object: dcim.physical_connections | type: TABLE --
-- DROP TABLE IF EXISTS dcim.physical_connections CASCADE;
CREATE TABLE dcim.physical_connections (
	id uuid NOT NULL DEFAULT uuidv7(),
	a_placement_id uuid NOT NULL,
	a_port_definition_id uuid NOT NULL,
	b_placement_id uuid NOT NULL,
	b_port_definition_id uuid NOT NULL,
	cable_asset_id uuid,
	logical_connection_id uuid,
	cable_type text,
	status text,
	color text,
	label text,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT physical_connections_pk PRIMARY KEY (id),
	CONSTRAINT physical_connections_ck_cable_type CHECK (cable_type IS NULL OR cable_type IN ('cat5e','cat6','cat6a','cat7','cat8','dac','aoc','mmf','smf','power','console','usb','other')),
	CONSTRAINT physical_connections_ck_status CHECK (status IS NULL OR status IN ('to_order','ordered','ready_to_install','connected','decommissioned')),
	CONSTRAINT physical_connections_ck_color CHECK (color IS NULL OR color IN ('dark_grey','light_grey','red','green','blue','yellow','purple','orange','teal','white'))
);
-- ddl-end --
ALTER TABLE dcim.physical_connections OWNER TO fun_owner;
-- ddl-end --

-- object: dcim.notes | type: TABLE --
-- DROP TABLE IF EXISTS dcim.notes CASCADE;
CREATE TABLE dcim.notes (
	id uuid NOT NULL DEFAULT uuidv7(),
	body text NOT NULL,
	created_by_id uuid,
	device_catalog_id uuid,
	port_definition_id uuid,
	asset_id uuid,
	site_id uuid,
	room_id uuid,
	rack_row_id uuid,
	rack_id uuid,
	placement_id uuid,
	physical_connection_id uuid,
	logical_design_id uuid,
	logical_device_id uuid,
	logical_connection_id uuid,
	task_id uuid,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT notes_pk PRIMARY KEY (id),
	CONSTRAINT notes_ck_single_ref CHECK (num_nonnulls(device_catalog_id, port_definition_id, asset_id, site_id, room_id, rack_row_id, rack_id, placement_id, physical_connection_id, logical_design_id, logical_device_id, logical_connection_id, task_id) = 1)
);
-- ddl-end --
ALTER TABLE dcim.notes OWNER TO fun_owner;
-- ddl-end --

-- object: dcim.tasks | type: TABLE --
-- DROP TABLE IF EXISTS dcim.tasks CASCADE;
CREATE TABLE dcim.tasks (
	id uuid NOT NULL DEFAULT uuidv7(),
	title text NOT NULL,
	description text,
	status text NOT NULL DEFAULT 'todo',
	priority text NOT NULL DEFAULT 'none',
	assignee_id uuid,
	due_date timestamptz,
	location text,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	blocked_reason text,
	CONSTRAINT tasks_pk PRIMARY KEY (id),
	CONSTRAINT tasks_ck_status CHECK (status IN ('todo','doing','done')),
	CONSTRAINT tasks_ck_priority CHECK (priority IN ('none','low','medium','high','urgent'))
);
-- ddl-end --
ALTER TABLE dcim.tasks OWNER TO fun_owner;
-- ddl-end --

-- object: dcim.task_tags | type: TABLE --
-- DROP TABLE IF EXISTS dcim.task_tags CASCADE;
CREATE TABLE dcim.task_tags (
	task_id uuid NOT NULL,
	tag text NOT NULL,
	created timestamptz NOT NULL DEFAULT now(),
	CONSTRAINT task_tags_pk PRIMARY KEY (task_id,tag)
);
-- ddl-end --
ALTER TABLE dcim.task_tags OWNER TO fun_owner;
-- ddl-end --

-- object: task_tags_ix_tag | type: INDEX --
-- DROP INDEX IF EXISTS dcim.task_tags_ix_tag CASCADE;
CREATE INDEX task_tags_ix_tag ON dcim.task_tags
USING btree
(
	tag
);
-- ddl-end --

-- object: dcim.task_steps | type: TABLE --
-- DROP TABLE IF EXISTS dcim.task_steps CASCADE;
CREATE TABLE dcim.task_steps (
	id uuid NOT NULL DEFAULT uuidv7(),
	task_id uuid NOT NULL,
	title text NOT NULL,
	description text,
	ordinal integer NOT NULL,
	completed boolean NOT NULL DEFAULT false,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT task_steps_pk PRIMARY KEY (id)
);
-- ddl-end --
ALTER TABLE dcim.task_steps OWNER TO fun_owner;
-- ddl-end --

-- object: dcim.users | type: TABLE --
-- DROP TABLE IF EXISTS dcim.users CASCADE;
CREATE TABLE dcim.users (
	id uuid NOT NULL DEFAULT uuidv7(),
	external_ref text,
	name text NOT NULL,
	email text,
	created timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT users_pk PRIMARY KEY (id)
);
-- ddl-end --
COMMENT ON COLUMN dcim.users.external_ref IS E'Identity-provider reference this user maps onto (the IdP `sub` verbatim), the login upsert key. Null for users that exist only in DCIM and cannot sign in.';
-- ddl-end --
ALTER TABLE dcim.users OWNER TO fun_owner;
-- ddl-end --

-- object: dcim_users_uq_external_ref | type: INDEX --
-- DROP INDEX IF EXISTS dcim.dcim_users_uq_external_ref CASCADE;
CREATE UNIQUE INDEX dcim_users_uq_external_ref ON dcim.users
USING btree
(
	external_ref
)
WHERE (deleted IS NULL);
-- ddl-end --

-- object: task_steps_uq_task_ordinal | type: INDEX --
-- DROP INDEX IF EXISTS dcim.task_steps_uq_task_ordinal CASCADE;
CREATE UNIQUE INDEX task_steps_uq_task_ordinal ON dcim.task_steps
USING btree
(
	task_id,
	ordinal
)
WHERE (deleted IS NULL);
-- ddl-end --

-- object: tenant.cluster_snapshots | type: TABLE --
-- DROP TABLE IF EXISTS tenant.cluster_snapshots CASCADE;
CREATE TABLE tenant.cluster_snapshots (
	id uuid NOT NULL DEFAULT uuidv7(),
	cluster_id uuid NOT NULL,
	observed timestamptz,
	nodes integer NOT NULL DEFAULT 0,
	nodes_ready integer NOT NULL DEFAULT 0,
	pods integer NOT NULL DEFAULT 0,
	pod_allocatable integer NOT NULL DEFAULT 0,
	cpu_allocatable_m bigint NOT NULL DEFAULT 0,
	memory_allocatable_mi bigint NOT NULL DEFAULT 0,
	last_error text,
	last_error_at timestamptz,
	created timestamptz NOT NULL DEFAULT now(),
	CONSTRAINT cluster_snapshots_pk PRIMARY KEY (id),
	CONSTRAINT cluster_snapshots_uq_cluster UNIQUE (cluster_id),
	CONSTRAINT cluster_snapshots_ck_counts CHECK (nodes >= 0 AND nodes_ready >= 0 AND nodes_ready <= nodes AND pods >= 0 AND pod_allocatable >= 0 AND cpu_allocatable_m >= 0 AND memory_allocatable_mi >= 0),
	CONSTRAINT cluster_snapshots_ck_last_error CHECK ((last_error IS NULL) = (last_error_at IS NULL))
);
-- ddl-end --
ALTER TABLE tenant.cluster_snapshots OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE tenant.cluster_snapshots ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: tenant.node_pool_snapshots | type: TABLE --
-- DROP TABLE IF EXISTS tenant.node_pool_snapshots CASCADE;
CREATE TABLE tenant.node_pool_snapshots (
	id uuid NOT NULL DEFAULT uuidv7(),
	node_pool_id uuid NOT NULL,
	observed timestamptz NOT NULL,
	nodes integer NOT NULL,
	nodes_ready integer NOT NULL,
	created timestamptz NOT NULL DEFAULT now(),
	CONSTRAINT node_pool_snapshots_pk PRIMARY KEY (id),
	CONSTRAINT node_pool_snapshots_uq_node_pool UNIQUE (node_pool_id),
	CONSTRAINT node_pool_snapshots_ck_counts CHECK (nodes >= 0 AND nodes_ready >= 0 AND nodes_ready <= nodes)
);
-- ddl-end --
ALTER TABLE tenant.node_pool_snapshots OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE tenant.node_pool_snapshots ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: tenant.namespace_snapshots | type: TABLE --
-- DROP TABLE IF EXISTS tenant.namespace_snapshots CASCADE;
CREATE TABLE tenant.namespace_snapshots (
	id uuid NOT NULL DEFAULT uuidv7(),
	namespace_id uuid NOT NULL,
	observed timestamptz NOT NULL,
	pods integer NOT NULL,
	created timestamptz NOT NULL DEFAULT now(),
	CONSTRAINT namespace_snapshots_pk PRIMARY KEY (id),
	CONSTRAINT namespace_snapshots_uq_namespace UNIQUE (namespace_id),
	CONSTRAINT namespace_snapshots_ck_pods CHECK (pods >= 0)
);
-- ddl-end --
ALTER TABLE tenant.namespace_snapshots OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE tenant.namespace_snapshots ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: tenant.gardener_shoots | type: TABLE --
-- DROP TABLE IF EXISTS tenant.gardener_shoots CASCADE;
CREATE TABLE tenant.gardener_shoots (
	id uuid NOT NULL DEFAULT uuidv7(),
	shoot_uid text NOT NULL,
	shoot_name text NOT NULL,
	shoot_namespace text NOT NULL,
	cluster_id uuid NOT NULL,
	kubernetes_version text NOT NULL,
	region text NOT NULL,
	shoot_created timestamptz NOT NULL,
	first_seen timestamptz NOT NULL DEFAULT now(),
	last_seen timestamptz NOT NULL DEFAULT now(),
	deleted timestamptz,
	CONSTRAINT gardener_shoots_pk PRIMARY KEY (id),
	CONSTRAINT gardener_shoots_uq_shoot_uid UNIQUE NULLS NOT DISTINCT (shoot_uid,deleted)
);
-- ddl-end --
ALTER TABLE tenant.gardener_shoots OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE tenant.gardener_shoots ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: gardener_shoots_idx_cluster_id | type: INDEX --
-- DROP INDEX IF EXISTS tenant.gardener_shoots_idx_cluster_id CASCADE;
CREATE INDEX gardener_shoots_idx_cluster_id ON tenant.gardener_shoots
USING btree
(
	cluster_id
)
WHERE (deleted IS NULL);
-- ddl-end --

-- object: tenant.drift_findings | type: TABLE --
-- DROP TABLE IF EXISTS tenant.drift_findings CASCADE;
CREATE TABLE tenant.drift_findings (
	id uuid NOT NULL DEFAULT uuidv7(),
	kind text NOT NULL,
	cluster_id uuid,
	shoot_uid text,
	shoot_name text,
	shoot_namespace text,
	expected text,
	observed text,
	first_detected timestamptz NOT NULL DEFAULT now(),
	last_detected timestamptz NOT NULL DEFAULT now(),
	resolved timestamptz,
	CONSTRAINT drift_findings_pk PRIMARY KEY (id),
	CONSTRAINT drift_findings_uq_subject UNIQUE NULLS NOT DISTINCT (kind,cluster_id,shoot_uid,resolved),
	CONSTRAINT drift_findings_ck_kind CHECK (kind IN ('shoot_without_cluster', 'shoot_of_deleted_cluster', 'cluster_without_shoot', 'kubernetes_version_mismatch', 'shoot_invalid_cluster_id')),
	CONSTRAINT drift_findings_ck_subject CHECK (cluster_id IS NOT NULL OR shoot_uid IS NOT NULL)
);
-- ddl-end --
COMMENT ON TABLE tenant.drift_findings IS E'Disagreements between the database and Gardener that cluster-worker''s reconcile loop observed (FUN-23). A finding stays open while every pass sees it and is resolved, never deleted, by the first pass that does not.';
-- ddl-end --
COMMENT ON COLUMN tenant.drift_findings.cluster_id IS E'The cluster the finding is about, or the id a shoot''s label names. NULL for a shoot whose label is no id.';
-- ddl-end --
COMMENT ON COLUMN tenant.drift_findings.shoot_uid IS E'The shoot the finding is about. NULL when the cluster has no shoot.';
-- ddl-end --
COMMENT ON COLUMN tenant.drift_findings.expected IS E'What the database holds, where the kind compares a value: the cluster''s Kubernetes version.';
-- ddl-end --
COMMENT ON COLUMN tenant.drift_findings.observed IS E'What Gardener holds, where the kind compares a value: the shoot''s Kubernetes version, or its cluster-id label.';
-- ddl-end --
ALTER TABLE tenant.drift_findings OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE tenant.drift_findings ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: drift_findings_idx_open | type: INDEX --
-- DROP INDEX IF EXISTS tenant.drift_findings_idx_open CASCADE;
CREATE INDEX drift_findings_idx_open ON tenant.drift_findings
USING btree
(
	kind,
	first_detected,
	id
)
WHERE (resolved IS NULL);
-- ddl-end --

-- object: tenant.worker_heartbeats | type: TABLE --
-- DROP TABLE IF EXISTS tenant.worker_heartbeats CASCADE;
CREATE TABLE tenant.worker_heartbeats (
	id uuid NOT NULL DEFAULT uuidv7(),
	worker text NOT NULL,
	interval_seconds integer NOT NULL,
	last_pass timestamptz NOT NULL,
	created timestamptz NOT NULL DEFAULT now(),
	CONSTRAINT worker_heartbeats_pk PRIMARY KEY (id),
	CONSTRAINT worker_heartbeats_uq_worker UNIQUE (worker),
	CONSTRAINT worker_heartbeats_ck_worker CHECK (worker IN ('reconcile', 'inventory')),
	CONSTRAINT worker_heartbeats_ck_interval_seconds CHECK (interval_seconds > 0)
);
-- ddl-end --
COMMENT ON TABLE tenant.worker_heartbeats IS E'When each of cluster-worker''s periodic loops last ran a pass, and how often it runs (FUN-23). Reconcile records a pass once it is done; inventory records one once it has queued every ready cluster, before they are collected. Readers judge the freshness of what a loop records from here.';
-- ddl-end --
ALTER TABLE tenant.worker_heartbeats OWNER TO fun_owner;
-- ddl-end --
ALTER TABLE tenant.worker_heartbeats ENABLE ROW LEVEL SECURITY;
-- ddl-end --

-- object: cluster_snapshots_cluster_worker_policy | type: POLICY --
-- DROP POLICY IF EXISTS cluster_snapshots_cluster_worker_policy ON tenant.cluster_snapshots CASCADE;
CREATE POLICY cluster_snapshots_cluster_worker_policy ON tenant.cluster_snapshots
	AS PERMISSIVE
	FOR ALL
	TO fun_cluster_worker
	USING (true);
-- ddl-end --

-- object: node_pool_snapshots_cluster_worker_policy | type: POLICY --
-- DROP POLICY IF EXISTS node_pool_snapshots_cluster_worker_policy ON tenant.node_pool_snapshots CASCADE;
CREATE POLICY node_pool_snapshots_cluster_worker_policy ON tenant.node_pool_snapshots
	AS PERMISSIVE
	FOR ALL
	TO fun_cluster_worker
	USING (true);
-- ddl-end --

-- object: namespace_snapshots_cluster_worker_policy | type: POLICY --
-- DROP POLICY IF EXISTS namespace_snapshots_cluster_worker_policy ON tenant.namespace_snapshots CASCADE;
CREATE POLICY namespace_snapshots_cluster_worker_policy ON tenant.namespace_snapshots
	AS PERMISSIVE
	FOR ALL
	TO fun_cluster_worker
	USING (true);
-- ddl-end --

-- object: gardener_shoots_cluster_worker_policy | type: POLICY --
-- DROP POLICY IF EXISTS gardener_shoots_cluster_worker_policy ON tenant.gardener_shoots CASCADE;
CREATE POLICY gardener_shoots_cluster_worker_policy ON tenant.gardener_shoots
	AS PERMISSIVE
	FOR ALL
	TO fun_cluster_worker
	USING (true);
-- ddl-end --

-- object: organizations_select_platform_admin | type: POLICY --
-- DROP POLICY IF EXISTS organizations_select_platform_admin ON tenant.organizations CASCADE;
CREATE POLICY organizations_select_platform_admin ON tenant.organizations
	AS PERMISSIVE
	FOR SELECT
	TO fun_platform_admin_api
	USING (true);
-- ddl-end --

-- object: clusters_select_platform_admin | type: POLICY --
-- DROP POLICY IF EXISTS clusters_select_platform_admin ON tenant.clusters CASCADE;
CREATE POLICY clusters_select_platform_admin ON tenant.clusters
	AS PERMISSIVE
	FOR SELECT
	TO fun_platform_admin_api
	USING (true);
-- ddl-end --

-- object: node_pools_select_platform_admin | type: POLICY --
-- DROP POLICY IF EXISTS node_pools_select_platform_admin ON tenant.node_pools CASCADE;
CREATE POLICY node_pools_select_platform_admin ON tenant.node_pools
	AS PERMISSIVE
	FOR SELECT
	TO fun_platform_admin_api
	USING (true);
-- ddl-end --

-- object: projects_select_platform_admin | type: POLICY --
-- DROP POLICY IF EXISTS projects_select_platform_admin ON tenant.projects CASCADE;
CREATE POLICY projects_select_platform_admin ON tenant.projects
	AS PERMISSIVE
	FOR SELECT
	TO fun_platform_admin_api
	USING (true);
-- ddl-end --

-- object: namespaces_select_platform_admin | type: POLICY --
-- DROP POLICY IF EXISTS namespaces_select_platform_admin ON tenant.namespaces CASCADE;
CREATE POLICY namespaces_select_platform_admin ON tenant.namespaces
	AS PERMISSIVE
	FOR SELECT
	TO fun_platform_admin_api
	USING (true);
-- ddl-end --

-- object: cluster_snapshots_select_platform_admin | type: POLICY --
-- DROP POLICY IF EXISTS cluster_snapshots_select_platform_admin ON tenant.cluster_snapshots CASCADE;
CREATE POLICY cluster_snapshots_select_platform_admin ON tenant.cluster_snapshots
	AS PERMISSIVE
	FOR SELECT
	TO fun_platform_admin_api
	USING (true);
-- ddl-end --

-- object: node_pool_snapshots_select_platform_admin | type: POLICY --
-- DROP POLICY IF EXISTS node_pool_snapshots_select_platform_admin ON tenant.node_pool_snapshots CASCADE;
CREATE POLICY node_pool_snapshots_select_platform_admin ON tenant.node_pool_snapshots
	AS PERMISSIVE
	FOR SELECT
	TO fun_platform_admin_api
	USING (true);
-- ddl-end --

-- object: node_pool_snapshots_select_organization | type: POLICY --
-- DROP POLICY IF EXISTS node_pool_snapshots_select_organization ON tenant.node_pool_snapshots CASCADE;
CREATE POLICY node_pool_snapshots_select_organization ON tenant.node_pool_snapshots
	AS PERMISSIVE
	FOR SELECT
	TO fun_fundament_api
	USING (EXISTS (SELECT 1 FROM tenant.node_pools WHERE tenant.node_pools.id = tenant.node_pool_snapshots.node_pool_id AND authn.is_cluster_in_organization(tenant.node_pools.cluster_id)));
-- ddl-end --

-- object: namespace_snapshots_select_platform_admin | type: POLICY --
-- DROP POLICY IF EXISTS namespace_snapshots_select_platform_admin ON tenant.namespace_snapshots CASCADE;
CREATE POLICY namespace_snapshots_select_platform_admin ON tenant.namespace_snapshots
	AS PERMISSIVE
	FOR SELECT
	TO fun_platform_admin_api
	USING (true);
-- ddl-end --

-- object: gardener_shoots_select_platform_admin | type: POLICY --
-- DROP POLICY IF EXISTS gardener_shoots_select_platform_admin ON tenant.gardener_shoots CASCADE;
CREATE POLICY gardener_shoots_select_platform_admin ON tenant.gardener_shoots
	AS PERMISSIVE
	FOR SELECT
	TO fun_platform_admin_api
	USING (true);
-- ddl-end --

-- object: drift_findings_cluster_worker_policy | type: POLICY --
-- DROP POLICY IF EXISTS drift_findings_cluster_worker_policy ON tenant.drift_findings CASCADE;
CREATE POLICY drift_findings_cluster_worker_policy ON tenant.drift_findings
	AS PERMISSIVE
	FOR ALL
	TO fun_cluster_worker
	USING (true);
-- ddl-end --

-- object: drift_findings_select_platform_admin | type: POLICY --
-- DROP POLICY IF EXISTS drift_findings_select_platform_admin ON tenant.drift_findings CASCADE;
CREATE POLICY drift_findings_select_platform_admin ON tenant.drift_findings
	AS PERMISSIVE
	FOR SELECT
	TO fun_platform_admin_api
	USING (true);
-- ddl-end --

-- object: worker_heartbeats_cluster_worker_policy | type: POLICY --
-- DROP POLICY IF EXISTS worker_heartbeats_cluster_worker_policy ON tenant.worker_heartbeats CASCADE;
CREATE POLICY worker_heartbeats_cluster_worker_policy ON tenant.worker_heartbeats
	AS PERMISSIVE
	FOR ALL
	TO fun_cluster_worker
	USING (true);
-- ddl-end --

-- object: worker_heartbeats_select_platform_admin | type: POLICY --
-- DROP POLICY IF EXISTS worker_heartbeats_select_platform_admin ON tenant.worker_heartbeats CASCADE;
CREATE POLICY worker_heartbeats_select_platform_admin ON tenant.worker_heartbeats
	AS PERMISSIVE
	FOR SELECT
	TO fun_platform_admin_api
	USING (true);
-- ddl-end --

-- object: tenant.system_organization_id | type: FUNCTION --
-- DROP FUNCTION IF EXISTS tenant.system_organization_id() CASCADE;
CREATE OR REPLACE FUNCTION tenant.system_organization_id ()
	RETURNS uuid
	LANGUAGE sql
	IMMUTABLE 
	CALLED ON NULL INPUT
	SECURITY INVOKER
	PARALLEL SAFE
	COST 1
	AS 
$function$
-- The seeded system organization (db/seed/0100-system-org.sql) owns the
-- first-party plugins and is no tenant. Every cross-organization read leaves
-- it out through here rather than repeating the literal.
SELECT '019b4000-0000-7000-8000-000000000000'::uuid
$function$;
-- ddl-end --
ALTER FUNCTION tenant.system_organization_id() OWNER TO fun_owner;
-- ddl-end --

-- object: tenant.platform_overview | type: FUNCTION --
-- DROP FUNCTION IF EXISTS tenant.platform_overview() CASCADE;
CREATE OR REPLACE FUNCTION tenant.platform_overview ()
	RETURNS TABLE (organization_name text, organization_alias text, clusters bigint, projects bigint, namespaces bigint)
	LANGUAGE plpgsql
	STABLE 
	CALLED ON NULL INPUT
	SECURITY DEFINER
	PARALLEL SAFE
	COST 100
	SET search_path = pg_catalog, pg_temp
	AS 
$function$
-- The public platform page (FUN-23) reads through here only: its role has no
-- table grants, so names and counts are all it can ever see. Counts follow the
-- chain organization -> cluster -> project -> namespace with every level live.
-- Every live organization is counted, the system organization never. Only an
-- organization that set listed_publicly is named: for every other one the name
-- and alias are NULL. The rows are ordered by size, so their order says no
-- more about who is unnamed than the counts already do.
-- plpgsql, not sql: a sql body is checked at CREATE, and trek's diff creates
-- functions before the columns they read, so a sql body here cannot migrate.
BEGIN
RETURN QUERY
SELECT
    CASE WHEN tenant.organizations.listed_publicly THEN tenant.organizations.name END,
    CASE WHEN tenant.organizations.listed_publicly THEN tenant.organizations.alias END,
    count(DISTINCT tenant.clusters.id),
    count(DISTINCT tenant.projects.id),
    count(DISTINCT tenant.namespaces.id)
FROM tenant.organizations
LEFT JOIN tenant.clusters
    ON tenant.clusters.organization_id = tenant.organizations.id
    AND tenant.clusters.deleted IS NULL
LEFT JOIN tenant.projects
    ON tenant.projects.cluster_id = tenant.clusters.id
    AND tenant.projects.deleted IS NULL
LEFT JOIN tenant.namespaces
    ON tenant.namespaces.project_id = tenant.projects.id
    AND tenant.namespaces.deleted IS NULL
WHERE tenant.organizations.deleted IS NULL
    AND tenant.organizations.id <> tenant.system_organization_id()
GROUP BY tenant.organizations.id, tenant.organizations.name, tenant.organizations.alias, tenant.organizations.listed_publicly
-- By position: the output columns share their names with the OUT parameters.
-- Unnamed rows with equal counts are indistinguishable, so how they tie
-- reveals nothing.
ORDER BY 3 DESC, 4 DESC, 5 DESC, 2 NULLS LAST, 1 NULLS LAST;
END;
$function$;
-- ddl-end --
ALTER FUNCTION tenant.platform_overview() OWNER TO fun_owner;
-- ddl-end --

-- object: tenant.cluster_sync_state | type: VIEW --
-- DROP VIEW IF EXISTS tenant.cluster_sync_state CASCADE;
CREATE OR REPLACE VIEW tenant.cluster_sync_state
AS 
SELECT DISTINCT ON (tenant.cluster_outbox.cluster_id)
    tenant.cluster_outbox.cluster_id,
    tenant.cluster_outbox.event AS outbox_event,
    tenant.cluster_outbox.status AS outbox_status,
    tenant.cluster_outbox.retries AS outbox_retries,
    tenant.cluster_outbox.status_info AS outbox_error,
    tenant.cluster_outbox.id AS outbox_id
FROM tenant.cluster_outbox
WHERE tenant.cluster_outbox.cluster_id IS NOT NULL
  AND tenant.cluster_outbox.event IN ('created', 'updated', 'deleted', 'reconcile')
ORDER BY cluster_id, outbox_id DESC;
-- ddl-end --
ALTER VIEW tenant.cluster_sync_state OWNER TO fun_fundament_api;
-- ddl-end --

-- object: tenant.node_pool_sync_state | type: VIEW --
-- DROP VIEW IF EXISTS tenant.node_pool_sync_state CASCADE;
CREATE OR REPLACE VIEW tenant.node_pool_sync_state
AS 
SELECT DISTINCT ON (tenant.cluster_outbox.node_pool_id)
    tenant.cluster_outbox.node_pool_id,
    tenant.cluster_outbox.status AS outbox_status,
    tenant.cluster_outbox.retries AS outbox_retries,
    tenant.cluster_outbox.status_info AS outbox_error,
    tenant.cluster_outbox.id AS outbox_id
FROM tenant.cluster_outbox
WHERE tenant.cluster_outbox.node_pool_id IS NOT NULL
ORDER BY node_pool_id, outbox_id DESC;
-- ddl-end --
ALTER VIEW tenant.node_pool_sync_state OWNER TO fun_fundament_api;
-- ddl-end --

-- object: projects_fk_cluster | type: CONSTRAINT --
-- ALTER TABLE tenant.projects DROP CONSTRAINT IF EXISTS projects_fk_cluster CASCADE;
ALTER TABLE tenant.projects ADD CONSTRAINT projects_fk_cluster FOREIGN KEY (cluster_id)
REFERENCES tenant.clusters (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: namespaces_fk_project | type: CONSTRAINT --
-- ALTER TABLE tenant.namespaces DROP CONSTRAINT IF EXISTS namespaces_fk_project CASCADE;
ALTER TABLE tenant.namespaces ADD CONSTRAINT namespaces_fk_project FOREIGN KEY (project_id)
REFERENCES tenant.projects (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: api_keys_fk_organization | type: CONSTRAINT --
-- ALTER TABLE authn.api_keys DROP CONSTRAINT IF EXISTS api_keys_fk_organization CASCADE;
ALTER TABLE authn.api_keys ADD CONSTRAINT api_keys_fk_organization FOREIGN KEY (organization_id)
REFERENCES tenant.organizations (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: api_keys_fk_user | type: CONSTRAINT --
-- ALTER TABLE authn.api_keys DROP CONSTRAINT IF EXISTS api_keys_fk_user CASCADE;
ALTER TABLE authn.api_keys ADD CONSTRAINT api_keys_fk_user FOREIGN KEY (user_id)
REFERENCES tenant.users (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: region_kubernetes_versions_fk_region | type: CONSTRAINT --
-- ALTER TABLE catalog.region_kubernetes_versions DROP CONSTRAINT IF EXISTS region_kubernetes_versions_fk_region CASCADE;
ALTER TABLE catalog.region_kubernetes_versions ADD CONSTRAINT region_kubernetes_versions_fk_region FOREIGN KEY (region_id)
REFERENCES catalog.regions (id) MATCH SIMPLE
ON DELETE RESTRICT ON UPDATE CASCADE;
-- ddl-end --

-- object: region_kubernetes_versions_fk_version | type: CONSTRAINT --
-- ALTER TABLE catalog.region_kubernetes_versions DROP CONSTRAINT IF EXISTS region_kubernetes_versions_fk_version CASCADE;
ALTER TABLE catalog.region_kubernetes_versions ADD CONSTRAINT region_kubernetes_versions_fk_version FOREIGN KEY (kubernetes_version_id)
REFERENCES catalog.kubernetes_versions (id) MATCH SIMPLE
ON DELETE RESTRICT ON UPDATE CASCADE;
-- ddl-end --

-- object: region_machine_types_fk_region | type: CONSTRAINT --
-- ALTER TABLE catalog.region_machine_types DROP CONSTRAINT IF EXISTS region_machine_types_fk_region CASCADE;
ALTER TABLE catalog.region_machine_types ADD CONSTRAINT region_machine_types_fk_region FOREIGN KEY (region_id)
REFERENCES catalog.regions (id) MATCH SIMPLE
ON DELETE RESTRICT ON UPDATE CASCADE;
-- ddl-end --

-- object: region_machine_types_fk_machine_type | type: CONSTRAINT --
-- ALTER TABLE catalog.region_machine_types DROP CONSTRAINT IF EXISTS region_machine_types_fk_machine_type CASCADE;
ALTER TABLE catalog.region_machine_types ADD CONSTRAINT region_machine_types_fk_machine_type FOREIGN KEY (machine_type_id)
REFERENCES catalog.machine_types (id) MATCH SIMPLE
ON DELETE RESTRICT ON UPDATE CASCADE;
-- ddl-end --

-- object: organization_machine_quotas_fk_organization | type: CONSTRAINT --
-- ALTER TABLE tenant.organization_machine_quotas DROP CONSTRAINT IF EXISTS organization_machine_quotas_fk_organization CASCADE;
ALTER TABLE tenant.organization_machine_quotas ADD CONSTRAINT organization_machine_quotas_fk_organization FOREIGN KEY (organization_id)
REFERENCES tenant.organizations (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: organization_machine_quotas_fk_region_machine_type | type: CONSTRAINT --
-- ALTER TABLE tenant.organization_machine_quotas DROP CONSTRAINT IF EXISTS organization_machine_quotas_fk_region_machine_type CASCADE;
ALTER TABLE tenant.organization_machine_quotas ADD CONSTRAINT organization_machine_quotas_fk_region_machine_type FOREIGN KEY (region_machine_type_id)
REFERENCES catalog.region_machine_types (id) MATCH SIMPLE
ON DELETE RESTRICT ON UPDATE CASCADE;
-- ddl-end --

-- object: clusters_fk_region_version | type: CONSTRAINT --
-- ALTER TABLE tenant.clusters DROP CONSTRAINT IF EXISTS clusters_fk_region_version CASCADE;
ALTER TABLE tenant.clusters ADD CONSTRAINT clusters_fk_region_version FOREIGN KEY (region_id,kubernetes_version_id)
REFERENCES catalog.region_kubernetes_versions (region_id,kubernetes_version_id) MATCH SIMPLE
ON DELETE RESTRICT ON UPDATE CASCADE;
-- ddl-end --

-- object: clusters_fk_organization | type: CONSTRAINT --
-- ALTER TABLE tenant.clusters DROP CONSTRAINT IF EXISTS clusters_fk_organization CASCADE;
ALTER TABLE tenant.clusters ADD CONSTRAINT clusters_fk_organization FOREIGN KEY (organization_id)
REFERENCES tenant.organizations (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: node_pools_fk_region_machine_type | type: CONSTRAINT --
-- ALTER TABLE tenant.node_pools DROP CONSTRAINT IF EXISTS node_pools_fk_region_machine_type CASCADE;
ALTER TABLE tenant.node_pools ADD CONSTRAINT node_pools_fk_region_machine_type FOREIGN KEY (region_machine_type_id)
REFERENCES catalog.region_machine_types (id) MATCH SIMPLE
ON DELETE RESTRICT ON UPDATE CASCADE;
-- ddl-end --

-- object: node_pools_fk_cluster | type: CONSTRAINT --
-- ALTER TABLE tenant.node_pools DROP CONSTRAINT IF EXISTS node_pools_fk_cluster CASCADE;
ALTER TABLE tenant.node_pools ADD CONSTRAINT node_pools_fk_cluster FOREIGN KEY (cluster_id)
REFERENCES tenant.clusters (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: plugins_fk_organization | type: CONSTRAINT --
-- ALTER TABLE appstore.plugins DROP CONSTRAINT IF EXISTS plugins_fk_organization CASCADE;
ALTER TABLE appstore.plugins ADD CONSTRAINT plugins_fk_organization FOREIGN KEY (organization_id)
REFERENCES tenant.organizations (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: plugin_definitions_fk_plugin | type: CONSTRAINT --
-- ALTER TABLE appstore.plugin_definitions DROP CONSTRAINT IF EXISTS plugin_definitions_fk_plugin CASCADE;
ALTER TABLE appstore.plugin_definitions ADD CONSTRAINT plugin_definitions_fk_plugin FOREIGN KEY (plugin_id)
REFERENCES appstore.plugins (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: plugin_labels_fk_plugin | type: CONSTRAINT --
-- ALTER TABLE appstore.plugin_labels DROP CONSTRAINT IF EXISTS plugin_labels_fk_plugin CASCADE;
ALTER TABLE appstore.plugin_labels ADD CONSTRAINT plugin_labels_fk_plugin FOREIGN KEY (plugin_id)
REFERENCES appstore.plugins (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: plugin_features_fk_plugin | type: CONSTRAINT --
-- ALTER TABLE appstore.plugin_features DROP CONSTRAINT IF EXISTS plugin_features_fk_plugin CASCADE;
ALTER TABLE appstore.plugin_features ADD CONSTRAINT plugin_features_fk_plugin FOREIGN KEY (plugin_id)
REFERENCES appstore.plugins (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: submissions_fk_submitter_user | type: CONSTRAINT --
-- ALTER TABLE appstore.submissions DROP CONSTRAINT IF EXISTS submissions_fk_submitter_user CASCADE;
ALTER TABLE appstore.submissions ADD CONSTRAINT submissions_fk_submitter_user FOREIGN KEY (submitter_user_id)
REFERENCES tenant.users (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: submissions_fk_plugin_definition | type: CONSTRAINT --
-- ALTER TABLE appstore.submissions DROP CONSTRAINT IF EXISTS submissions_fk_plugin_definition CASCADE;
ALTER TABLE appstore.submissions ADD CONSTRAINT submissions_fk_plugin_definition FOREIGN KEY (plugin_definition_id)
REFERENCES appstore.plugin_definitions (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: plugin_image_analyses_fk_plugin_definition | type: CONSTRAINT --
-- ALTER TABLE appstore.plugin_image_analyses DROP CONSTRAINT IF EXISTS plugin_image_analyses_fk_plugin_definition CASCADE;
ALTER TABLE appstore.plugin_image_analyses ADD CONSTRAINT plugin_image_analyses_fk_plugin_definition FOREIGN KEY (plugin_definition_id)
REFERENCES appstore.plugin_definitions (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: plugin_allowed_organizations_fk_plugin | type: CONSTRAINT --
-- ALTER TABLE appstore.plugin_allowed_organizations DROP CONSTRAINT IF EXISTS plugin_allowed_organizations_fk_plugin CASCADE;
ALTER TABLE appstore.plugin_allowed_organizations ADD CONSTRAINT plugin_allowed_organizations_fk_plugin FOREIGN KEY (plugin_id)
REFERENCES appstore.plugins (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: plugin_allowed_organizations_fk_organization | type: CONSTRAINT --
-- ALTER TABLE appstore.plugin_allowed_organizations DROP CONSTRAINT IF EXISTS plugin_allowed_organizations_fk_organization CASCADE;
ALTER TABLE appstore.plugin_allowed_organizations ADD CONSTRAINT plugin_allowed_organizations_fk_organization FOREIGN KEY (organization_id)
REFERENCES tenant.organizations (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: plugins_presets_plugin_id | type: CONSTRAINT --
-- ALTER TABLE appstore.preset_plugins DROP CONSTRAINT IF EXISTS plugins_presets_plugin_id CASCADE;
ALTER TABLE appstore.preset_plugins ADD CONSTRAINT plugins_presets_plugin_id FOREIGN KEY (plugin_id)
REFERENCES appstore.plugins (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: plugins_presets_preset_id | type: CONSTRAINT --
-- ALTER TABLE appstore.preset_plugins DROP CONSTRAINT IF EXISTS plugins_presets_preset_id CASCADE;
ALTER TABLE appstore.preset_plugins ADD CONSTRAINT plugins_presets_preset_id FOREIGN KEY (preset_id)
REFERENCES appstore.presets (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: plugins_tags_tag_id | type: CONSTRAINT --
-- ALTER TABLE appstore.plugins_tags DROP CONSTRAINT IF EXISTS plugins_tags_tag_id CASCADE;
ALTER TABLE appstore.plugins_tags ADD CONSTRAINT plugins_tags_tag_id FOREIGN KEY (tag_id)
REFERENCES appstore.tags (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: plugins_tags_plugin_id | type: CONSTRAINT --
-- ALTER TABLE appstore.plugins_tags DROP CONSTRAINT IF EXISTS plugins_tags_plugin_id CASCADE;
ALTER TABLE appstore.plugins_tags ADD CONSTRAINT plugins_tags_plugin_id FOREIGN KEY (plugin_id)
REFERENCES appstore.plugins (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: plugins_categories_plugin_id | type: CONSTRAINT --
-- ALTER TABLE appstore.categories_plugins DROP CONSTRAINT IF EXISTS plugins_categories_plugin_id CASCADE;
ALTER TABLE appstore.categories_plugins ADD CONSTRAINT plugins_categories_plugin_id FOREIGN KEY (plugin_id)
REFERENCES appstore.plugins (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: plugins_categories_category_id | type: CONSTRAINT --
-- ALTER TABLE appstore.categories_plugins DROP CONSTRAINT IF EXISTS plugins_categories_category_id CASCADE;
ALTER TABLE appstore.categories_plugins ADD CONSTRAINT plugins_categories_category_id FOREIGN KEY (category_id)
REFERENCES appstore.categories (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: plugin_documentation_links_fk_plugin | type: CONSTRAINT --
-- ALTER TABLE appstore.plugin_documentation_links DROP CONSTRAINT IF EXISTS plugin_documentation_links_fk_plugin CASCADE;
ALTER TABLE appstore.plugin_documentation_links ADD CONSTRAINT plugin_documentation_links_fk_plugin FOREIGN KEY (plugin_id)
REFERENCES appstore.plugins (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: project_members_fk_project | type: CONSTRAINT --
-- ALTER TABLE tenant.project_members DROP CONSTRAINT IF EXISTS project_members_fk_project CASCADE;
ALTER TABLE tenant.project_members ADD CONSTRAINT project_members_fk_project FOREIGN KEY (project_id)
REFERENCES tenant.projects (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: project_members_fk_user | type: CONSTRAINT --
-- ALTER TABLE tenant.project_members DROP CONSTRAINT IF EXISTS project_members_fk_user CASCADE;
ALTER TABLE tenant.project_members ADD CONSTRAINT project_members_fk_user FOREIGN KEY (user_id)
REFERENCES tenant.users (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: cluster_events_fk_cluster | type: CONSTRAINT --
-- ALTER TABLE tenant.cluster_events DROP CONSTRAINT IF EXISTS cluster_events_fk_cluster CASCADE;
ALTER TABLE tenant.cluster_events ADD CONSTRAINT cluster_events_fk_cluster FOREIGN KEY (cluster_id)
REFERENCES tenant.clusters (id) MATCH SIMPLE
ON DELETE CASCADE ON UPDATE NO ACTION;
-- ddl-end --

-- object: cluster_outbox_fk_cluster | type: CONSTRAINT --
-- ALTER TABLE tenant.cluster_outbox DROP CONSTRAINT IF EXISTS cluster_outbox_fk_cluster CASCADE;
ALTER TABLE tenant.cluster_outbox ADD CONSTRAINT cluster_outbox_fk_cluster FOREIGN KEY (cluster_id)
REFERENCES tenant.clusters (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: cluster_outbox_fk_organization_user | type: CONSTRAINT --
-- ALTER TABLE tenant.cluster_outbox DROP CONSTRAINT IF EXISTS cluster_outbox_fk_organization_user CASCADE;
ALTER TABLE tenant.cluster_outbox ADD CONSTRAINT cluster_outbox_fk_organization_user FOREIGN KEY (organization_user_id)
REFERENCES tenant.organizations_users (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: cluster_outbox_fk_project_member | type: CONSTRAINT --
-- ALTER TABLE tenant.cluster_outbox DROP CONSTRAINT IF EXISTS cluster_outbox_fk_project_member CASCADE;
ALTER TABLE tenant.cluster_outbox ADD CONSTRAINT cluster_outbox_fk_project_member FOREIGN KEY (project_member_id)
REFERENCES tenant.project_members (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: cluster_outbox_fk_node_pool | type: CONSTRAINT --
-- ALTER TABLE tenant.cluster_outbox DROP CONSTRAINT IF EXISTS cluster_outbox_fk_node_pool CASCADE;
ALTER TABLE tenant.cluster_outbox ADD CONSTRAINT cluster_outbox_fk_node_pool FOREIGN KEY (node_pool_id)
REFERENCES tenant.node_pools (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: cluster_outbox_fk_namespace | type: CONSTRAINT --
-- ALTER TABLE tenant.cluster_outbox DROP CONSTRAINT IF EXISTS cluster_outbox_fk_namespace CASCADE;
ALTER TABLE tenant.cluster_outbox ADD CONSTRAINT cluster_outbox_fk_namespace FOREIGN KEY (namespace_id)
REFERENCES tenant.namespaces (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: outbox_fk_project | type: CONSTRAINT --
-- ALTER TABLE authz.outbox DROP CONSTRAINT IF EXISTS outbox_fk_project CASCADE;
ALTER TABLE authz.outbox ADD CONSTRAINT outbox_fk_project FOREIGN KEY (project_id)
REFERENCES tenant.projects (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: outbox_fk_project_member | type: CONSTRAINT --
-- ALTER TABLE authz.outbox DROP CONSTRAINT IF EXISTS outbox_fk_project_member CASCADE;
ALTER TABLE authz.outbox ADD CONSTRAINT outbox_fk_project_member FOREIGN KEY (project_member_id)
REFERENCES tenant.project_members (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: outbox_fk_cluster | type: CONSTRAINT --
-- ALTER TABLE authz.outbox DROP CONSTRAINT IF EXISTS outbox_fk_cluster CASCADE;
ALTER TABLE authz.outbox ADD CONSTRAINT outbox_fk_cluster FOREIGN KEY (cluster_id)
REFERENCES tenant.clusters (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: outbox_fk_node_pool | type: CONSTRAINT --
-- ALTER TABLE authz.outbox DROP CONSTRAINT IF EXISTS outbox_fk_node_pool CASCADE;
ALTER TABLE authz.outbox ADD CONSTRAINT outbox_fk_node_pool FOREIGN KEY (node_pool_id)
REFERENCES tenant.node_pools (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: outbox_fk_namespace | type: CONSTRAINT --
-- ALTER TABLE authz.outbox DROP CONSTRAINT IF EXISTS outbox_fk_namespace CASCADE;
ALTER TABLE authz.outbox ADD CONSTRAINT outbox_fk_namespace FOREIGN KEY (namespace_id)
REFERENCES tenant.namespaces (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: outbox_fk_api_key | type: CONSTRAINT --
-- ALTER TABLE authz.outbox DROP CONSTRAINT IF EXISTS outbox_fk_api_key CASCADE;
ALTER TABLE authz.outbox ADD CONSTRAINT outbox_fk_api_key FOREIGN KEY (api_key_id)
REFERENCES authn.api_keys (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: outbox_fk_organization_user | type: CONSTRAINT --
-- ALTER TABLE authz.outbox DROP CONSTRAINT IF EXISTS outbox_fk_organization_user CASCADE;
ALTER TABLE authz.outbox ADD CONSTRAINT outbox_fk_organization_user FOREIGN KEY (organization_user_id)
REFERENCES tenant.organizations_users (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: organizations_users_fk_organization | type: CONSTRAINT --
-- ALTER TABLE tenant.organizations_users DROP CONSTRAINT IF EXISTS organizations_users_fk_organization CASCADE;
ALTER TABLE tenant.organizations_users ADD CONSTRAINT organizations_users_fk_organization FOREIGN KEY (organization_id)
REFERENCES tenant.organizations (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: organizations_users_fk_user | type: CONSTRAINT --
-- ALTER TABLE tenant.organizations_users DROP CONSTRAINT IF EXISTS organizations_users_fk_user CASCADE;
ALTER TABLE tenant.organizations_users ADD CONSTRAINT organizations_users_fk_user FOREIGN KEY (user_id)
REFERENCES tenant.users (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: idempotency_keys_fk_project | type: CONSTRAINT --
-- ALTER TABLE tenant.idempotency_keys DROP CONSTRAINT IF EXISTS idempotency_keys_fk_project CASCADE;
ALTER TABLE tenant.idempotency_keys ADD CONSTRAINT idempotency_keys_fk_project FOREIGN KEY (project_id)
REFERENCES tenant.projects (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: idempotency_keys_fk_project_member | type: CONSTRAINT --
-- ALTER TABLE tenant.idempotency_keys DROP CONSTRAINT IF EXISTS idempotency_keys_fk_project_member CASCADE;
ALTER TABLE tenant.idempotency_keys ADD CONSTRAINT idempotency_keys_fk_project_member FOREIGN KEY (project_member_id)
REFERENCES tenant.project_members (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: idempotency_keys_fk_cluster | type: CONSTRAINT --
-- ALTER TABLE tenant.idempotency_keys DROP CONSTRAINT IF EXISTS idempotency_keys_fk_cluster CASCADE;
ALTER TABLE tenant.idempotency_keys ADD CONSTRAINT idempotency_keys_fk_cluster FOREIGN KEY (cluster_id)
REFERENCES tenant.clusters (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: idempotency_keys_fk_node_pool | type: CONSTRAINT --
-- ALTER TABLE tenant.idempotency_keys DROP CONSTRAINT IF EXISTS idempotency_keys_fk_node_pool CASCADE;
ALTER TABLE tenant.idempotency_keys ADD CONSTRAINT idempotency_keys_fk_node_pool FOREIGN KEY (node_pool_id)
REFERENCES tenant.node_pools (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: idempotency_keys_fk_namespace | type: CONSTRAINT --
-- ALTER TABLE tenant.idempotency_keys DROP CONSTRAINT IF EXISTS idempotency_keys_fk_namespace CASCADE;
ALTER TABLE tenant.idempotency_keys ADD CONSTRAINT idempotency_keys_fk_namespace FOREIGN KEY (namespace_id)
REFERENCES tenant.namespaces (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: idempotency_keys_fk_api_key | type: CONSTRAINT --
-- ALTER TABLE tenant.idempotency_keys DROP CONSTRAINT IF EXISTS idempotency_keys_fk_api_key CASCADE;
ALTER TABLE tenant.idempotency_keys ADD CONSTRAINT idempotency_keys_fk_api_key FOREIGN KEY (api_key_id)
REFERENCES authn.api_keys (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: idempotency_keys_fk_organization_user | type: CONSTRAINT --
-- ALTER TABLE tenant.idempotency_keys DROP CONSTRAINT IF EXISTS idempotency_keys_fk_organization_user CASCADE;
ALTER TABLE tenant.idempotency_keys ADD CONSTRAINT idempotency_keys_fk_organization_user FOREIGN KEY (organization_user_id)
REFERENCES tenant.organizations_users (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: idempotency_keys_fk_user | type: CONSTRAINT --
-- ALTER TABLE tenant.idempotency_keys DROP CONSTRAINT IF EXISTS idempotency_keys_fk_user CASCADE;
ALTER TABLE tenant.idempotency_keys ADD CONSTRAINT idempotency_keys_fk_user FOREIGN KEY (user_id)
REFERENCES tenant.users (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_rooms_fk_site | type: CONSTRAINT --
-- ALTER TABLE dcim.rooms DROP CONSTRAINT IF EXISTS dcim_rooms_fk_site CASCADE;
ALTER TABLE dcim.rooms ADD CONSTRAINT dcim_rooms_fk_site FOREIGN KEY (site_id)
REFERENCES dcim.sites (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_rack_rows_fk_room | type: CONSTRAINT --
-- ALTER TABLE dcim.rack_rows DROP CONSTRAINT IF EXISTS dcim_rack_rows_fk_room CASCADE;
ALTER TABLE dcim.rack_rows ADD CONSTRAINT dcim_rack_rows_fk_room FOREIGN KEY (room_id)
REFERENCES dcim.rooms (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_racks_fk_rack_row | type: CONSTRAINT --
-- ALTER TABLE dcim.racks DROP CONSTRAINT IF EXISTS dcim_racks_fk_rack_row CASCADE;
ALTER TABLE dcim.racks ADD CONSTRAINT dcim_racks_fk_rack_row FOREIGN KEY (rack_row_id)
REFERENCES dcim.rack_rows (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_port_definitions_fk_device_catalog | type: CONSTRAINT --
-- ALTER TABLE dcim.port_definitions DROP CONSTRAINT IF EXISTS dcim_port_definitions_fk_device_catalog CASCADE;
ALTER TABLE dcim.port_definitions ADD CONSTRAINT dcim_port_definitions_fk_device_catalog FOREIGN KEY (device_catalog_id)
REFERENCES dcim.device_catalogs (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_port_compatibilities_fk_port_definition | type: CONSTRAINT --
-- ALTER TABLE dcim.port_compatibilities DROP CONSTRAINT IF EXISTS dcim_port_compatibilities_fk_port_definition CASCADE;
ALTER TABLE dcim.port_compatibilities ADD CONSTRAINT dcim_port_compatibilities_fk_port_definition FOREIGN KEY (port_definition_id)
REFERENCES dcim.port_definitions (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_port_compatibilities_fk_catalog | type: CONSTRAINT --
-- ALTER TABLE dcim.port_compatibilities DROP CONSTRAINT IF EXISTS dcim_port_compatibilities_fk_catalog CASCADE;
ALTER TABLE dcim.port_compatibilities ADD CONSTRAINT dcim_port_compatibilities_fk_catalog FOREIGN KEY (compatible_catalog_id)
REFERENCES dcim.device_catalogs (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_assets_fk_device_catalog | type: CONSTRAINT --
-- ALTER TABLE dcim.assets DROP CONSTRAINT IF EXISTS dcim_assets_fk_device_catalog CASCADE;
ALTER TABLE dcim.assets ADD CONSTRAINT dcim_assets_fk_device_catalog FOREIGN KEY (device_catalog_id)
REFERENCES dcim.device_catalogs (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_asset_events_fk_asset | type: CONSTRAINT --
-- ALTER TABLE dcim.asset_events DROP CONSTRAINT IF EXISTS dcim_asset_events_fk_asset CASCADE;
ALTER TABLE dcim.asset_events ADD CONSTRAINT dcim_asset_events_fk_asset FOREIGN KEY (asset_id)
REFERENCES dcim.assets (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_logical_devices_fk_design | type: CONSTRAINT --
-- ALTER TABLE dcim.logical_devices DROP CONSTRAINT IF EXISTS dcim_logical_devices_fk_design CASCADE;
ALTER TABLE dcim.logical_devices ADD CONSTRAINT dcim_logical_devices_fk_design FOREIGN KEY (logical_design_id)
REFERENCES dcim.logical_designs (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_logical_devices_fk_catalog | type: CONSTRAINT --
-- ALTER TABLE dcim.logical_devices DROP CONSTRAINT IF EXISTS dcim_logical_devices_fk_catalog CASCADE;
ALTER TABLE dcim.logical_devices ADD CONSTRAINT dcim_logical_devices_fk_catalog FOREIGN KEY (device_catalog_id)
REFERENCES dcim.device_catalogs (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_logical_connections_fk_design | type: CONSTRAINT --
-- ALTER TABLE dcim.logical_connections DROP CONSTRAINT IF EXISTS dcim_logical_connections_fk_design CASCADE;
ALTER TABLE dcim.logical_connections ADD CONSTRAINT dcim_logical_connections_fk_design FOREIGN KEY (logical_design_id)
REFERENCES dcim.logical_designs (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_logical_connections_fk_a_device | type: CONSTRAINT --
-- ALTER TABLE dcim.logical_connections DROP CONSTRAINT IF EXISTS dcim_logical_connections_fk_a_device CASCADE;
ALTER TABLE dcim.logical_connections ADD CONSTRAINT dcim_logical_connections_fk_a_device FOREIGN KEY (a_logical_device_id)
REFERENCES dcim.logical_devices (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_logical_connections_fk_b_device | type: CONSTRAINT --
-- ALTER TABLE dcim.logical_connections DROP CONSTRAINT IF EXISTS dcim_logical_connections_fk_b_device CASCADE;
ALTER TABLE dcim.logical_connections ADD CONSTRAINT dcim_logical_connections_fk_b_device FOREIGN KEY (b_logical_device_id)
REFERENCES dcim.logical_devices (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_logical_device_layouts_fk_device | type: CONSTRAINT --
-- ALTER TABLE dcim.logical_device_layouts DROP CONSTRAINT IF EXISTS dcim_logical_device_layouts_fk_device CASCADE;
ALTER TABLE dcim.logical_device_layouts ADD CONSTRAINT dcim_logical_device_layouts_fk_device FOREIGN KEY (logical_device_id)
REFERENCES dcim.logical_devices (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_placements_fk_asset | type: CONSTRAINT --
-- ALTER TABLE dcim.placements DROP CONSTRAINT IF EXISTS dcim_placements_fk_asset CASCADE;
ALTER TABLE dcim.placements ADD CONSTRAINT dcim_placements_fk_asset FOREIGN KEY (asset_id)
REFERENCES dcim.assets (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_placements_fk_rack | type: CONSTRAINT --
-- ALTER TABLE dcim.placements DROP CONSTRAINT IF EXISTS dcim_placements_fk_rack CASCADE;
ALTER TABLE dcim.placements ADD CONSTRAINT dcim_placements_fk_rack FOREIGN KEY (rack_id)
REFERENCES dcim.racks (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_placements_fk_parent | type: CONSTRAINT --
-- ALTER TABLE dcim.placements DROP CONSTRAINT IF EXISTS dcim_placements_fk_parent CASCADE;
ALTER TABLE dcim.placements ADD CONSTRAINT dcim_placements_fk_parent FOREIGN KEY (parent_placement_id)
REFERENCES dcim.placements (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_placements_fk_port_definition | type: CONSTRAINT --
-- ALTER TABLE dcim.placements DROP CONSTRAINT IF EXISTS dcim_placements_fk_port_definition CASCADE;
ALTER TABLE dcim.placements ADD CONSTRAINT dcim_placements_fk_port_definition FOREIGN KEY (port_definition_id)
REFERENCES dcim.port_definitions (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_placements_fk_logical_device | type: CONSTRAINT --
-- ALTER TABLE dcim.placements DROP CONSTRAINT IF EXISTS dcim_placements_fk_logical_device CASCADE;
ALTER TABLE dcim.placements ADD CONSTRAINT dcim_placements_fk_logical_device FOREIGN KEY (logical_device_id)
REFERENCES dcim.logical_devices (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_physical_connections_fk_a_placement | type: CONSTRAINT --
-- ALTER TABLE dcim.physical_connections DROP CONSTRAINT IF EXISTS dcim_physical_connections_fk_a_placement CASCADE;
ALTER TABLE dcim.physical_connections ADD CONSTRAINT dcim_physical_connections_fk_a_placement FOREIGN KEY (a_placement_id)
REFERENCES dcim.placements (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_physical_connections_fk_a_port | type: CONSTRAINT --
-- ALTER TABLE dcim.physical_connections DROP CONSTRAINT IF EXISTS dcim_physical_connections_fk_a_port CASCADE;
ALTER TABLE dcim.physical_connections ADD CONSTRAINT dcim_physical_connections_fk_a_port FOREIGN KEY (a_port_definition_id)
REFERENCES dcim.port_definitions (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_physical_connections_fk_b_placement | type: CONSTRAINT --
-- ALTER TABLE dcim.physical_connections DROP CONSTRAINT IF EXISTS dcim_physical_connections_fk_b_placement CASCADE;
ALTER TABLE dcim.physical_connections ADD CONSTRAINT dcim_physical_connections_fk_b_placement FOREIGN KEY (b_placement_id)
REFERENCES dcim.placements (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_physical_connections_fk_b_port | type: CONSTRAINT --
-- ALTER TABLE dcim.physical_connections DROP CONSTRAINT IF EXISTS dcim_physical_connections_fk_b_port CASCADE;
ALTER TABLE dcim.physical_connections ADD CONSTRAINT dcim_physical_connections_fk_b_port FOREIGN KEY (b_port_definition_id)
REFERENCES dcim.port_definitions (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_physical_connections_fk_cable_asset | type: CONSTRAINT --
-- ALTER TABLE dcim.physical_connections DROP CONSTRAINT IF EXISTS dcim_physical_connections_fk_cable_asset CASCADE;
ALTER TABLE dcim.physical_connections ADD CONSTRAINT dcim_physical_connections_fk_cable_asset FOREIGN KEY (cable_asset_id)
REFERENCES dcim.assets (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_physical_connections_fk_logical_connection | type: CONSTRAINT --
-- ALTER TABLE dcim.physical_connections DROP CONSTRAINT IF EXISTS dcim_physical_connections_fk_logical_connection CASCADE;
ALTER TABLE dcim.physical_connections ADD CONSTRAINT dcim_physical_connections_fk_logical_connection FOREIGN KEY (logical_connection_id)
REFERENCES dcim.logical_connections (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_notes_fk_device_catalog | type: CONSTRAINT --
-- ALTER TABLE dcim.notes DROP CONSTRAINT IF EXISTS dcim_notes_fk_device_catalog CASCADE;
ALTER TABLE dcim.notes ADD CONSTRAINT dcim_notes_fk_device_catalog FOREIGN KEY (device_catalog_id)
REFERENCES dcim.device_catalogs (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_notes_fk_port_definition | type: CONSTRAINT --
-- ALTER TABLE dcim.notes DROP CONSTRAINT IF EXISTS dcim_notes_fk_port_definition CASCADE;
ALTER TABLE dcim.notes ADD CONSTRAINT dcim_notes_fk_port_definition FOREIGN KEY (port_definition_id)
REFERENCES dcim.port_definitions (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_notes_fk_asset | type: CONSTRAINT --
-- ALTER TABLE dcim.notes DROP CONSTRAINT IF EXISTS dcim_notes_fk_asset CASCADE;
ALTER TABLE dcim.notes ADD CONSTRAINT dcim_notes_fk_asset FOREIGN KEY (asset_id)
REFERENCES dcim.assets (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_notes_fk_site | type: CONSTRAINT --
-- ALTER TABLE dcim.notes DROP CONSTRAINT IF EXISTS dcim_notes_fk_site CASCADE;
ALTER TABLE dcim.notes ADD CONSTRAINT dcim_notes_fk_site FOREIGN KEY (site_id)
REFERENCES dcim.sites (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_notes_fk_room | type: CONSTRAINT --
-- ALTER TABLE dcim.notes DROP CONSTRAINT IF EXISTS dcim_notes_fk_room CASCADE;
ALTER TABLE dcim.notes ADD CONSTRAINT dcim_notes_fk_room FOREIGN KEY (room_id)
REFERENCES dcim.rooms (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_notes_fk_rack_row | type: CONSTRAINT --
-- ALTER TABLE dcim.notes DROP CONSTRAINT IF EXISTS dcim_notes_fk_rack_row CASCADE;
ALTER TABLE dcim.notes ADD CONSTRAINT dcim_notes_fk_rack_row FOREIGN KEY (rack_row_id)
REFERENCES dcim.rack_rows (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_notes_fk_rack | type: CONSTRAINT --
-- ALTER TABLE dcim.notes DROP CONSTRAINT IF EXISTS dcim_notes_fk_rack CASCADE;
ALTER TABLE dcim.notes ADD CONSTRAINT dcim_notes_fk_rack FOREIGN KEY (rack_id)
REFERENCES dcim.racks (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_notes_fk_placement | type: CONSTRAINT --
-- ALTER TABLE dcim.notes DROP CONSTRAINT IF EXISTS dcim_notes_fk_placement CASCADE;
ALTER TABLE dcim.notes ADD CONSTRAINT dcim_notes_fk_placement FOREIGN KEY (placement_id)
REFERENCES dcim.placements (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_notes_fk_physical_connection | type: CONSTRAINT --
-- ALTER TABLE dcim.notes DROP CONSTRAINT IF EXISTS dcim_notes_fk_physical_connection CASCADE;
ALTER TABLE dcim.notes ADD CONSTRAINT dcim_notes_fk_physical_connection FOREIGN KEY (physical_connection_id)
REFERENCES dcim.physical_connections (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_notes_fk_logical_design | type: CONSTRAINT --
-- ALTER TABLE dcim.notes DROP CONSTRAINT IF EXISTS dcim_notes_fk_logical_design CASCADE;
ALTER TABLE dcim.notes ADD CONSTRAINT dcim_notes_fk_logical_design FOREIGN KEY (logical_design_id)
REFERENCES dcim.logical_designs (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_notes_fk_logical_device | type: CONSTRAINT --
-- ALTER TABLE dcim.notes DROP CONSTRAINT IF EXISTS dcim_notes_fk_logical_device CASCADE;
ALTER TABLE dcim.notes ADD CONSTRAINT dcim_notes_fk_logical_device FOREIGN KEY (logical_device_id)
REFERENCES dcim.logical_devices (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_notes_fk_logical_connection | type: CONSTRAINT --
-- ALTER TABLE dcim.notes DROP CONSTRAINT IF EXISTS dcim_notes_fk_logical_connection CASCADE;
ALTER TABLE dcim.notes ADD CONSTRAINT dcim_notes_fk_logical_connection FOREIGN KEY (logical_connection_id)
REFERENCES dcim.logical_connections (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_notes_fk_task | type: CONSTRAINT --
-- ALTER TABLE dcim.notes DROP CONSTRAINT IF EXISTS dcim_notes_fk_task CASCADE;
ALTER TABLE dcim.notes ADD CONSTRAINT dcim_notes_fk_task FOREIGN KEY (task_id)
REFERENCES dcim.tasks (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_notes_fk_created_by | type: CONSTRAINT --
-- ALTER TABLE dcim.notes DROP CONSTRAINT IF EXISTS dcim_notes_fk_created_by CASCADE;
ALTER TABLE dcim.notes ADD CONSTRAINT dcim_notes_fk_created_by FOREIGN KEY (created_by_id)
REFERENCES dcim.users (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_tasks_fk_assignee | type: CONSTRAINT --
-- ALTER TABLE dcim.tasks DROP CONSTRAINT IF EXISTS dcim_tasks_fk_assignee CASCADE;
ALTER TABLE dcim.tasks ADD CONSTRAINT dcim_tasks_fk_assignee FOREIGN KEY (assignee_id)
REFERENCES dcim.users (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: task_tags_fk_task | type: CONSTRAINT --
-- ALTER TABLE dcim.task_tags DROP CONSTRAINT IF EXISTS task_tags_fk_task CASCADE;
ALTER TABLE dcim.task_tags ADD CONSTRAINT task_tags_fk_task FOREIGN KEY (task_id)
REFERENCES dcim.tasks (id) MATCH SIMPLE
ON DELETE CASCADE ON UPDATE NO ACTION;
-- ddl-end --

-- object: dcim_task_steps_fk_task | type: CONSTRAINT --
-- ALTER TABLE dcim.task_steps DROP CONSTRAINT IF EXISTS dcim_task_steps_fk_task CASCADE;
ALTER TABLE dcim.task_steps ADD CONSTRAINT dcim_task_steps_fk_task FOREIGN KEY (task_id)
REFERENCES dcim.tasks (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: cluster_snapshots_fk_cluster | type: CONSTRAINT --
-- ALTER TABLE tenant.cluster_snapshots DROP CONSTRAINT IF EXISTS cluster_snapshots_fk_cluster CASCADE;
ALTER TABLE tenant.cluster_snapshots ADD CONSTRAINT cluster_snapshots_fk_cluster FOREIGN KEY (cluster_id)
REFERENCES tenant.clusters (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: node_pool_snapshots_fk_node_pool | type: CONSTRAINT --
-- ALTER TABLE tenant.node_pool_snapshots DROP CONSTRAINT IF EXISTS node_pool_snapshots_fk_node_pool CASCADE;
ALTER TABLE tenant.node_pool_snapshots ADD CONSTRAINT node_pool_snapshots_fk_node_pool FOREIGN KEY (node_pool_id)
REFERENCES tenant.node_pools (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: namespace_snapshots_fk_namespace | type: CONSTRAINT --
-- ALTER TABLE tenant.namespace_snapshots DROP CONSTRAINT IF EXISTS namespace_snapshots_fk_namespace CASCADE;
ALTER TABLE tenant.namespace_snapshots ADD CONSTRAINT namespace_snapshots_fk_namespace FOREIGN KEY (namespace_id)
REFERENCES tenant.namespaces (id) MATCH SIMPLE
ON DELETE NO ACTION ON UPDATE NO ACTION;
-- ddl-end --

-- object: "grant_U_83c2dafa93" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA appstore
   TO fun_fundament_api;

-- ddl-end --


-- object: "grant_U_a95c3ca815" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA catalog
   TO fun_fundament_api,fun_cluster_worker,fun_authn_api;

-- ddl-end --


-- object: grant_r_104545bc50 | type: PERMISSION --
GRANT SELECT
   ON TABLE catalog.regions
   TO fun_fundament_api,fun_cluster_worker,fun_authn_api;

-- ddl-end --


-- object: grant_r_33051191dc | type: PERMISSION --
GRANT SELECT
   ON TABLE catalog.kubernetes_versions
   TO fun_fundament_api,fun_cluster_worker,fun_authn_api;

-- ddl-end --


-- object: grant_r_43f1a84e46 | type: PERMISSION --
GRANT SELECT
   ON TABLE catalog.machine_types
   TO fun_fundament_api,fun_cluster_worker,fun_authn_api;

-- ddl-end --


-- object: grant_r_f407865fdb | type: PERMISSION --
GRANT SELECT
   ON TABLE catalog.region_kubernetes_versions
   TO fun_fundament_api,fun_cluster_worker,fun_authn_api;

-- ddl-end --


-- object: grant_r_5e092e716d | type: PERMISSION --
GRANT SELECT
   ON TABLE catalog.region_machine_types
   TO fun_fundament_api,fun_cluster_worker,fun_authn_api;

-- ddl-end --


-- object: "grant_U_fc33f17a39" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA tenant
   TO fun_fundament_api;

-- ddl-end --


-- object: "grant_U_a09934b29e" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA tenant
   TO fun_authn_api;

-- ddl-end --


-- object: "grant_U_94ccb226af" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA tenant
   TO fun_cluster_worker;

-- ddl-end --


-- object: grant_raw_6dafe3fd95 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE tenant.organizations
   TO fun_fundament_api;

-- ddl-end --


-- object: grant_r_719859ceb3 | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.organization_machine_quotas
   TO fun_fundament_api;

-- ddl-end --


-- object: grant_r_5db3d57700 | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.organizations
   TO fun_cluster_worker;

-- ddl-end --


-- object: grant_raw_c16308945d | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE tenant.organizations
   TO fun_authn_api;

-- ddl-end --


-- object: grant_raw_b5e3aab1d0 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE tenant.projects
   TO fun_fundament_api;

-- ddl-end --


-- object: grant_raw_125a3754db | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE tenant.namespaces
   TO fun_fundament_api;

-- ddl-end --


-- object: grant_raw_d972e5c22a | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE tenant.users
   TO fun_authn_api;

-- ddl-end --


-- object: grant_raw_5940e5f705 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE tenant.users
   TO fun_fundament_api;

-- ddl-end --


-- object: grant_raw_940738ac34 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE tenant.clusters
   TO fun_fundament_api;

-- ddl-end --


-- object: grant_rw_8317ece277 | type: PERMISSION --
GRANT SELECT,UPDATE
   ON TABLE tenant.clusters
   TO fun_cluster_worker;

-- ddl-end --


-- object: grant_ra_eefd069f6a | type: PERMISSION --
GRANT SELECT,INSERT
   ON TABLE tenant.cluster_events
   TO fun_fundament_api;

-- ddl-end --


-- object: grant_ra_fcaa9ce53e | type: PERMISSION --
GRANT SELECT,INSERT
   ON TABLE tenant.cluster_events
   TO fun_cluster_worker;

-- ddl-end --


-- object: grant_r_a11f270e5c | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.namespaces
   TO fun_cluster_worker;

-- ddl-end --


-- object: grant_r_526fae1c28 | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.projects
   TO fun_cluster_worker;

-- ddl-end --


-- object: grant_raw_31f2fce1d0 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE tenant.node_pools
   TO fun_fundament_api;

-- ddl-end --


-- object: grant_r_428efc5f74 | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.node_pools
   TO fun_cluster_worker;

-- ddl-end --


-- object: grant_w_580c18972f | type: PERMISSION --
GRANT UPDATE(status)
   ON TABLE tenant.node_pools
   TO fun_cluster_worker;

-- ddl-end --


-- object: grant_w_09808489d6 | type: PERMISSION --
GRANT UPDATE(status_message)
   ON TABLE tenant.node_pools
   TO fun_cluster_worker;

-- ddl-end --


-- object: grant_w_ce2e269291 | type: PERMISSION --
GRANT UPDATE(status_updated)
   ON TABLE tenant.node_pools
   TO fun_cluster_worker;

-- ddl-end --


-- object: grant_raw_623adbcd2c | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE appstore.plugin_documentation_links
   TO fun_fundament_api;

-- ddl-end --


-- object: grant_raw_036b663d7a | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE appstore.plugins
   TO fun_fundament_api;

-- ddl-end --


-- object: grant_r_91e308bb11 | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.plugin_allowed_organizations
   TO fun_fundament_api;

-- ddl-end --


-- object: grant_raw_799c333c27 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE appstore.plugin_definitions
   TO fun_fundament_api;

-- ddl-end --


-- object: grant_raw_1f44dfe7c9 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE appstore.categories_plugins
   TO fun_fundament_api;

-- ddl-end --


-- object: grant_raw_354a50cc4d | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE appstore.categories
   TO fun_fundament_api;

-- ddl-end --


-- object: grant_raw_8cf445787c | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE appstore.preset_plugins
   TO fun_fundament_api;

-- ddl-end --


-- object: grant_raw_5f81380eb9 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE appstore.presets
   TO fun_fundament_api;

-- ddl-end --


-- object: grant_raw_1e68f394fd | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE appstore.plugins_tags
   TO fun_fundament_api;

-- ddl-end --


-- object: grant_raw_dcd856a3b0 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE appstore.tags
   TO fun_fundament_api;

-- ddl-end --


-- object: "grant_U_3e9a923f30" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA authn
   TO fun_authn_api;

-- ddl-end --


-- object: grant_rw_a72779b347 | type: PERMISSION --
GRANT SELECT,UPDATE
   ON TABLE authn.api_keys
   TO fun_authn_api;

-- ddl-end --


-- object: grant_raw_3b85772350 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE authn.api_keys
   TO fun_fundament_api;

-- ddl-end --


-- object: grant_r_b3ab3767d0 | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.projects
   TO fun_authz;

-- ddl-end --


-- object: grant_r_c9a2fb7fe9 | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.clusters
   TO fun_authz;

-- ddl-end --


-- object: grant_r_e2a5068826 | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.users
   TO fun_authz;

-- ddl-end --


-- object: grant_raw_f8d413afd5 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE tenant.project_members
   TO fun_fundament_api;

-- ddl-end --


-- object: grant_r_84509e30ec | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.project_members
   TO fun_authz;

-- ddl-end --


-- object: "grant_U_30b8192bf7" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA tenant
   TO fun_authz;

-- ddl-end --


-- object: "grant_U_1f3f81f05c" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA authn
   TO fun_fundament_api;

-- ddl-end --


-- object: "grant_U_0c2c87179d" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA authn
   TO fun_authz;

-- ddl-end --


-- object: grant_ra_9bf38d7215 | type: PERMISSION --
GRANT SELECT,INSERT
   ON TABLE authz.outbox
   TO fun_fundament_api;

-- ddl-end --


-- object: grant_a_c5790f0447 | type: PERMISSION --
GRANT INSERT
   ON TABLE authz.outbox
   TO fun_authn_api;

-- ddl-end --


-- object: "grant_U_9d480d2da8" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA authz
   TO fun_fundament_api;

-- ddl-end --


-- object: "grant_U_1a39a09721" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA authz
   TO fun_authn_api;

-- ddl-end --


-- object: "grant_U_634099cb32" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA authz
   TO fun_cluster_worker;

-- ddl-end --


-- object: grant_a_3ac1cf1633 | type: PERMISSION --
GRANT INSERT
   ON TABLE authz.outbox
   TO fun_cluster_worker;

-- ddl-end --


-- object: "grant_U_d5971f40d9" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA authz
   TO fun_authz_worker;

-- ddl-end --


-- object: grant_rw_c2f3317443 | type: PERMISSION --
GRANT SELECT,UPDATE
   ON TABLE authz.outbox
   TO fun_authz_worker;

-- ddl-end --


-- object: "grant_U_1d733df7c7" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA tenant
   TO fun_authz_worker;

-- ddl-end --


-- object: grant_r_640291ca4e | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.users
   TO fun_authz_worker;

-- ddl-end --


-- object: grant_r_c2df96d353 | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.projects
   TO fun_authz_worker;

-- ddl-end --


-- object: grant_r_0b51fe9a6f | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.project_members
   TO fun_authz_worker;

-- ddl-end --


-- object: grant_r_bc0192a1aa | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.clusters
   TO fun_authz_worker;

-- ddl-end --


-- object: grant_r_6779947a79 | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.node_pools
   TO fun_authz_worker;

-- ddl-end --


-- object: grant_r_9a21fdd5e2 | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.namespaces
   TO fun_authz_worker;

-- ddl-end --


-- object: grant_r_19219b9676 | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.organizations
   TO fun_authz_worker;

-- ddl-end --


-- object: "grant_U_0f749c7319" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA authn
   TO fun_authz_worker;

-- ddl-end --


-- object: grant_r_6927099902 | type: PERMISSION --
GRANT SELECT
   ON TABLE authn.api_keys
   TO fun_authz_worker;

-- ddl-end --


-- object: "grant_U_19fbeed564" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA appstore
   TO fun_authz_worker;

-- ddl-end --


-- object: grant_r_1e94bded2d | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.plugins
   TO fun_authz_worker;

-- ddl-end --


-- object: grant_r_32181b30bb | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.organizations_users
   TO fun_authz_worker;

-- ddl-end --


-- object: grant_raw_0c6c46ff24 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE tenant.organizations_users
   TO fun_fundament_api;

-- ddl-end --


-- object: grant_raw_321497c6de | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE tenant.organizations_users
   TO fun_authn_api;

-- ddl-end --


-- object: grant_r_f0cbb1db26 | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.organizations_users
   TO fun_authz;

-- ddl-end --


-- object: grant_raw_5b30964106 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE tenant.cluster_outbox
   TO fun_cluster_worker;

-- ddl-end --


-- object: grant_ra_aa475c9278 | type: PERMISSION --
GRANT SELECT,INSERT
   ON TABLE tenant.cluster_outbox
   TO fun_fundament_api;

-- ddl-end --


-- object: grant_r_68731d4fef | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.clusters
   TO fun_authn_api;

-- ddl-end --


-- object: grant_r_d2a84d99af | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.projects
   TO fun_authn_api;

-- ddl-end --


-- object: grant_r_99bf5865bc | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.project_members
   TO fun_authn_api;

-- ddl-end --


-- object: grant_r_3af5f26765 | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.organizations_users
   TO fun_cluster_worker;

-- ddl-end --


-- object: grant_r_0223382d53 | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.project_members
   TO fun_cluster_worker;

-- ddl-end --


-- object: grant_r_4e91af4339 | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.users
   TO fun_cluster_worker;

-- ddl-end --


-- object: grant_rawd_49c1fe5985 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE,DELETE
   ON TABLE tenant.idempotency_keys
   TO fun_fundament_api;

-- ddl-end --


-- object: "grant_U_14773564a0" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA dcim
   TO fun_dcim_api;

-- ddl-end --


-- object: grant_raw_b7ac85ec57 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE dcim.sites
   TO fun_dcim_api;

-- ddl-end --


-- object: grant_raw_44078bc70a | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE dcim.rooms
   TO fun_dcim_api;

-- ddl-end --


-- object: grant_raw_3fd949e43e | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE dcim.rack_rows
   TO fun_dcim_api;

-- ddl-end --


-- object: grant_raw_1d905c5a7b | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE dcim.racks
   TO fun_dcim_api;

-- ddl-end --


-- object: grant_raw_dc63cb6324 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE dcim.device_catalogs
   TO fun_dcim_api;

-- ddl-end --


-- object: grant_raw_76dcdf1f9c | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE dcim.port_definitions
   TO fun_dcim_api;

-- ddl-end --


-- object: grant_raw_a62d17bec0 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE dcim.port_compatibilities
   TO fun_dcim_api;

-- ddl-end --


-- object: grant_raw_82a4020c6c | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE dcim.assets
   TO fun_dcim_api;

-- ddl-end --


-- object: grant_raw_b356f9b7ea | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE dcim.asset_events
   TO fun_dcim_api;

-- ddl-end --


-- object: grant_raw_7816c51ac7 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE dcim.placements
   TO fun_dcim_api;

-- ddl-end --


-- object: grant_raw_fe1af0df2a | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE dcim.physical_connections
   TO fun_dcim_api;

-- ddl-end --


-- object: grant_raw_b4fe0f7438 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE dcim.logical_designs
   TO fun_dcim_api;

-- ddl-end --


-- object: grant_raw_4c53d811ba | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE dcim.logical_devices
   TO fun_dcim_api;

-- ddl-end --


-- object: grant_raw_634a599204 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE dcim.logical_connections
   TO fun_dcim_api;

-- ddl-end --


-- object: grant_rawd_d9c6dd6ecd | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE,DELETE
   ON TABLE dcim.logical_device_layouts
   TO fun_dcim_api;

-- ddl-end --


-- object: grant_raw_46ceb194ad | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE dcim.notes
   TO fun_dcim_api;

-- ddl-end --


-- object: grant_raw_103e145361 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE dcim.tasks
   TO fun_dcim_api;

-- ddl-end --


-- object: grant_raw_55ce0b15d8 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE dcim.task_steps
   TO fun_dcim_api;

-- ddl-end --


-- object: grant_rad_e7c9971b5d | type: PERMISSION --
GRANT SELECT,INSERT,DELETE
   ON TABLE dcim.task_tags
   TO fun_dcim_api;

-- ddl-end --


-- object: grant_r_e071340f9f | type: PERMISSION --
GRANT SELECT
   ON TABLE dcim.users
   TO fun_dcim_api;

-- ddl-end --


-- object: "grant_U_3cf00584d9" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA appstore
   TO fun_marketplace_catalog_api;

-- ddl-end --


-- object: "grant_U_b008e3bf09" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA tenant
   TO fun_marketplace_catalog_api;

-- ddl-end --


-- object: grant_r_ad467a32af | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.plugins
   TO fun_marketplace_catalog_api;

-- ddl-end --


-- object: grant_r_b5ce42087b | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.plugin_definitions
   TO fun_marketplace_catalog_api;

-- ddl-end --


-- object: grant_r_6992c58873 | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.plugin_labels
   TO fun_marketplace_catalog_api;

-- ddl-end --


-- object: grant_r_872f844dd7 | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.plugin_features
   TO fun_marketplace_catalog_api;

-- ddl-end --


-- object: grant_r_6b5b560cea | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.plugin_documentation_links
   TO fun_marketplace_catalog_api;

-- ddl-end --


-- object: grant_r_d7a3569e08 | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.tags
   TO fun_marketplace_catalog_api;

-- ddl-end --


-- object: grant_r_6de6ab3524 | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.plugins_tags
   TO fun_marketplace_catalog_api;

-- ddl-end --


-- object: grant_r_23e909fefb | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.categories
   TO fun_marketplace_catalog_api;

-- ddl-end --


-- object: grant_r_87e898b32e | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.categories_plugins
   TO fun_marketplace_catalog_api;

-- ddl-end --


-- object: grant_r_88394fcb78 | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.organizations
   TO fun_marketplace_catalog_api;

-- ddl-end --


-- object: grant_r_d7ce9b5417 | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.presets
   TO fun_marketplace_catalog_api;

-- ddl-end --


-- object: grant_r_63a80eb61f | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.preset_plugins
   TO fun_marketplace_catalog_api;

-- ddl-end --


-- object: "grant_U_5bbfd58279" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA appstore
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: "grant_U_cdf2d83602" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA authn
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: "grant_U_58b7ef10c5" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA authz
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: grant_a_d6c0a87ef1 | type: PERMISSION --
GRANT INSERT
   ON TABLE authz.outbox
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: "grant_U_6a4ca2bb2d" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA authz
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_a_7c6262d704 | type: PERMISSION --
GRANT INSERT
   ON TABLE authz.outbox
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_ra_04e3e3c135 | type: PERMISSION --
GRANT SELECT,INSERT
   ON TABLE appstore.plugins
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: grant_w_dfe3a4d178 | type: PERMISSION --
GRANT UPDATE(visibility)
   ON TABLE appstore.plugins
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: grant_w_2c218bb068 | type: PERMISSION --
GRANT UPDATE(listing_draft)
   ON TABLE appstore.plugins
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: grant_w_2dc281ae45 | type: PERMISSION --
GRANT UPDATE(updated)
   ON TABLE appstore.plugins
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: grant_w_ecfd94ab95 | type: PERMISSION --
GRANT UPDATE(deleted)
   ON TABLE appstore.plugins
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: grant_ra_9d426cee08 | type: PERMISSION --
GRANT SELECT,INSERT
   ON TABLE appstore.plugin_definitions
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: grant_w_88f4e8e148 | type: PERMISSION --
GRANT UPDATE(status)
   ON TABLE appstore.plugin_definitions
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: grant_w_fc29c55d90 | type: PERMISSION --
GRANT UPDATE(deleted)
   ON TABLE appstore.plugin_definitions
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: grant_r_3148141987 | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.submissions
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: grant_a_2ea3dd2a4e | type: PERMISSION --
GRANT INSERT(plugin_definition_id)
   ON TABLE appstore.submissions
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: grant_a_31b595f1a1 | type: PERMISSION --
GRANT INSERT(submitter_user_id)
   ON TABLE appstore.submissions
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: grant_a_65912d64d9 | type: PERMISSION --
GRANT INSERT(listing_draft)
   ON TABLE appstore.submissions
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: grant_w_bb41bdda39 | type: PERMISSION --
GRANT UPDATE(closed)
   ON TABLE appstore.submissions
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: grant_w_27b9f47f46 | type: PERMISSION --
GRANT UPDATE(deleted)
   ON TABLE appstore.submissions
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: grant_r_b5e07e3db2 | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.plugin_features
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: grant_r_58e0ba59de | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.plugin_documentation_links
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: grant_rad_0cb5215905 | type: PERMISSION --
GRANT SELECT,INSERT,DELETE
   ON TABLE appstore.plugins_tags
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: grant_rad_cac5c95b57 | type: PERMISSION --
GRANT SELECT,INSERT,DELETE
   ON TABLE appstore.categories_plugins
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: grant_rad_a8c38567c0 | type: PERMISSION --
GRANT SELECT,INSERT,DELETE
   ON TABLE appstore.plugin_allowed_organizations
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: grant_r_cc070fdcf7 | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.plugin_labels
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: grant_ra_478b81c02e | type: PERMISSION --
GRANT SELECT,INSERT
   ON TABLE appstore.tags
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: grant_r_c0d2d103bf | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.categories
   TO fun_marketplace_registry_api;

-- ddl-end --


-- object: "grant_U_06186b41ac" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA appstore
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: "grant_U_1ef32a10b1" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA tenant
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_r_2c220bdfe0 | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.plugins
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_w_ea5c25f6bb | type: PERMISSION --
GRANT UPDATE(display_name)
   ON TABLE appstore.plugins
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_w_96ed2ef78a | type: PERMISSION --
GRANT UPDATE(description_short)
   ON TABLE appstore.plugins
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_w_4574d129e1 | type: PERMISSION --
GRANT UPDATE(repository_url)
   ON TABLE appstore.plugins
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_w_bb42ac5948 | type: PERMISSION --
GRANT UPDATE(license)
   ON TABLE appstore.plugins
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_w_3e4ded66e1 | type: PERMISSION --
GRANT UPDATE(updated)
   ON TABLE appstore.plugins
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_w_35ff0c6783 | type: PERMISSION --
GRANT UPDATE(description)
   ON TABLE appstore.plugins
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_w_9d81630f06 | type: PERMISSION --
GRANT UPDATE(image)
   ON TABLE appstore.plugins
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_w_878678605a | type: PERMISSION --
GRANT UPDATE(author_name)
   ON TABLE appstore.plugins
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_w_e3cb84c464 | type: PERMISSION --
GRANT UPDATE(author_url)
   ON TABLE appstore.plugins
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_w_efb9fb3e23 | type: PERMISSION --
GRANT UPDATE(logo)
   ON TABLE appstore.plugins
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_w_d661d81fd2 | type: PERMISSION --
GRANT UPDATE(logo_dark)
   ON TABLE appstore.plugins
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_w_64b5a35451 | type: PERMISSION --
GRANT UPDATE(listing_draft)
   ON TABLE appstore.plugins
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_r_55abf03dc9 | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.plugin_definitions
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_w_1828d4a177 | type: PERMISSION --
GRANT UPDATE(status)
   ON TABLE appstore.plugin_definitions
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_w_e7370906e9 | type: PERMISSION --
GRANT UPDATE(published)
   ON TABLE appstore.plugin_definitions
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_r_f165ddaba3 | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.submissions
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_w_9153607b55 | type: PERMISSION --
GRANT UPDATE(reviewer_user_id)
   ON TABLE appstore.submissions
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_w_1066fc42d8 | type: PERMISSION --
GRANT UPDATE(reviewed)
   ON TABLE appstore.submissions
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_w_bf2e75bd96 | type: PERMISSION --
GRANT UPDATE(closed)
   ON TABLE appstore.submissions
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_w_32d8da87e3 | type: PERMISSION --
GRANT UPDATE(rejection_reason)
   ON TABLE appstore.submissions
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_w_6a8ec3d2b0 | type: PERMISSION --
GRANT UPDATE(feedback)
   ON TABLE appstore.submissions
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_r_eda1398348 | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.categories
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_ra_df7e1a526f | type: PERMISSION --
GRANT SELECT,INSERT
   ON TABLE appstore.tags
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_rad_ad567998bf | type: PERMISSION --
GRANT SELECT,INSERT,DELETE
   ON TABLE appstore.plugins_tags
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_rad_297c355a5c | type: PERMISSION --
GRANT SELECT,INSERT,DELETE
   ON TABLE appstore.categories_plugins
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_raw_689359c81c | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE appstore.plugin_features
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_raw_c99f147b37 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE appstore.plugin_documentation_links
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_r_cec9f7e17e | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.plugin_labels
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_r_b6d3ca0302 | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.organizations
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: "grant_U_7413d9a388" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA dcim
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_r_23b703665a | type: PERMISSION --
GRANT SELECT(id)
   ON TABLE dcim.users
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: grant_r_cfcee38721 | type: PERMISSION --
GRANT SELECT(name)
   ON TABLE dcim.users
   TO fun_marketplace_admin_api;

-- ddl-end --


-- object: "grant_U_2ff84b3919" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA dcim
   TO fun_dcim_authn_api;

-- ddl-end --


-- object: grant_r_737d11721a | type: PERMISSION --
GRANT SELECT
   ON TABLE dcim.users
   TO fun_dcim_authn_api;

-- ddl-end --


-- object: grant_aw_6ec0c94e69 | type: PERMISSION --
GRANT INSERT(name),UPDATE(name)
   ON TABLE dcim.users
   TO fun_dcim_authn_api;

-- ddl-end --


-- object: grant_a_d8bdd69736 | type: PERMISSION --
GRANT INSERT(external_ref)
   ON TABLE dcim.users
   TO fun_dcim_authn_api;

-- ddl-end --


-- object: grant_aw_a274691c4e | type: PERMISSION --
GRANT INSERT(email),UPDATE(email)
   ON TABLE dcim.users
   TO fun_dcim_authn_api;

-- ddl-end --


-- object: "grant_U_96a91fdbd5" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA appstore
   TO fun_marketplace_install_api;

-- ddl-end --


-- object: "grant_U_bd73dce444" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA tenant
   TO fun_marketplace_install_api;

-- ddl-end --


-- object: grant_r_88c05f497f | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.plugins
   TO fun_marketplace_install_api;

-- ddl-end --


-- object: grant_r_d5f33741a9 | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.plugin_definitions
   TO fun_marketplace_install_api;

-- ddl-end --


-- object: grant_r_ebe677d42c | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.plugin_allowed_organizations
   TO fun_marketplace_install_api;

-- ddl-end --


-- object: grant_r_44a483cb74 | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.plugin_labels
   TO fun_marketplace_install_api;

-- ddl-end --


-- object: grant_r_83640e916f | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.plugin_features
   TO fun_marketplace_install_api;

-- ddl-end --


-- object: grant_r_884eaf4227 | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.plugin_documentation_links
   TO fun_marketplace_install_api;

-- ddl-end --


-- object: grant_r_d18a121757 | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.tags
   TO fun_marketplace_install_api;

-- ddl-end --


-- object: grant_r_84433ab19d | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.plugins_tags
   TO fun_marketplace_install_api;

-- ddl-end --


-- object: grant_r_cd29837d32 | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.categories
   TO fun_marketplace_install_api;

-- ddl-end --


-- object: grant_r_547fcea073 | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.categories_plugins
   TO fun_marketplace_install_api;

-- ddl-end --


-- object: grant_r_85608fa31c | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.organizations
   TO fun_marketplace_install_api;

-- ddl-end --


-- object: "grant_U_2343bc0eee" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA tenant
   TO fun_platform_public_api,fun_platform_admin_api;

-- ddl-end --


-- object: "revoke_X_d61259af8f" | type: PERMISSION --
REVOKE EXECUTE
   ON FUNCTION tenant.platform_overview()
   FROM PUBLIC;

-- ddl-end --


-- object: "grant_X_ac0f652a8e" | type: PERMISSION --
GRANT EXECUTE
   ON FUNCTION tenant.platform_overview()
   TO fun_platform_public_api;

-- ddl-end --


-- object: grant_raw_c8cd23765f | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE tenant.cluster_snapshots
   TO fun_cluster_worker;

-- ddl-end --


-- object: grant_raw_59c7e43e54 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE tenant.node_pool_snapshots
   TO fun_cluster_worker;

-- ddl-end --


-- object: grant_raw_07aa0d1978 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE tenant.namespace_snapshots
   TO fun_cluster_worker;

-- ddl-end --


-- object: grant_raw_d04e798862 | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE tenant.gardener_shoots
   TO fun_cluster_worker;

-- ddl-end --


-- object: grant_r_249f048c1b | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.organizations
   TO fun_platform_admin_api;

-- ddl-end --


-- object: grant_r_8b10f6852a | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.clusters
   TO fun_platform_admin_api;

-- ddl-end --


-- object: grant_r_d5fefdcc55 | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.node_pools
   TO fun_platform_admin_api;

-- ddl-end --


-- object: grant_r_c80aef7457 | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.projects
   TO fun_platform_admin_api;

-- ddl-end --


-- object: grant_r_4f38499348 | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.namespaces
   TO fun_platform_admin_api;

-- ddl-end --


-- object: grant_r_301f3dc1f0 | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.cluster_snapshots
   TO fun_platform_admin_api;

-- ddl-end --


-- object: grant_r_d730526bee | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.node_pool_snapshots
   TO fun_platform_admin_api;

-- ddl-end --


-- object: grant_r_2d459addd3 | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.node_pool_snapshots
   TO fun_fundament_api;

-- ddl-end --


-- object: grant_r_d42dd4618b | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.namespace_snapshots
   TO fun_platform_admin_api;

-- ddl-end --


-- object: grant_r_8659ef073b | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.gardener_shoots
   TO fun_platform_admin_api;

-- ddl-end --


-- object: grant_r_e64e1d73e4 | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.cluster_sync_state
   TO fun_platform_admin_api;

-- ddl-end --


-- object: grant_r_ce19786afd | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.cluster_outbox
   TO fun_platform_admin_api;

-- ddl-end --


-- object: grant_raw_aeb84926bf | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE tenant.drift_findings
   TO fun_cluster_worker;

-- ddl-end --


-- object: grant_r_a77ce23fcb | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.drift_findings
   TO fun_platform_admin_api;

-- ddl-end --


-- object: grant_raw_9abe38e04a | type: PERMISSION --
GRANT SELECT,INSERT,UPDATE
   ON TABLE tenant.worker_heartbeats
   TO fun_cluster_worker;

-- ddl-end --


-- object: grant_r_ac584b3312 | type: PERMISSION --
GRANT SELECT
   ON TABLE tenant.worker_heartbeats
   TO fun_platform_admin_api;

-- ddl-end --


-- object: "grant_U_2f84a2e8d2" | type: PERMISSION --
GRANT USAGE
   ON SCHEMA appstore
   TO fun_marketplace_analysis_worker;

-- ddl-end --


-- object: grant_r_82b78eda4a | type: PERMISSION --
GRANT SELECT(id)
   ON TABLE appstore.plugin_definitions
   TO fun_marketplace_analysis_worker;

-- ddl-end --


-- object: grant_r_24706dbb31 | type: PERMISSION --
GRANT SELECT(image)
   ON TABLE appstore.plugin_definitions
   TO fun_marketplace_analysis_worker;

-- ddl-end --


-- object: grant_r_57960a8cde | type: PERMISSION --
GRANT SELECT(status)
   ON TABLE appstore.plugin_definitions
   TO fun_marketplace_analysis_worker;

-- ddl-end --


-- object: grant_r_0e4ba568bb | type: PERMISSION --
GRANT SELECT(deleted)
   ON TABLE appstore.plugin_definitions
   TO fun_marketplace_analysis_worker;

-- ddl-end --


-- object: grant_r_4beefee2c7 | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.plugin_image_analyses
   TO fun_marketplace_analysis_worker;

-- ddl-end --


-- object: grant_a_96ff16af41 | type: PERMISSION --
GRANT INSERT(plugin_definition_id)
   ON TABLE appstore.plugin_image_analyses
   TO fun_marketplace_analysis_worker;

-- ddl-end --


-- object: grant_w_84de7c4138 | type: PERMISSION --
GRANT UPDATE(status)
   ON TABLE appstore.plugin_image_analyses
   TO fun_marketplace_analysis_worker;

-- ddl-end --


-- object: grant_w_d56e8f7071 | type: PERMISSION --
GRANT UPDATE(status_info)
   ON TABLE appstore.plugin_image_analyses
   TO fun_marketplace_analysis_worker;

-- ddl-end --


-- object: grant_w_333144fbb6 | type: PERMISSION --
GRANT UPDATE(retries)
   ON TABLE appstore.plugin_image_analyses
   TO fun_marketplace_analysis_worker;

-- ddl-end --


-- object: grant_w_6252100160 | type: PERMISSION --
GRANT UPDATE(retry_after)
   ON TABLE appstore.plugin_image_analyses
   TO fun_marketplace_analysis_worker;

-- ddl-end --


-- object: grant_w_715c63d09d | type: PERMISSION --
GRANT UPDATE(image_digest)
   ON TABLE appstore.plugin_image_analyses
   TO fun_marketplace_analysis_worker;

-- ddl-end --


-- object: grant_w_c077b7f588 | type: PERMISSION --
GRANT UPDATE(platform)
   ON TABLE appstore.plugin_image_analyses
   TO fun_marketplace_analysis_worker;

-- ddl-end --


-- object: grant_w_e21cab0721 | type: PERMISSION --
GRANT UPDATE(platforms)
   ON TABLE appstore.plugin_image_analyses
   TO fun_marketplace_analysis_worker;

-- ddl-end --


-- object: grant_w_a80784ccf7 | type: PERMISSION --
GRANT UPDATE(packages)
   ON TABLE appstore.plugin_image_analyses
   TO fun_marketplace_analysis_worker;

-- ddl-end --


-- object: grant_w_5b98696977 | type: PERMISSION --
GRANT UPDATE(files)
   ON TABLE appstore.plugin_image_analyses
   TO fun_marketplace_analysis_worker;

-- ddl-end --


-- object: grant_w_f23748d37e | type: PERMISSION --
GRANT UPDATE(files_truncated)
   ON TABLE appstore.plugin_image_analyses
   TO fun_marketplace_analysis_worker;

-- ddl-end --


-- object: grant_w_54c84f5454 | type: PERMISSION --
GRANT UPDATE(sbom)
   ON TABLE appstore.plugin_image_analyses
   TO fun_marketplace_analysis_worker;

-- ddl-end --


-- object: grant_w_572086c9f1 | type: PERMISSION --
GRANT UPDATE(analyzed)
   ON TABLE appstore.plugin_image_analyses
   TO fun_marketplace_analysis_worker;

-- ddl-end --


-- object: grant_r_8018d9484e | type: PERMISSION --
GRANT SELECT
   ON TABLE appstore.plugin_image_analyses
   TO fun_marketplace_admin_api;

-- ddl-end --



