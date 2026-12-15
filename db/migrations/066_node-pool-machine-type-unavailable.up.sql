SET SESSION statement_timeout = 3000;
SET SESSION lock_timeout = 3000;

/* Hazards:
 - HAS_UNTRACKABLE_DEPENDENCIES: Dependencies, i.e. other functions used in the function body, of non-sql functions cannot be tracked. As a result, we cannot guarantee that function dependencies are ordered properly relative to this statement. For adds, this means you need to ensure that all functions this function depends on are created/altered before this statement.
*/
CREATE OR REPLACE FUNCTION tenant.node_pools_tr_verify_quota()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER COST 1
AS $function$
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
$function$
;
