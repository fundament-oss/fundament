import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import {
  ClusterStatus,
  DriftKind,
  type ClusterSummary,
  type NodePool,
  type WorkerHeartbeat,
} from '../../generated/fleet/v1/fleet_pb';

/** The colours a tag takes here: the semantic four only. */
export type TagColor = 'neutral' | 'success' | 'warning' | 'critical';

export interface Tag {
  text: string;
  color: TagColor;
}

/** One tag for a cluster: its status, as the console shows it. */
export function clusterTag(cluster: Pick<ClusterSummary, 'status'>): Tag {
  switch (cluster.status) {
    case ClusterStatus.RUNNING:
      return { text: 'Running', color: 'success' };
    case ClusterStatus.STARTING:
      return { text: 'Starting', color: 'neutral' };
    case ClusterStatus.UPGRADING:
      return { text: 'Upgrading', color: 'warning' };
    case ClusterStatus.UNHEALTHY:
      return { text: 'Unhealthy', color: 'critical' };
    case ClusterStatus.PROVISIONING:
      return { text: 'Provisioning', color: 'neutral' };
    case ClusterStatus.ERROR:
      return { text: 'Error', color: 'critical' };
    case ClusterStatus.LOST:
      return { text: 'Lost', color: 'critical' };
    case ClusterStatus.DELETING:
      return { text: 'Deleting', color: 'neutral' };
    case ClusterStatus.STOPPED:
      return { text: 'Stopped', color: 'neutral' };
    case ClusterStatus.UNSPECIFIED:
      return { text: 'Unknown', color: 'neutral' };
    default:
      throw new Error(`unhandled cluster status ${cluster.status satisfies never}`);
  }
}

export function driftKindTag(kind: DriftKind): Tag {
  switch (kind) {
    case DriftKind.SHOOT_WITHOUT_CLUSTER:
      return { text: 'Shoot without cluster', color: 'critical' };
    case DriftKind.SHOOT_OF_DELETED_CLUSTER:
      return { text: 'Shoot of deleted cluster', color: 'warning' };
    case DriftKind.CLUSTER_WITHOUT_SHOOT:
      return { text: 'Cluster without shoot', color: 'critical' };
    case DriftKind.KUBERNETES_VERSION_MISMATCH:
      return { text: 'Version mismatch', color: 'warning' };
    case DriftKind.SHOOT_INVALID_CLUSTER_ID:
      return { text: 'Invalid cluster label', color: 'critical' };
    case DriftKind.UNSPECIFIED:
      return { text: 'Unknown', color: 'neutral' };
    default:
      throw new Error(`unhandled drift kind ${kind satisfies never}`);
  }
}

/** "just now", "4 min ago", "3 h ago", "2 d ago". */
export function timeAgo(at: Date, now: Date): string {
  const seconds = Math.max(0, Math.round((now.getTime() - at.getTime()) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

export interface Observed {
  text: string;
  /** Older than three inventory intervals, or never observed. */
  stale: boolean;
}

/** When something was last observed, and whether that is too long ago. */
export function observed(
  at: Timestamp | undefined,
  staleAfterSeconds: number,
  now: Date,
): Observed {
  if (!at) return { text: 'Never', stale: true };
  const date = timestampDate(at);
  return {
    text: timeAgo(date, now),
    stale: now.getTime() - date.getTime() > staleAfterSeconds * 1000,
  };
}

/** How many of its own intervals a loop may miss before its last pass is
 *  overdue: the rule the API applies to snapshots. */
const OVERDUE_AFTER_INTERVALS = 3;

/** When a cluster-worker loop last completed a pass, marked overdue once it
 *  has missed three of its intervals. A pass that fails to record what it saw
 *  records no heartbeat either, so this is where a failing loop shows. */
export function lastPass(heartbeat: WorkerHeartbeat | undefined, now: Date): string | undefined {
  if (!heartbeat?.lastPass) return undefined;
  const { text, stale } = observed(
    heartbeat.lastPass,
    OVERDUE_AFTER_INTERVALS * heartbeat.intervalSeconds,
    now,
  );
  return stale ? `${text} (overdue)` : text;
}

/** Millicores as cores, one decimal below ten. */
export function formatCores(milli: bigint): string {
  const cores = Number(milli) / 1000;
  return `${cores < 10 ? cores.toFixed(1) : Math.round(cores)} cores`;
}

/** Mebibytes in the largest unit that keeps a number of at least one. */
export function formatMemory(mebibytes: bigint): string {
  const mi = Number(mebibytes);
  if (mi >= 1024 * 1024) return `${(mi / 1024 / 1024).toFixed(1)} TiB`;
  if (mi >= 1024) return `${Math.round(mi / 1024)} GiB`;
  return `${mi} MiB`;
}

/** A day, the way the rest of DCIM writes dates. */
export function formatDate(at: Timestamp | undefined): string {
  return at ? timestampDate(at).toISOString().slice(0, 10) : '';
}

/** "4 (3 ready)": the nodes present, and how many of them are ready. */
export function nodesText(counts: { nodes: number; nodesReady: number }): string {
  return `${counts.nodes} (${counts.nodesReady} ready)`;
}

/** "2–6": what the autoscaler may make of the node pools, or their fixed size. */
export function autoscalingText(min: number, max: number): string {
  return min === max ? `${min} (fixed)` : `${min}–${max}`;
}

/** Whether a cluster in this status is still being counted. The inventory reads
 *  ready shoots only, and the API's totals leave the rest out: what is stored
 *  about any other cluster is the last that was seen of it. These are the
 *  statuses common/clusterstatus derives from a ready shoot. */
export function isCounted(status: ClusterStatus): boolean {
  switch (status) {
    case ClusterStatus.RUNNING:
    case ClusterStatus.STARTING:
    case ClusterStatus.UPGRADING:
    case ClusterStatus.UNHEALTHY:
      return true;
    case ClusterStatus.PROVISIONING:
    case ClusterStatus.ERROR:
    case ClusterStatus.LOST:
    case ClusterStatus.DELETING:
    case ClusterStatus.STOPPED:
    case ClusterStatus.UNSPECIFIED:
      return false;
    default:
      throw new Error(`unhandled cluster status ${status satisfies never}`);
  }
}

/** How old a cluster's numbers are: "counted 4 min ago", or "last seen 8 min
 *  ago" for a cluster nobody counts anymore. */
export function countedText(
  cluster: Pick<ClusterSummary, 'status' | 'snapshot'>,
  now: Date,
): string {
  const counted = isCounted(cluster.status);
  const at = cluster.snapshot?.observed;
  if (!at) return counted ? 'not counted yet' : '';
  return `${counted ? 'counted' : 'last seen'} ${timeAgo(timestampDate(at), now)}`;
}

/** The colour of a cluster's numbers: grey once they are only the last that was
 *  seen, a warning when a cluster that should be counted has not been. */
export function countedColor(
  cluster: Pick<ClusterSummary, 'status' | 'stale'>,
): 'secondary' | 'warning' | null {
  if (!isCounted(cluster.status)) return 'secondary';
  return cluster.stale ? 'warning' : null;
}

/** " every 15 minutes", or in seconds for an interval that is no whole number of
 *  minutes. Empty when the interval is not known. */
function everyText(seconds: number): string {
  if (seconds <= 0) return '';
  const [count, unit] = seconds % 60 === 0 ? [seconds / 60, 'minute'] : [seconds, 'second'];
  return count === 1 ? ` every ${unit}` : ` every ${count} ${unit}s`;
}

/** What the numbers cover and how often they move: they lag behind the rest of
 *  the page, which follows the database. */
export function countingNote(inventory: WorkerHeartbeat | undefined): string {
  const every = everyText(inventory?.intervalSeconds ?? 0);
  return `Nodes, pods and capacity are counted${every}, on ready clusters only. Status and autoscaling show changes within a minute.`;
}

/** Where a node pool stands against its own bounds. A fixed-size pool
 *  (minimum equals maximum) at its size is where it should be, not at a limit;
 *  one above its size is flagged like any other pool. */
export function poolFlag(
  pool: Pick<NodePool, 'nodes' | 'autoscaleMin' | 'autoscaleMax' | 'observed'>,
): Tag | null {
  if (!pool.observed) return null;
  if (pool.nodes < pool.autoscaleMin) return { text: 'Below minimum', color: 'warning' };
  if (pool.nodes > pool.autoscaleMax) return { text: 'Above maximum', color: 'warning' };
  if (pool.autoscaleMin === pool.autoscaleMax) return null;
  if (pool.nodes === pool.autoscaleMax) return { text: 'At maximum', color: 'warning' };
  return null;
}
