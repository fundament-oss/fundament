import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import {
  ClusterSnapshotSchema,
  ClusterStatus,
  DriftKind,
  WorkerHeartbeatSchema,
} from '../../generated/fleet/v1/fleet_pb';
import {
  autoscalingText,
  clusterTag,
  countedColor,
  countedText,
  countingNote,
  driftKindTag,
  formatCores,
  formatMemory,
  isCounted,
  lastPass,
  nodesText,
  observed,
  poolFlag,
  timeAgo,
} from './fleet-format';

const now = new Date('2026-10-14T14:00:00Z');
const ago = (ms: number) => new Date(now.getTime() - ms);

describe('clusterTag', () => {
  it('names every status the way the console does', () => {
    expect(clusterTag({ status: ClusterStatus.RUNNING })).toEqual({
      text: 'Running',
      color: 'success',
    });
    expect(clusterTag({ status: ClusterStatus.UNHEALTHY }).color).toBe('critical');
    expect(clusterTag({ status: ClusterStatus.STARTING }).color).toBe('neutral');
    expect(clusterTag({ status: ClusterStatus.UPGRADING }).text).toBe('Upgrading');
    expect(clusterTag({ status: ClusterStatus.ERROR }).color).toBe('critical');
    expect(clusterTag({ status: ClusterStatus.LOST }).color).toBe('critical');
  });
});

describe('driftKindTag', () => {
  it('names every kind', () => {
    [
      DriftKind.SHOOT_WITHOUT_CLUSTER,
      DriftKind.SHOOT_OF_DELETED_CLUSTER,
      DriftKind.CLUSTER_WITHOUT_SHOOT,
      DriftKind.KUBERNETES_VERSION_MISMATCH,
      DriftKind.SHOOT_INVALID_CLUSTER_ID,
    ].forEach((kind) => expect(driftKindTag(kind).text).not.toBe('Unknown'));
  });
});

describe('timeAgo', () => {
  it('rounds to the largest sensible unit', () => {
    expect(timeAgo(ago(20_000), now)).toBe('just now');
    expect(timeAgo(ago(4 * 60_000), now)).toBe('4 min ago');
    expect(timeAgo(ago(3 * 3_600_000), now)).toBe('3 h ago');
    expect(timeAgo(ago(3 * 86_400_000), now)).toBe('3 d ago');
  });
});

describe('observed', () => {
  it('flags never and too long ago as stale', () => {
    expect(observed(undefined, 2700, now)).toEqual({ text: 'Never', stale: true });
    expect(observed(timestampFromDate(ago(60 * 60_000)), 2700, now).stale).toBe(true);
    expect(observed(timestampFromDate(ago(10 * 60_000)), 2700, now)).toEqual({
      text: '10 min ago',
      stale: false,
    });
  });
});

describe('lastPass', () => {
  it('marks a pass overdue after three missed intervals', () => {
    const heartbeat = (ms: number) =>
      create(WorkerHeartbeatSchema, {
        lastPass: timestampFromDate(ago(ms)),
        intervalSeconds: 300,
      });
    expect(lastPass(undefined, now)).toBeUndefined();
    expect(lastPass(create(WorkerHeartbeatSchema, { intervalSeconds: 300 }), now)).toBeUndefined();
    expect(lastPass(heartbeat(4 * 60_000), now)).toBe('4 min ago');
    expect(lastPass(heartbeat(3 * 3_600_000), now)).toBe('3 h ago (overdue)');
  });
});

describe('node counts', () => {
  it('says what each number is', () => {
    expect(nodesText({ nodes: 4, nodesReady: 3 })).toBe('4 (3 ready)');
    expect(autoscalingText(2, 6)).toBe('2–6');
    expect(autoscalingText(3, 3)).toBe('3 (fixed)');
  });
});

describe('counted', () => {
  const snapshot = create(ClusterSnapshotSchema, {
    observed: timestampFromDate(ago(8 * 60_000)),
    nodes: 2,
  });

  it('counts the clusters whose shoot is ready, whatever their health', () => {
    [
      ClusterStatus.RUNNING,
      ClusterStatus.STARTING,
      ClusterStatus.UPGRADING,
      ClusterStatus.UNHEALTHY,
    ].forEach((status) => expect(isCounted(status)).toBe(true));
    [
      ClusterStatus.PROVISIONING,
      ClusterStatus.ERROR,
      ClusterStatus.LOST,
      ClusterStatus.DELETING,
      ClusterStatus.STOPPED,
    ].forEach((status) => expect(isCounted(status)).toBe(false));
  });

  it('tells current numbers from the last ones seen', () => {
    expect(countedText({ status: ClusterStatus.RUNNING, snapshot }, now)).toBe('counted 8 min ago');
    expect(countedText({ status: ClusterStatus.LOST, snapshot }, now)).toBe('last seen 8 min ago');
    expect(countedColor({ status: ClusterStatus.RUNNING, stale: false })).toBeNull();
    expect(countedColor({ status: ClusterStatus.RUNNING, stale: true })).toBe('warning');
    expect(countedColor({ status: ClusterStatus.LOST, stale: false })).toBe('secondary');
  });

  it('expects a count only of a cluster that is counted', () => {
    const never = { snapshot: undefined };
    expect(countedText({ ...never, status: ClusterStatus.STARTING }, now)).toBe('not counted yet');
    expect(countedText({ ...never, status: ClusterStatus.PROVISIONING }, now)).toBe('');
  });

  it('names the interval the inventory recorded', () => {
    const every = (intervalSeconds: number) =>
      countingNote(create(WorkerHeartbeatSchema, { intervalSeconds }));
    expect(every(900)).toContain('are counted every 15 minutes, on ready clusters only.');
    expect(every(60)).toContain('are counted every minute, on');
    expect(every(30)).toContain('are counted every 30 seconds, on');
    expect(every(90)).toContain('are counted every 90 seconds, on');
    expect(countingNote(undefined)).toContain('are counted, on');
  });
});

describe('capacity', () => {
  it('formats cores and memory', () => {
    expect(formatCores(3920n)).toBe('3.9 cores');
    expect(formatCores(96000n)).toBe('96 cores');
    expect(formatMemory(512n)).toBe('512 MiB');
    expect(formatMemory(16384n)).toBe('16 GiB');
    expect(formatMemory(3n * 1024n * 1024n)).toBe('3.0 TiB');
  });
});

describe('poolFlag', () => {
  const seen = timestampFromDate(now);

  it('flags a pool below its minimum, at its maximum or above it', () => {
    expect(poolFlag({ nodes: 1, autoscaleMin: 2, autoscaleMax: 5, observed: seen })?.text).toBe(
      'Below minimum',
    );
    expect(poolFlag({ nodes: 5, autoscaleMin: 1, autoscaleMax: 5, observed: seen })?.text).toBe(
      'At maximum',
    );
    expect(poolFlag({ nodes: 3, autoscaleMin: 1, autoscaleMax: 5, observed: seen })).toBeNull();
    expect(poolFlag({ nodes: 6, autoscaleMin: 1, autoscaleMax: 5, observed: seen })?.text).toBe(
      'Above maximum',
    );
  });

  it('leaves a fixed-size pool at its size alone', () => {
    expect(poolFlag({ nodes: 3, autoscaleMin: 3, autoscaleMax: 3, observed: seen })).toBeNull();
    expect(poolFlag({ nodes: 2, autoscaleMin: 3, autoscaleMax: 3, observed: seen })?.text).toBe(
      'Below minimum',
    );
    expect(poolFlag({ nodes: 4, autoscaleMin: 3, autoscaleMax: 3, observed: seen })?.text).toBe(
      'Above maximum',
    );
  });

  it('says nothing about a pool that was never observed', () => {
    expect(
      poolFlag({ nodes: 0, autoscaleMin: 2, autoscaleMax: 5, observed: undefined }),
    ).toBeNull();
  });
});
