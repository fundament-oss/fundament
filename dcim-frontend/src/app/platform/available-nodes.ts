import type { PartitionCapacity } from '../bare-metal/metal-metrics';

/** Machines metal-stack can still hand out, per machine size. */
export type FreeMachines = ReadonlyMap<string, number>;

/** Free machines per size, summed over the partitions: a node pool's machine
 *  type is a metal-stack size, but its region names no partition. */
export function freeMachines(
  partitions: Pick<PartitionCapacity, 'size' | 'allocatable'>[],
): FreeMachines {
  const free = new Map<string, number>();
  partitions.forEach(({ size, allocatable }) =>
    free.set(size, (free.get(size) ?? 0) + allocatable),
  );
  return free;
}

export interface AvailableNodes {
  count: number;
  machineTypes: string[];
}

/** The nodes a cluster's pools could still get: the free machines of their
 *  types, each type once. Undefined when metal-stack knows none of them. */
export function availableNodes(
  pools: { machineType: string }[],
  free: FreeMachines,
): AvailableNodes | undefined {
  const machineTypes = [...new Set(pools.map((pool) => pool.machineType))]
    .filter((type) => free.has(type))
    .sort((a, b) => a.localeCompare(b));
  if (machineTypes.length === 0) return undefined;
  return {
    count: machineTypes.reduce((sum, type) => sum + (free.get(type) ?? 0), 0),
    machineTypes,
  };
}
