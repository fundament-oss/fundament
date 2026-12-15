import { fitColumns } from '../shared/fitted-columns';

// The columns of the Platform section's tables, in the order they are shown.
// A higher rank goes first when the table narrows. DCIM's pages stop growing
// at a table of 1280px, so a whole table has to fit in that.

export const ORGANIZATION_COLUMNS = fitColumns({
  organization: { min: 160, grow: 1 },
  clusters: { min: 80 },
  unhealthy: { min: 90, rank: 2 },
  nodes: { min: 130, rank: 1 },
  pods: { min: 70, rank: 3 },
  namespaces: { min: 110, rank: 4 },
});

export const CLUSTER_COLUMNS = fitColumns({
  name: { min: 140, grow: 1 },
  status: { min: 120 },
  kubernetes: { min: 90, rank: 5 },
  region: { min: 100, rank: 7 },
  nodes: { min: 150, rank: 1 },
  autoscaling: { min: 100, rank: 2 },
  pods: { min: 140, rank: 3 },
  capacity: { min: 110, rank: 4 },
  created: { min: 100, rank: 8 },
  observed: { min: 120, rank: 6 },
});

const NODE_POOL_COUNTS = {
  name: { min: 110, grow: 1 },
  machineType: { min: 130, rank: 4 },
  min: { min: 48, rank: 3 },
  max: { min: 48, rank: 3 },
  nodes: { min: 60 },
  ready: { min: 60, rank: 1 },
};

const NODE_POOL_FLAG = { flag: { min: 120 } };

export const NODE_POOL_COLUMNS = fitColumns({ ...NODE_POOL_COUNTS, ...NODE_POOL_FLAG });

/** With how many machines of the pool's type are free, where that is known. */
export const NODE_POOL_COLUMNS_AVAILABLE = fitColumns({
  ...NODE_POOL_COUNTS,
  available: { min: 80, rank: 2 },
  ...NODE_POOL_FLAG,
});

export const NAMESPACE_COLUMNS = fitColumns({
  project: { min: 140, grow: 1, rank: 1 },
  namespace: { min: 140, grow: 1 },
  pods: { min: 70 },
  observed: { min: 120 },
});

export const DRIFT_COLUMNS = fitColumns({
  kind: { min: 200 },
  organization: { min: 140, grow: 1, rank: 2 },
  subject: { min: 160, grow: 1 },
  since: { min: 100, rank: 1 },
  detail: { min: 200, grow: 2, rank: 3 },
});
