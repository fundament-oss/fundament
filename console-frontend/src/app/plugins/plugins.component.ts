import {
  Component,
  inject,
  DestroyRef,
  signal,
  effect,
  viewChild,
  ElementRef,
  OnInit,
  OnDestroy,
  ChangeDetectionStrategy,
  CUSTOM_ELEMENTS_SCHEMA,
} from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { create } from '@bufbuild/protobuf';
import { firstValueFrom } from 'rxjs';
import PageNavService from '../page-nav.service';
import { ConfigService } from '../config.service';
import { TitleService } from '../title.service';
import InstallPluginModalComponent, {
  type PluginVersionOption,
  type InstallSelection,
  type RetrySelection,
} from '../install-plugin-modal/install-plugin-modal';
import { PluginIconComponent } from '../icons';
import { OrganizationDataService } from '../organization-data.service';
import { CLUSTER, CATALOG, INSTALL } from '../../connect/tokens';
import {
  PRESENTATION_ENABLED,
  PLUGIN_INSTALLS_RESET_EVENT,
} from '../presentation/presentation.tokens';
import {
  ListPluginsRequestSchema,
  ListCategoriesRequestSchema,
  ListPublishersRequestSchema,
  ListPresetsRequestSchema,
  ListPluginVersionsRequestSchema,
  type PluginSummary,
} from '../../generated/catalog/v1/catalog_pb';
import { type Category, type Preset } from '../../generated/marketplace/v1/common_pb';
import { type ListClustersResponse_ClusterSummary as ClusterSummary } from '../../generated/v1/cluster_pb';
import { isClusterReachable, shouldPollStatus } from '../utils/cluster-status';
import {
  getInstallStatusDisplay,
  hasInvalidConfig,
  installIssue,
  installPhase,
  isInstallInProgress,
  isInstallTerminating,
} from '../utils/plugin-install-status';
import createInstallPoller from '../utils/install-poller';
import sortByName from '../utils/sort-by-name';
import { NotificationService } from '../notification.service';
import PluginInstallationService, {
  pluginResourceName,
  RetryAbortedError,
  RetryConfigVersionError,
} from '../plugin-installation/plugin-installation.service';
import PluginInstallWatchService, {
  type InstallWatchTarget,
} from '../plugin-installation/install-watch.service';
import PluginInstallDetailsComponent from '../plugin-installation/plugin-install-details.component';
import type { PluginInstallationCondition } from '../plugin-resources/types';
import injectBrowsePluginsUrl from './browse-plugins-url';
import PermissionService from '../permission.service';

import '@nldd/design-system/activity-indicator';
import '@nldd/design-system/badge';
import '@nldd/design-system/button';
import '@nldd/design-system/button-group';
import '@nldd/design-system/card';
import '@nldd/design-system/collection';
import '@nldd/design-system/container';
import '@nldd/design-system/icon-button';
import '@nldd/design-system/inline-dialog';
import '@nldd/design-system/menu';
import '@nldd/design-system/page';
import '@nldd/design-system/rich-text';
import '@nldd/design-system/search-field';
import '@nldd/design-system/sheet';
import '@nldd/design-system/simple-section';
import '@nldd/design-system/spacer';
import '@nldd/design-system/tag';
import '@nldd/design-system/title';
import '@nldd/design-system/toolbar';
import '@nldd/design-system/top-title-bar';

const pluginCategoryLabel = (plugin: Pick<PluginWithPresets, 'categories'>): string =>
  plugin.categories.map((category) => category.name).join(', ') || '—';

// The name to show a user (e.g. "Cert Manager"). `plugin.name` is the install identifier
// (e.g. "cert-manager") — it names the PluginInstallation resource in the cluster — so it
// is never shown. Falls back to it when no display name is set.
const displayNameOf = (plugin: { name: string; displayName: string }): string =>
  plugin.displayName || plugin.name;

// Extended plugin type with presets array (computed from backend data).
// `name` is the stable identifier (e.g. "cert-manager") used as the PluginInstallation
// resource name in the cluster; `displayName` (e.g. "Cert Manager") is what a user sees.
interface PluginWithPresets extends Pick<
  PluginSummary,
  'id' | 'name' | 'displayName' | 'descriptionShort' | 'image' | 'logo' | 'logoDark'
> {
  // Resolved from catalog.v1, which returns ids and leaves the names to
  // ListPublishers and ListCategories rather than repeating them per plugin.
  organizationName: string;
  // The publisher's name as a user sees it (e.g. "System"); organizationName is
  // the identifier and is never shown.
  publisherDisplayName: string;
  categories: { id: string; name: string }[];
  // catalog.v1 tags are plain labels with no identity of their own.
  tags: string[];
  presets?: string[]; // Array of preset IDs this plugin belongs to
  // Installed on a cluster, but no longer listed in the catalog (unpublished
  // or yanked): there is no listing to link to and no version to offer.
  unlisted?: boolean;
}

// Cluster row data passed to the install modal
interface ClusterModalRow {
  id: string;
  name: string;
  // null when the plugin is not installed on this cluster; otherwise the
  // PluginInstallation status phase.
  phase: string | null;
  // The version pinned on this cluster; empty when not installed.
  version: string;
  running: boolean;
  // True when a Failed phase is config-caused (ConfigValid=False): the modal
  // hides Retry for it, since retry replays the same config.
  configInvalid: boolean;
  // Why the installation is in its phase; '' when not installed.
  message: string;
}

// Extended install type with cluster ID and live status phase. organizationName +
// pluginName is the plugin's identity — two organizations may publish the same
// pluginName, so matching on pluginName alone would conflate their installs.
interface InstallWithCluster {
  clusterId: string;
  organizationName: string;
  pluginName: string;
  phase: string;
  ready: boolean;
  // The version pinned on this cluster. A plugin is installed per cluster, so
  // two clusters can run different versions of the same plugin.
  version: string;
  // True when a Failed phase is config-caused (ConfigValid=False): the modal
  // hides Retry for it, since retry replays the same config.
  configInvalid: boolean;
  // Why the installation is in its phase (status.message).
  message: string;
  conditions: PluginInstallationCondition[];
}

// Extended category type with count for filtering
interface CategoryWithCount extends Pick<Category, 'id' | 'name'> {
  count: number;
}

// Extended preset type with count for filtering
interface PresetWithCount extends Pick<Preset, 'id' | 'name' | 'description'> {
  count: number;
}

/** How one cluster's installation of a plugin is doing, for the details sheet. */
export interface InstallStatusRow {
  clusterId: string;
  clusterName: string;
  label: string;
  badgeColor: string;
  // The pinned version; '' while a new install has not recorded one.
  version: string;
  // What the installation reports, unabridged and unquoted; '' when it says
  // nothing. Shown by app-plugin-install-details, which labels it.
  message: string;
  // A failure caused by configuration the controller rejected: retrying
  // replays it, so the way out is uninstalling and installing again.
  configInvalid: boolean;
  conditions: PluginInstallationCondition[];
}

/**
 * Which page this component is serving, from the route's data:
 * - 'cluster': the plugins of one cluster (`clusters/:id/plugins`). Every
 *   install and uninstall acts on that cluster.
 * - 'install': one plugin, to install on any of the organization's clusters
 *   (`plugins/:pluginId/install`), as a full page. The marketplace's
 *   "Install plugin" button lands here.
 */
export type PluginsView = 'cluster' | 'install';

/** The page's title: what it is for, and on a cluster whether it lists the
 *  catalog or only what is installed (the marketplace does the browsing). */
function pageTitleFor(view: PluginsView, installedOnly: boolean): string {
  if (view === 'install') return 'Install plugin';
  return installedOnly ? 'Installed plugins' : 'Plugins';
}

/** The "official" marker is a tag on the plugin; on a card it reads better as a
 *  property of the name than as one entry in a tag row. */
function isOfficialPlugin(plugin: { tags: string[] }): boolean {
  return plugin.tags.some((tag) => tag.toLowerCase() === 'official');
}

@Component({
  selector: 'app-plugins',
  imports: [InstallPluginModalComponent, PluginIconComponent, PluginInstallDetailsComponent],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './plugins.component.html',
})
export default class PluginsComponent implements OnInit, OnDestroy {
  protected perm = inject(PermissionService);

  protected pageNav = inject(PageNavService);

  // Optional so the component can be built without a router in tests; without
  // one it shows every cluster, the way the organization page used to.
  private route = inject(ActivatedRoute, { optional: true });

  /** See PluginsView. */
  readonly view: PluginsView =
    (this.route?.snapshot.data['pluginsView'] as PluginsView | undefined) ?? 'cluster';

  /** The cluster this page is about; null on the install page, which offers
   *  every cluster. */
  readonly scopedClusterId: string | null =
    this.view === 'cluster' ? (this.route?.snapshot.paramMap.get('id') ?? null) : null;

  /** Known to have no cluster-wide access inside this cluster, which reading
   *  and installing plugins takes: the page says so instead of failing.
   *  Organization admins have it; organization viewers, project members
   *  included, do not. Set before anything is read. */
  protected readonly noPluginAccess = signal(false);

  /** The plugin the install page is for. */
  private readonly installPluginId: string | null =
    this.view === 'install' ? (this.route?.snapshot.paramMap.get('pluginId') ?? null) : null;

  /** Set when the install page's plugin is not in the catalog. */
  readonly installPluginMissing = signal(false);

  private titleService = inject(TitleService);

  private catalogClient = inject(CATALOG);

  // Listings, details and versions come from install.v1 as the current
  // organization, so RESTRICTED plugins it may install appear (FUN-22).
  // Categories, publishers and presets stay on the anonymous storefront.
  private installClient = inject(INSTALL);

  private clusterClient = inject(CLUSTER);

  private pollingTimer: ReturnType<typeof setInterval> | null = null;

  private installPoller = createInstallPoller(inject(DestroyRef), () => this.refreshInstalls());

  // Bumped by every write to the installs but the poll's own (an install,
  // uninstall or retry, or a full reload), so a poll read that started before
  // it can tell it is stale and drop it.
  private localChanges = 0;

  private organizationDataService = inject(OrganizationDataService);

  private notificationService = inject(NotificationService);

  private pluginInstallationService = inject(PluginInstallationService);

  private installWatch = inject(PluginInstallWatchService);

  private presentationEnabled = inject(PRESENTATION_ENABLED);

  // Demo/walkthrough only: reset the install state to the mock baseline so the
  // install slide can be replayed. Inert in production, where the event never fires.
  private readonly onDemoReset = (): void => {
    this.reloadInstalls();
  };

  selectedCategory = 'all';

  selectedPreset = 'all';

  searchQuery = '';

  showInstallModal = signal(false);

  selectedPlugin: PluginWithPresets | null = null;

  // Plugin currently shown in the details sheet (right-hand side panel opened
  // from a card's "Details" button); null while the sheet is closed.
  sheetPlugin = signal<PluginWithPresets | null>(null);

  // Latest published version of the plugin in the details sheet; empty while it
  // loads, when nothing is published yet, or when the fetch failed.
  sheetPluginVersion = signal('');

  // Base URL of the marketplace, or '' when it is not deployed here.
  private readonly marketplaceUrl = inject(ConfigService).getConfig().marketplaceUrl ?? '';

  /** The marketplace, for the "Browse plugins" button; '' when this page is
   *  the catalog itself (see injectBrowsePluginsUrl). */
  protected readonly browsePluginsUrl = injectBrowsePluginsUrl();

  /** Whether this page lists only the installed plugins, leaving discovery to
   *  the marketplace. */
  protected readonly installedOnly = !!this.browsePluginsUrl;

  protected readonly pageTitle = pageTitleFor(this.view, this.installedOnly);

  private readonly pluginSheetEl = viewChild<ElementRef>('pluginSheet');

  // Published versions of the selected plugin, offered in the install modal.
  installVersions = signal<PluginVersionOption[]>([]);

  // True when fetching the selected plugin's versions failed, so the modal can
  // show an error state instead of the "no published version" notice.
  installVersionsError = signal(false);

  isLoading = signal(true);

  errorMessage = signal<string | null>(null);

  clusters = signal<ClusterSummary[]>([]);

  installs = signal<InstallWithCluster[]>([]);

  /** True when the last full read of installs failed for at least one cluster,
   *  so an empty list cannot be read as "nothing installed". */
  installsReadFailed = signal(false);

  get presets(): PresetWithCount[] {
    const presetCounts = new Map<string, number>();

    // Count plugins per preset based on current category filter
    this.listedPlugins.forEach((plugin) => {
      const matchesCategory =
        this.selectedCategory === 'all' ||
        plugin.categories.some((cat) => cat.id === this.selectedCategory);

      if (matchesCategory && plugin.presets) {
        plugin.presets.forEach((presetId: string) => {
          presetCounts.set(presetId, (presetCounts.get(presetId) || 0) + 1);
        });
      }
    });

    // Count all plugins for 'all' preset
    const allCount = this.listedPlugins.filter(
      (plugin) =>
        this.selectedCategory === 'all' ||
        plugin.categories.some((cat) => cat.id === this.selectedCategory),
    ).length;

    // Build presets list from backend presets
    const presets: PresetWithCount[] = [
      { id: 'all', name: 'All presets', description: 'Show all plugins', count: allCount },
    ];

    this.backendPresets.forEach((backendPreset) => {
      presets.push({
        id: backendPreset.id,
        name: backendPreset.name,
        description: backendPreset.description,
        count: presetCounts.get(backendPreset.id) || 0,
      });
    });

    return presets;
  }

  plugins: PluginWithPresets[] = [];

  /** The plugins this page lists: the installed ones, in any phase, where the
   *  marketplace does the discovering; otherwise the whole catalog. Every
   *  filter and count works from this, so a filter never offers a category
   *  that only uninstalled plugins are in. */
  get listedPlugins(): PluginWithPresets[] {
    if (!this.installedOnly) return this.plugins;
    const listed = this.plugins.filter((plugin) =>
      this.isPluginInstalledAnywhere(plugin.organizationName, plugin.name),
    );
    // The catalog only returns published listings, so a plugin unpublished
    // since it was installed has no entry there, yet still runs on a cluster
    // (and still has its screens in the sidebar): list it from the install.
    const unlisted = new Map<string, PluginWithPresets>();
    this.installs().forEach((install) => {
      const key = `${install.organizationName}/${install.pluginName}`;
      if (unlisted.has(key)) return;
      const inCatalog = this.plugins.some(
        (p) => p.organizationName === install.organizationName && p.name === install.pluginName,
      );
      if (inCatalog) return;
      unlisted.set(key, {
        id: `unlisted:${key}`,
        name: install.pluginName,
        displayName: '',
        descriptionShort: 'No longer listed in the marketplace.',
        image: '',
        logo: '',
        logoDark: '',
        organizationName: install.organizationName,
        publisherDisplayName: install.organizationName,
        categories: [],
        tags: [],
        presets: [],
        unlisted: true,
      });
    });
    return [...listed, ...unlisted.values()];
  }

  backendPresets: Preset[] = [];

  async ngOnInit() {
    // Registered before the loads below, so a failed load does not also take the
    // walkthrough's install-replay with it.
    if (this.presentationEnabled) {
      document.addEventListener(PLUGIN_INSTALLS_RESET_EVENT, this.onDemoReset);
    }

    try {
      // A cluster whose plugins the user cannot read is not read at all.
      // Unknown, because the check failed, still reads: the server decides.
      if (this.scopedClusterId) {
        const { state, permissions } = await this.perm.clusterReady(this.scopedClusterId);
        if (state === 'loaded' && !permissions.canManagePlugins) {
          this.noPluginAccess.set(true);
          this.isLoading.set(false);
          return;
        }
      }

      // The catalog returns organization and category ids; their names come
      // from ListPublishers and ListCategories, fetched alongside rather than
      // per plugin.
      const [pluginsResponse, categoriesResponse, publishersResponse, presetsResponse] =
        await Promise.all([
          firstValueFrom(this.installClient.listPlugins(create(ListPluginsRequestSchema, {}))),
          firstValueFrom(
            this.catalogClient.listCategories(create(ListCategoriesRequestSchema, {})),
          ),
          firstValueFrom(
            this.installClient.listPublishers(create(ListPublishersRequestSchema, {})),
          ),
          firstValueFrom(this.catalogClient.listPresets(create(ListPresetsRequestSchema, {}))),
        ]);

      const categoryNames = new Map(categoriesResponse.categories.map((c) => [c.id, c.name]));
      const publishers = new Map(publishersResponse.publishers.map((p) => [p.id, p]));

      // Store backend presets
      this.backendPresets = presetsResponse.presets;

      // Map backend plugins to frontend format and assign presets
      this.plugins = pluginsResponse.plugins.map((backendPlugin) => {
        const publisher = publishers.get(backendPlugin.organizationId);
        const assignedPresets: string[] = [];

        // Check which presets include this plugin
        this.backendPresets.forEach((preset) => {
          if (preset.pluginIds.includes(backendPlugin.id)) {
            assignedPresets.push(preset.id);
          }
        });

        return {
          id: backendPlugin.id,
          name: backendPlugin.name,
          // install.v1 ListPublishers covers the owner of every listing its
          // ListPlugins returns; falling back to the id rather than '' keeps a
          // miss traceable instead of installing under a nameless "--<plugin>".
          organizationName: publisher?.name ?? backendPlugin.organizationId,
          publisherDisplayName:
            publisher?.displayName || publisher?.name || backendPlugin.organizationId,
          displayName: backendPlugin.displayName,
          descriptionShort: backendPlugin.descriptionShort,
          categories: backendPlugin.categoryIds.map((id) => ({
            id,
            name: categoryNames.get(id) ?? id,
          })),
          tags: backendPlugin.tags,
          image: backendPlugin.image,
          logo: backendPlugin.logo,
          logoDark: backendPlugin.logoDark,
          presets: assignedPresets,
        };
      });

      // The shell's cluster list when it is in, rather than a second
      // ListClusters. A page opened straight from a link (the marketplace's
      // "Install plugin" opens a new tab) can get here first, and the empty
      // list read then meant "No clusters found" for good.
      const clusters = this.organizationDataService.clustersLoaded()
        ? this.organizationDataService.clusterSummaries()
        : sortByName((await firstValueFrom(this.clusterClient.listClusters({}))).clusters);
      this.clusters.set(this.inScope(clusters));

      await this.loadInstalls();

      // Left while loading (to another cluster's plugins, say, which mounts a
      // new page): starting the polls now would keep them going for good.
      if (this.destroyed) return;

      this.isLoading.set(false);

      this.openFromRoute();

      // Poll for cluster readiness so the install modal reflects status changes
      // (e.g. a provisioning cluster becoming RUNNING) without a page refresh.
      if (this.clusters().some((c) => shouldPollStatus(c.status))) {
        this.pollingTimer = setInterval(() => this.refreshClusters(), 5000);
      }

      this.startInstallPollingIfNeeded();
    } catch (error) {
      this.errorMessage.set(
        error instanceof Error ? `Failed to load data: ${error.message}` : 'Failed to load data',
      );
      this.isLoading.set(false);
    }
  }

  // Set once the page is gone, so loads that finish later start no timers.
  private destroyed = false;

  ngOnDestroy() {
    this.destroyed = true;
    this.stopPolling();
    document.removeEventListener(PLUGIN_INSTALLS_RESET_EVENT, this.onDemoReset);
  }

  // Re-read installs from the (reset) backend and drop any stale in-flight polling.
  private reloadInstalls(): void {
    this.installPoller.stop();
    this.loadInstalls().catch(() => {}); // Background refresh; a failed read just leaves the current view.
  }

  private async refreshClusters() {
    try {
      const response = await firstValueFrom(this.clusterClient.listClusters({}));
      if (this.destroyed) return;
      const clusters = this.inScope(sortByName(response.clusters));
      this.clusters.set(clusters);

      const needsPolling = clusters.some((c) => shouldPollStatus(c.status));
      if (needsPolling && !this.pollingTimer) {
        this.pollingTimer = setInterval(() => this.refreshClusters(), 5000);
      } else if (!needsPolling) {
        this.stopPolling();
      }
    } catch {
      // Ignore errors from background polling.
    }
  }

  /** The clusters this page acts on: the one it is about, or all of them. */
  private inScope(clusters: ClusterSummary[]): ClusterSummary[] {
    const { scopedClusterId } = this;
    return scopedClusterId ? clusters.filter((c) => c.id === scopedClusterId) : clusters;
  }

  /**
   * What the address asks for once the catalog is in: the install page opens
   * its plugin's install list, and a cluster page opened with ?plugin=<id>
   * (from a plugin card on the cluster overview, or after installing) opens
   * that plugin's details.
   */
  private openFromRoute(): void {
    if (this.view === 'install') {
      const plugin = this.plugins.find((p) => p.id === this.installPluginId);
      if (!plugin) {
        this.installPluginMissing.set(true);
        return;
      }
      this.titleService.setTitle(`Install ${displayNameOf(plugin)}`);
      this.onInstallPlugin(plugin);
      return;
    }
    const pluginId = this.route?.snapshot.queryParamMap.get('plugin');
    if (!pluginId) return;
    const plugin = this.listedPlugins.find((p) => p.id === pluginId);
    if (plugin) this.openPluginDetails(plugin);
  }

  private stopPolling() {
    if (this.pollingTimer) {
      clearInterval(this.pollingTimer);
      this.pollingTimer = null;
    }
  }

  // Fetch the current installations per cluster with their live phase. A
  // cluster's `installs` is null when its listInstallations call failed, so the
  // caller can tell "this cluster has no installs" apart from "we couldn't read
  // this cluster" and avoid mistaking a failed read for an uninstall.
  private async fetchInstallsByCluster(): Promise<
    { clusterId: string; installs: InstallWithCluster[] | null }[]
  > {
    const clusters = this.clusters();
    const results = await Promise.all(
      clusters.map((cluster) =>
        this.pluginInstallationService
          .listInstallations(cluster.id)
          .then((items) =>
            items.map((item) => ({
              clusterId: cluster.id,
              // metadata.name is the RFC-1123 slug of (organizationName, pluginName);
              // definitionRef still carries the pair unslugified, so match catalog
              // entries against that instead of re-deriving the slug here.
              organizationName: item.spec.definitionRef.organizationName,
              pluginName: item.spec.definitionRef.pluginName,
              phase: installPhase(item.status?.phase),
              ready: item.status?.ready ?? false,
              version: item.spec?.definitionRef?.pluginVersion ?? '',
              configInvalid: hasInvalidConfig(item),
              message: item.status?.message ?? '',
              conditions: item.status?.conditions ?? [],
            })),
          )
          .catch((): InstallWithCluster[] | null => null),
      ),
    );
    return clusters.map((cluster, i) => ({ clusterId: cluster.id, installs: results[i] }));
  }

  // Full read used for the initial load, where there is no previous state to
  // reconcile against: a failed cluster contributes no installs, and is
  // recorded so the empty state does not claim nothing is installed.
  private async loadInstalls(): Promise<void> {
    const byCluster = await this.fetchInstallsByCluster();
    this.localChanges += 1;
    this.installsReadFailed.set(byCluster.some((cluster) => cluster.installs === null));
    this.installs.set(byCluster.flatMap((cluster) => cluster.installs ?? []));
  }

  /** Starts, re-paces or stops the install poll to suit the installs shown.
   *  Also while one is Degraded or Failed, at a slower pace: it can recover, or
   *  get a new reason, without anyone acting on it. */
  private startInstallPollingIfNeeded() {
    this.installPoller.pace(this.installs());
  }

  /** Changes the installs from this page, not from a read of the cluster. */
  private updateInstalls(fn: (current: InstallWithCluster[]) => InstallWithCluster[]): void {
    this.localChanges += 1;
    this.installs.update(fn);
  }

  // Poll installation status and surface transitions (installed / failed / removed).
  private async refreshInstalls() {
    const changes = this.localChanges;
    const readToken = this.installWatch.readToken();
    let byCluster: { clusterId: string; installs: InstallWithCluster[] | null }[];
    try {
      byCluster = await this.fetchInstallsByCluster();
    } catch {
      return; // Ignore errors from background polling.
    }
    // An install, uninstall or retry since the read started: what it read is
    // from before, and would put the row back to the phase it had. The handler
    // re-paced the poll, so the next read is not far off.
    if (changes !== this.localChanges) return;

    const previous = this.installs();

    // Only reconcile clusters we could actually read this cycle; a failed read
    // must not be mistaken for an uninstall.
    const readClusterIds = new Set(
      byCluster.filter((c) => c.installs !== null).map((c) => c.clusterId),
    );
    const fresh = byCluster.flatMap((c) => c.installs ?? []);

    // Detect phase transitions for in-flight installs.
    fresh.forEach((next) => {
      const prev = previous.find(
        (p) =>
          p.clusterId === next.clusterId &&
          p.organizationName === next.organizationName &&
          p.pluginName === next.pluginName,
      );
      if (!prev || prev.phase === next.phase) return;
      this.installWatch.observe(
        this.watchTarget(next.clusterId, next.organizationName, next.pluginName),
        prev.phase,
        next.phase,
        readToken,
        next.message,
      );
    });

    // Detect installs that vanished from a cluster we successfully read. A
    // 'Pending' entry is an optimistic install (or an in-flight retry) the
    // backend has not listed yet — keep it and stay quiet; anything else that
    // disappeared is a completed uninstall.
    const preserved: InstallWithCluster[] = [];
    previous.forEach((prev) => {
      if (!readClusterIds.has(prev.clusterId)) return;
      const stillThere = fresh.some(
        (f) =>
          f.clusterId === prev.clusterId &&
          f.organizationName === prev.organizationName &&
          f.pluginName === prev.pluginName,
      );
      if (stillThere) return;
      if (prev.phase === 'Pending') {
        preserved.push(prev);
        return;
      }
      this.installWatch.observe(
        this.watchTarget(prev.clusterId, prev.organizationName, prev.pluginName),
        prev.phase,
        null,
        readToken,
      );
    });

    const merged = [
      // Keep rows for clusters we couldn't read this cycle.
      ...previous.filter((p) => !readClusterIds.has(p.clusterId)),
      ...fresh,
      ...preserved,
    ];
    this.installs.set(merged);
    this.startInstallPollingIfNeeded();
  }

  get categories(): CategoryWithCount[] {
    const categoryMap = new Map<string, { name: string; count: number }>();

    // Count plugins per category based on current preset filter
    this.listedPlugins.forEach((plugin) => {
      const matchesPreset =
        this.selectedPreset === 'all' ||
        (plugin.presets && plugin.presets.includes(this.selectedPreset));

      if (matchesPreset) {
        // A plugin can have multiple categories
        plugin.categories.forEach((category) => {
          const existing = categoryMap.get(category.id);
          if (existing) {
            existing.count += 1;
          } else {
            categoryMap.set(category.id, { name: category.name, count: 1 });
          }
        });
      }
    });

    // Count all plugins for 'all' category
    const allCount = this.listedPlugins.filter(
      (plugin) =>
        this.selectedPreset === 'all' ||
        (plugin.presets && plugin.presets.includes(this.selectedPreset)),
    ).length;

    // Create categories array with dynamic counts
    const categories: CategoryWithCount[] = [
      { id: 'all', name: 'All categories', count: allCount },
    ];

    // Add categories from the map
    categoryMap.forEach((value, categoryId) => {
      categories.push({
        id: categoryId,
        name: value.name,
        count: value.count,
      });
    });

    return categories;
  }

  constructor() {
    this.titleService.setTitle(this.pageTitle);

    effect(() => {
      const el = this.pluginSheetEl()?.nativeElement as { show?: () => void; hide?: () => void };
      if (this.sheetPlugin() !== null) el?.show?.();
      else el?.hide?.();
    });
  }

  get filteredPlugins(): PluginWithPresets[] {
    const query = this.searchQuery.trim().toLowerCase();

    return this.listedPlugins.filter((plugin) => {
      // Filter by preset
      const matchesPreset =
        this.selectedPreset === 'all' ||
        (plugin.presets && plugin.presets.includes(this.selectedPreset));

      // Filter by category (plugin can be in multiple categories)
      const matchesCategory =
        this.selectedCategory === 'all' ||
        plugin.categories.some((cat) => cat.id === this.selectedCategory);

      // Filter by search query across name, display name, description and tags
      const matchesQuery =
        !query ||
        [plugin.name, displayNameOf(plugin), plugin.descriptionShort, ...plugin.tags]
          .join(' ')
          .toLowerCase()
          .includes(query);

      return matchesPreset && matchesCategory && matchesQuery;
    });
  }

  get summaryText(): string {
    return `${this.filteredPlugins.length} of ${this.listedPlugins.length} plugins`;
  }

  selectCategory(categoryId: string) {
    this.selectedCategory = categoryId;
  }

  selectPreset(presetId: string) {
    this.selectedPreset = presetId;
  }

  isOfficial = isOfficialPlugin;

  onSearchInput(event: Event) {
    // nldd-search-field's internal native <input> 'input' event also bubbles
    // out through the shadow boundary after the component's own synthetic
    // 'input' CustomEvent, so `event.detail` isn't reliable here (it can be
    // the native event's numeric UIEvent.detail). Read the authoritative
    // value straight off the element instead.
    this.searchQuery = (event.target as unknown as { value: string }).value;
  }

  getSelectedCategoryName(): string {
    const category = this.categories.find((c) => c.id === this.selectedCategory);
    return category?.name || '';
  }

  /** Labels for the filter buttons, so the active filter is readable without
   *  opening the menu. */
  getSelectedPresetLabel(): string {
    const preset = this.presets.find((p) => p.id === this.selectedPreset);
    return preset && preset.id !== 'all' ? preset.name : 'All presets';
  }

  getSelectedCategoryLabel(): string {
    return this.getSelectedCategoryName() || 'All categories';
  }

  // Get clusters with install state for the selected plugin
  get clustersForModal(): ClusterModalRow[] {
    const plugin = this.selectedPlugin;
    if (!plugin) {
      return [];
    }

    return this.clusters().map((cluster) => {
      const install = this.installs().find(
        (i) =>
          i.clusterId === cluster.id &&
          i.organizationName === plugin.organizationName &&
          i.pluginName === plugin.name,
      );
      return {
        id: cluster.id,
        name: cluster.name,
        phase: install?.phase ?? null,
        version: install?.version ?? '',
        running: isClusterReachable(cluster.status),
        configInvalid: install?.configInvalid ?? false,
        message: install?.message ?? '',
      };
    });
  }

  // True when the plugin is installed (in any phase) on at least one cluster.
  isPluginInstalledAnywhere(organizationName: string, pluginName: string): boolean {
    return this.installs().some(
      (install) =>
        install.organizationName === organizationName && install.pluginName === pluginName,
    );
  }

  /** The clusters the plugin is installed on, for "Installed on N": only
   *  installations that have settled, Running or not, as on the plugin's own
   *  page. A Degraded or Failed one is installed, and offers Manage; one still
   *  on its way up or down is not counted until it gets there. */
  installedClusterCount(organizationName: string, pluginName: string): number {
    return this.installs().filter(
      (install) =>
        install.organizationName === organizationName &&
        install.pluginName === pluginName &&
        !isInstallInProgress(install.phase),
    ).length;
  }

  /** How each cluster's installation of the plugin is doing, for the details
   *  sheet: on a cluster's own page, that one cluster. */
  installStatusRows(organizationName: string, pluginName: string): InstallStatusRow[] {
    return this.installs()
      .filter(
        (install) =>
          install.organizationName === organizationName && install.pluginName === pluginName,
      )
      .map((install) => {
        const issue = installIssue({
          phase: install.phase,
          ready: install.ready,
          message: install.message,
        });
        const display = issue ?? getInstallStatusDisplay(install.phase);
        return {
          clusterId: install.clusterId,
          clusterName: this.clusterName(install.clusterId),
          label: display.label,
          badgeColor: display.badgeColor,
          version: install.version,
          message: install.message,
          configInvalid: install.configInvalid,
          conditions: install.conditions,
        };
      });
  }

  async onInstallPlugin(plugin: PluginWithPresets) {
    this.selectedPlugin = plugin;
    let versions: PluginVersionOption[] = [];
    let errored = false;
    try {
      // An unlisted plugin has nothing to offer; the modal still lets it be
      // removed.
      if (!plugin.unlisted) versions = await this.fetchPluginVersions(plugin.id);
    } catch {
      errored = true;
    }
    // Quick clicks (plugin A then B) can resolve out of order; ignore a result
    // for a plugin the user has since navigated away from.
    if (this.selectedPlugin !== plugin) return;
    this.installVersions.set(versions);
    this.installVersionsError.set(errored);
    this.showInstallModal.set(true);
  }

  // The marketplace listing for a plugin, or '' when no marketplace is
  // configured (the sheet then has nothing further to link to).
  // Both apps list the same appstore.plugins rows, so the id in the URL is the
  // same key on the other side.
  marketplacePluginUrl(plugin: PluginWithPresets): string {
    if (!this.marketplaceUrl || plugin.unlisted) return '';
    return `${this.marketplaceUrl.replace(/\/+$/, '')}/plugins/${plugin.id}`;
  }

  async openPluginDetails(plugin: PluginWithPresets): Promise<void> {
    this.sheetPlugin.set(plugin);
    this.sheetPluginVersion.set('');
    let version = '';
    try {
      if (!plugin.unlisted) version = (await this.fetchPluginVersions(plugin.id))[0]?.version ?? '';
    } catch {
      // The sheet reads fine without a version; leave it out rather than block.
    }
    // The sheet may have closed or moved on to another plugin in the meantime.
    if (this.sheetPlugin() !== plugin) return;
    this.sheetPluginVersion.set(version);
  }

  closePluginDetails(): void {
    this.sheetPlugin.set(null);
    this.sheetPluginVersion.set('');
  }

  pluginCategoryLabel = pluginCategoryLabel;

  pluginStatusLabel(organizationName: string, pluginName: string): string {
    const count = this.installedClusterCount(organizationName, pluginName);
    if (count > 0 && this.scopedClusterId) return 'Installed';
    if (count > 0) return `Installed on ${count} cluster${count > 1 ? 's' : ''}`;
    // Nothing settled yet, but an install on its way: the sheet offers Manage
    // for it, so it must not read as not installed.
    const installing = this.installs().some(
      (install) =>
        install.organizationName === organizationName &&
        install.pluginName === pluginName &&
        !isInstallTerminating(install.phase),
    );
    return installing ? 'Installing…' : 'Not installed';
  }

  // Fetches the plugin's published versions (latest first) for the install
  // modal's version picker. Throws on failure so the caller can tell a fetch
  // error apart from a plugin that simply has nothing published yet.
  private async fetchPluginVersions(pluginId: string): Promise<PluginVersionOption[]> {
    const resp = await firstValueFrom(
      this.installClient.listPluginVersions(create(ListPluginVersionsRequestSchema, { pluginId })),
    );
    return resp.versions.map((v) => ({ version: v.version, hash: v.definitionHash }));
  }

  closeInstallModal(): void {
    this.showInstallModal.set(false);
    this.selectedPlugin = null;
    this.installVersions.set([]);
    this.installVersionsError.set(false);
  }

  private clusterName(clusterId: string): string {
    return this.clusters().find((c) => c.id === clusterId)?.name ?? clusterId;
  }

  /**
   * Look up a display name from an install's (organizationName, pluginName) pair
   * (e.g. ("acme", "cert-manager") → "Cert Manager").
   *
   * Only the polling loop needs this: it reconciles `InstallWithCluster` rows, which
   * carry just the identity the PluginInstallation resource was created from. Code
   * that already holds a plugin reads `displayNameOf(plugin)` instead of paying for
   * this scan.
   *
   * Falls back to pluginName when the plugin is not in the catalog (it may have been
   * removed while still installed on a cluster) or has no display name set.
   */
  private pluginDisplayName(organizationName: string, pluginName: string): string {
    return (
      this.plugins.find((p) => p.organizationName === organizationName && p.name === pluginName)
        ?.displayName || pluginName
    );
  }

  /** The installation as the install watcher names it in a notification. */
  private watchTarget(
    clusterId: string,
    organizationName: string,
    pluginName: string,
  ): InstallWatchTarget {
    return {
      clusterId,
      clusterName: this.clusterName(clusterId),
      organizationName,
      pluginName,
      pluginLabel: this.pluginDisplayName(organizationName, pluginName),
    };
  }

  private setInstallPhase(
    clusterId: string,
    organizationName: string,
    pluginName: string,
    phase: string,
  ): void {
    this.updateInstalls((current) =>
      current.map((install) =>
        install.clusterId === clusterId &&
        install.organizationName === organizationName &&
        install.pluginName === pluginName
          ? // The message and conditions belong to the phase the poll last read;
            // the next poll fills them in.
            { ...install, phase, ready: phase === 'Running', message: '', conditions: [] }
          : install,
      ),
    );
  }

  async onInstallOnClusters(selection: InstallSelection): Promise<void> {
    const plugin = this.selectedPlugin;
    if (!plugin) return;

    const targets = selection.clusterIds.filter(
      (id) =>
        !this.installs().some(
          (i) =>
            i.clusterId === id &&
            i.organizationName === plugin.organizationName &&
            i.pluginName === plugin.name,
        ),
    );
    if (targets.length === 0) return;

    // Optimistically mark each target as installing so the rows update at once.
    this.updateInstalls((current) => [
      ...current,
      ...targets.map((clusterId) => ({
        clusterId,
        organizationName: plugin.organizationName,
        pluginName: plugin.name,
        phase: 'Pending',
        ready: false,
        version: selection.version,
        configInvalid: false,
        message: '',
        conditions: [],
      })),
    ]);

    // Each install is watched as soon as its cluster accepted it: a cluster
    // that is slow to answer must not hold up following the others.
    const results = await Promise.allSettled(
      targets.map((clusterId) =>
        this.pluginInstallationService
          .installPlugin(
            clusterId,
            plugin.organizationName,
            plugin.name,
            selection.version,
            selection.hash,
            selection.config,
          )
          .then(() =>
            this.installWatch.watch(
              this.watchTarget(clusterId, plugin.organizationName, plugin.name),
              'install',
            ),
          ),
      ),
    );

    // Roll back optimistic entries whose install request failed outright.
    const failed = targets.filter((_, i) => results[i].status === 'rejected');
    if (failed.length > 0) {
      this.updateInstalls((current) =>
        current.filter(
          (install) =>
            !(
              failed.includes(install.clusterId) &&
              install.organizationName === plugin.organizationName &&
              install.pluginName === plugin.name
            ),
        ),
      );
      const names = failed.map((id) => this.clusterName(id)).join(', ');
      this.notificationService.error(`Failed to install ${displayNameOf(plugin)} on ${names}`);
    }

    this.startInstallPollingIfNeeded();

    // From the install page, on to the cluster it went on, where its status
    // can be followed in the plugin's details.
    const installed = targets.find((_, i) => results[i].status === 'fulfilled');
    if (this.view === 'install' && installed) {
      this.pageNav.goTo(`/clusters/${installed}/plugins?plugin=${encodeURIComponent(plugin.id)}`);
    }
  }

  async onUninstallFromCluster(clusterId: string): Promise<void> {
    const plugin = this.selectedPlugin;
    if (!plugin) return;

    // Marked before the request, like installing: the row's button carries the
    // progress, and waiting for the round trip would leave the press unanswered.
    const previous = this.installs().find(
      (install) =>
        install.clusterId === clusterId &&
        install.organizationName === plugin.organizationName &&
        install.pluginName === plugin.name,
    )?.phase;
    this.setInstallPhase(clusterId, plugin.organizationName, plugin.name, 'Terminating');

    try {
      await this.pluginInstallationService.uninstallPlugin(
        clusterId,
        pluginResourceName(plugin.organizationName, plugin.name),
      );
      this.installWatch.watch(
        this.watchTarget(clusterId, plugin.organizationName, plugin.name),
        'uninstall',
      );
      this.startInstallPollingIfNeeded();
    } catch {
      // Roll back to the phase it had, so the row stops claiming it is going away.
      if (previous) this.setInstallPhase(clusterId, plugin.organizationName, plugin.name, previous);
      this.notificationService.error(
        `Failed to remove ${displayNameOf(plugin)} from ${this.clusterName(clusterId)}`,
      );
    }
  }

  async onRetryInstall(retry: RetrySelection): Promise<void> {
    const plugin = this.selectedPlugin;
    if (!plugin) return;

    const clusterId = retry.clusterId;
    const previous = this.installs().find(
      (install) =>
        install.clusterId === clusterId &&
        install.organizationName === plugin.organizationName &&
        install.pluginName === plugin.name,
    )?.phase;
    this.setInstallPhase(clusterId, plugin.organizationName, plugin.name, 'Pending');

    try {
      await this.installWatch.followRetry(
        this.watchTarget(clusterId, plugin.organizationName, plugin.name),
        () =>
          this.pluginInstallationService.retryInstall(
            clusterId,
            plugin.organizationName,
            plugin.name,
            retry.version,
            retry.hash,
          ),
      );
      this.startInstallPollingIfNeeded();
    } catch (err) {
      // An aborted retry stopped before anything was deleted — roll the row
      // back to the phase it had.
      if (err instanceof RetryAbortedError && previous) {
        this.setInstallPhase(clusterId, plugin.organizationName, plugin.name, previous);
      }
      this.notificationService.error(
        err instanceof RetryConfigVersionError
          ? `Can't retry ${displayNameOf(plugin)} at a different version with its saved configuration — uninstall and reinstall it instead`
          : `Failed to install ${displayNameOf(plugin)} on ${this.clusterName(clusterId)}`,
      );
    }
  }
}
