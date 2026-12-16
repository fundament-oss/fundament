import {
  ChangeDetectionStrategy,
  Component,
  computed,
  CUSTOM_ELEMENTS_SCHEMA,
  effect,
  inject,
  OnDestroy,
  OnInit,
  signal,
  TemplateRef,
  untracked,
  viewChild,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, convertToParamMap, Router } from '@angular/router';
import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import type { ClusterStatus, ClusterSummary, DriftKind } from '../../generated/fleet/v1/fleet_pb';
import SecondaryNavService from '../shell/secondary-nav.service';
import opensElsewhere from '../shared/opens-elsewhere';
import { ConfigService } from '../config.service';
import MetalMetricsService from '../bare-metal/metal-metrics.service';
import FittedColumnsDirective from '../shared/fitted-columns.directive';
import PlatformApiService from './platform-api.service';
import { availableNodes, freeMachines } from './available-nodes';
import {
  autoscalingText,
  clusterTag,
  countedColor,
  countedText,
  countingNote,
  driftKindTag,
  formatCores,
  formatDate,
  formatMemory,
  isCounted,
  lastPass,
  nodesText,
  observed,
  poolFlag,
  timeAgo,
} from './fleet-format';
import {
  CLUSTER_COLUMNS,
  DRIFT_COLUMNS,
  NAMESPACE_COLUMNS,
  NODE_POOL_COLUMNS,
  NODE_POOL_COLUMNS_AVAILABLE,
  ORGANIZATION_COLUMNS,
} from './platform-columns';
import {
  clusterPath,
  findingPath,
  organizationPath,
  platformPath,
  platformViewOf,
  type PlatformView,
} from './platform-views';
import {
  ALL,
  clusterStatusOptions,
  countText,
  driftKindOptions,
  filterClusters,
  filterFindings,
  filterOrganizations,
} from './platform-filters';

/** How often the page reads the fleet again while it is open. The snapshots
 *  themselves change once per collection interval. */
const REFRESH_INTERVAL_MS = 60_000;

/** A number above the overview's table, with what it means underneath. */
interface Tile {
  label: string;
  value: string;
  caption?: string;
}

/**
 * The Platform section (FUN-23): every organization's clusters as Fundament
 * staff see them. Counts come from the snapshots cluster-worker stores, so
 * each number carries when it was observed; drift is what cluster-worker's
 * reconcile loop found the database and Gardener to disagree on.
 *
 * Read-only, all of it: what to change about a cluster is the organization's
 * call, made in their console.
 */
@Component({
  selector: 'app-platform',
  changeDetection: ChangeDetectionStrategy.OnPush,
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  imports: [NgTemplateOutlet, FittedColumnsDirective],
  templateUrl: './platform.html',
})
export default class PlatformComponent implements OnInit, OnDestroy {
  protected readonly api = inject(PlatformApiService);

  private readonly metalMetrics = inject(MetalMetricsService);

  private readonly secondaryNav = inject(SecondaryNavService);

  private readonly router = inject(Router);

  private readonly route = inject(ActivatedRoute);

  private readonly navTemplate = viewChild<TemplateRef<unknown>>('secondaryNav');

  private readonly params = toSignal(this.route.paramMap, {
    initialValue: convertToParamMap({}),
  });

  protected readonly configured = !!inject(ConfigService).getConfig().platformApiUrl;

  protected readonly view = computed(() => platformViewOf(this.params()));

  /** What "ago" is measured against; moves on every refresh. */
  protected readonly now = signal(new Date());

  private refreshTimer?: ReturnType<typeof setInterval>;

  protected readonly clusterTag = clusterTag;

  protected readonly driftKindTag = driftKindTag;

  protected readonly formatCores = formatCores;

  protected readonly formatMemory = formatMemory;

  protected readonly poolFlag = poolFlag;

  protected readonly date = formatDate;

  protected readonly nodesText = nodesText;

  protected readonly autoscalingText = autoscalingText;

  protected readonly isCounted = isCounted;

  protected readonly countedColor = countedColor;

  protected readonly organizationColumns = ORGANIZATION_COLUMNS;

  protected readonly clusterColumns = CLUSTER_COLUMNS;

  protected readonly nodePoolColumns = NODE_POOL_COLUMNS;

  protected readonly nodePoolColumnsAvailable = NODE_POOL_COLUMNS_AVAILABLE;

  protected readonly namespaceColumns = NAMESPACE_COLUMNS;

  protected readonly driftColumns = DRIFT_COLUMNS;

  protected readonly organizationPath = organizationPath;

  protected readonly clusterPath = clusterPath;

  protected readonly findingPath = findingPath;

  protected readonly overviewPath = platformPath({ kind: 'overview' });

  protected readonly driftPath = platformPath({ kind: 'drift' });

  protected readonly title = computed(() => {
    const view = this.view();
    switch (view.kind) {
      case 'overview':
        return 'Platform';
      case 'drift':
        return 'Drift';
      case 'organization':
        return this.api.organization()?.alias || 'Organization';
      case 'cluster':
        return this.api.cluster()?.cluster?.name || 'Cluster';
      default: {
        const unhandled: never = view;
        throw new Error(`unhandled platform view ${JSON.stringify(unhandled)}`);
      }
    }
  });

  /** The tiles above the overview's table. */
  protected readonly tiles = computed<Tile[]>(() => {
    const s = this.api.summary();
    if (!s) return [];
    const counted = this.counted();
    const tiles: Tile[] = [
      { label: 'Organizations', value: String(s.organizations) },
      { label: 'Clusters', value: String(s.clusters) },
      { label: 'Unhealthy', value: String(s.clustersUnhealthy) },
      { label: 'Updating', value: String(s.clustersUpdating) },
      { label: 'Nodes', value: String(s.nodes), caption: `${s.nodesReady} ready, ${counted}` },
    ];
    const free = this.freeMachines();
    if (free) {
      tiles.push({
        label: 'Available nodes',
        value: String([...free.values()].reduce((sum, count) => sum + count, 0)),
        caption: `free machines${this.freeMachinesAge()}`,
      });
    }
    tiles.push(
      { label: 'CPU allocatable', value: formatCores(s.cpuAllocatableM), caption: counted },
      { label: 'Memory allocatable', value: formatMemory(s.memoryAllocatableMi), caption: counted },
      { label: 'Drift findings', value: String(s.driftFindings) },
      { label: 'Stale snapshots', value: String(s.staleSnapshots) },
    );
    return tiles;
  });

  /** How old the fleet-wide sums are. */
  protected readonly counted = computed(() => {
    const pass = lastPass(this.api.summary()?.inventory, this.now());
    return pass ? `counted ${pass}` : 'not counted yet';
  });

  protected readonly countingNote = computed(() => countingNote(this.api.summary()?.inventory));

  /** Free machines per machine type, where metal-stack's metrics are read. */
  protected readonly freeMachines = computed(() => {
    const snapshot = this.metalMetrics.snapshot();
    return snapshot ? freeMachines(snapshot.partitions) : undefined;
  });

  /** A failed read keeps the numbers of the last good one; then they say so. */
  protected readonly freeMachinesAge = computed(() => {
    const snapshot = this.metalMetrics.snapshot();
    if (!snapshot || this.metalMetrics.status() === 'ok') return '';
    return `, seen ${timeAgo(snapshot.collectedAt, this.now())}`;
  });

  /** The nodes the open cluster's pools could still get. */
  protected readonly availableNodes = computed(() => {
    const free = this.freeMachines();
    return free && availableNodes(this.api.cluster()?.nodePools ?? [], free);
  });

  /** How current the findings and snapshots are: cluster-worker's loops
   *  record each pass they complete. */
  protected readonly freshness = computed(() => {
    const summary = this.api.summary();
    const reconcile = lastPass(summary?.reconcile, this.now());
    const inventory = lastPass(summary?.inventory, this.now());
    const drift = reconcile ? `Drift checked ${reconcile}` : 'Drift not checked yet';
    const snapshots = inventory ? `snapshots collected ${inventory}` : 'no snapshots collected yet';
    return `${drift}, ${snapshots}`;
  });

  /** Namespaces under their project, projects without any left out. */
  protected readonly namespaceGroups = computed(() =>
    (this.api.cluster()?.projects ?? []).filter((project) => project.namespaces.length > 0),
  );

  // ── Filters ────────────────────────────────────────────────────────
  // One search per page: it is cleared on the way to another view, so a
  // query typed for organizations never hides that organization's clusters.

  protected readonly ALL = ALL;

  protected readonly searchQuery = signal('');

  protected readonly unhealthyOnly = signal(false);

  protected readonly statusFilter = signal<ClusterStatus | typeof ALL>(ALL);

  protected readonly kindFilter = signal<DriftKind | typeof ALL>(ALL);

  protected readonly filteredOrganizations = computed(() =>
    filterOrganizations(this.api.organizations(), this.searchQuery(), this.unhealthyOnly()),
  );

  protected readonly filteredClusters = computed(() =>
    filterClusters(this.api.clusters(), this.searchQuery(), this.statusFilter()),
  );

  protected readonly filteredFindings = computed(() =>
    filterFindings(this.api.findings(), this.searchQuery(), this.kindFilter()),
  );

  // The menus count within the search results, so each count is what picking
  // that value would leave.
  protected readonly statusOptions = computed(() =>
    clusterStatusOptions(
      filterClusters(this.api.clusters(), this.searchQuery(), ALL),
      this.statusFilter(),
    ),
  );

  protected readonly kindOptions = computed(() =>
    driftKindOptions(
      filterFindings(this.api.findings(), this.searchQuery(), ALL),
      this.kindFilter(),
    ),
  );

  protected readonly statusFilterLabel = computed(() => {
    const status = this.statusFilter();
    return status === ALL ? 'Status' : clusterTag({ status }).text;
  });

  protected readonly kindFilterLabel = computed(() => {
    const kind = this.kindFilter();
    return kind === ALL ? 'Kind' : driftKindTag(kind).text;
  });

  protected readonly organizationCount = computed(() =>
    countText(
      this.filteredOrganizations().length,
      this.api.organizations().length,
      'organization',
      'organizations',
    ),
  );

  protected readonly clusterCount = computed(() =>
    countText(this.filteredClusters().length, this.api.clusters().length, 'cluster', 'clusters'),
  );

  protected readonly findingCount = computed(() =>
    countText(this.filteredFindings().length, this.api.findings().length, 'finding', 'findings'),
  );

  /** Whether anything narrows the list the current view shows. */
  protected readonly filtering = computed(() => {
    if (this.searchQuery().trim()) return true;
    const view = this.view();
    switch (view.kind) {
      case 'overview':
        return this.unhealthyOnly();
      case 'organization':
        return this.statusFilter() !== ALL;
      case 'drift':
        return this.kindFilter() !== ALL;
      case 'cluster':
        return false;
      default: {
        const unhandled: never = view;
        throw new Error(`unhandled platform view ${JSON.stringify(unhandled)}`);
      }
    }
  });

  constructor() {
    effect(() => {
      const template = this.navTemplate();
      if (template) this.secondaryNav.set(template);
    });

    // A parameter change on the same page: load what the new view shows,
    // with nothing left over from the filters of the one before.
    effect(() => {
      const view = this.view();
      untracked(() => {
        this.clearFilters();
        this.loadView(view);
      });
    });
  }

  protected clearFilters(): void {
    this.searchQuery.set('');
    this.unhealthyOnly.set(false);
    this.statusFilter.set(ALL);
    this.kindFilter.set(ALL);
  }

  ngOnInit(): void {
    if (!this.configured) return;
    this.api.loadFleet();
    this.loadFreeMachines();
    this.refreshTimer = setInterval(() => this.refresh(), REFRESH_INTERVAL_MS);
  }

  ngOnDestroy(): void {
    clearInterval(this.refreshTimer);
    const template = this.navTemplate();
    if (template) this.secondaryNav.clear(template);
  }

  protected refresh(): void {
    this.now.set(new Date());
    this.api.loadFleet();
    this.loadFreeMachines();
    this.loadView(this.view());
  }

  /** An environment without metal-stack says so once; it is not asked again. */
  private loadFreeMachines(): void {
    if (this.metalMetrics.status() !== 'not-configured') this.metalMetrics.refresh();
  }

  private loadView(view: PlatformView): void {
    if (!this.configured) return;
    this.now.set(new Date());
    switch (view.kind) {
      case 'organization':
        this.api.loadOrganization(view.id);
        break;
      case 'cluster':
        this.api.loadCluster(view.id);
        break;
      case 'overview':
      case 'drift':
        break;
      default: {
        const unhandled: never = view;
        throw new Error(`unhandled platform view ${JSON.stringify(unhandled)}`);
      }
    }
  }

  protected isCurrent(path: string): boolean {
    return platformPath(this.view()) === path;
  }

  /** An organization's entry stays marked while one of its clusters is open. */
  protected isOrganizationCurrent(id: string): boolean {
    const view = this.view();
    if (view.kind === 'organization') return view.id === id;
    if (view.kind === 'cluster') return this.api.cluster()?.cluster?.organizationId === id;
    return false;
  }

  /** Routes in-app; a click that asks for another tab or window is left to the browser. */
  protected go(event: Event, path: string): void {
    if (opensElsewhere(event)) return;
    event.preventDefault();
    this.router.navigateByUrl(path);
  }

  protected goToOverview(): void {
    this.router.navigateByUrl(this.overviewPath);
  }

  protected observed(at: Timestamp | undefined) {
    return observed(at, this.api.staleAfterSeconds(), this.now());
  }

  protected countedText(cluster: ClusterSummary): string {
    return countedText(cluster, this.now());
  }

  protected ago(at: Timestamp | undefined): string {
    return at ? timeAgo(timestampDate(at), this.now()) : '';
  }
}
