import {
  Component,
  ChangeDetectionStrategy,
  inject,
  computed,
  signal,
  effect,
  untracked,
  DestroyRef,
  OnInit,
  CUSTOM_ELEMENTS_SCHEMA,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import FieldRendererComponent from '../field-renderers/field-renderer.component';
import PluginIframeComponent from '../iframe/plugin-iframe.component';
import PluginStatusBannerComponent from '../plugin-status-banner.component';
import ResourceDeleteModalComponent from '../resource-delete-modal/resource-delete-modal.component';
import PluginRegistryService from '../plugin-registry.service';
import pluginRouteScope from '../plugin-route-scope';
import PermissionService from '../../permission.service';
import { deleteErrorMessage } from '../kube-api-error';
import KubeClusterContextService from '../kube-cluster-context.service';
import KubePluginLoaderService from '../kube-plugin-loader.service';
import pollResources from '../resource-poll';
import { TitleService } from '../../title.service';
import PageNavService from '../../page-nav.service';
import { ConfigService } from '../../config.service';
import ProjectNamespacesService from '../project-namespaces.service';
import ProjectNamespacesLoader from '../project-namespaces-loader';
import type { ParsedCrd, KubeResource, CrdPropertySchema } from '../types';
import {
  toDateValue,
  toSimpleValue,
  fieldNameToLabel,
  resourceListLabel,
  printerColumnValue,
  printedConditionBadge,
  statusRows,
} from '../crd-schema.utils';
import type { StatusRow } from '../crd-schema.utils';
import { buildCustomUIUrl } from '../plugin-console-url.utils';
import opensElsewhere from '../../opens-elsewhere';

import '@nldd/design-system/badge';
import '@nldd/design-system/box';
import '@nldd/design-system/button';
import '@nldd/design-system/cell';
import '@nldd/design-system/container';
import '@nldd/design-system/inline-dialog';
import '@nldd/design-system/list';
import '@nldd/design-system/list-item';
import '@nldd/design-system/page';
import '@nldd/design-system/rich-text';
import '@nldd/design-system/simple-section';
import '@nldd/design-system/spacer';
import '@nldd/design-system/spacer-cell';
import '@nldd/design-system/text-cell';
import '@nldd/design-system/title';
import '@nldd/design-system/top-title-bar';

/** The resource a detail route names. */
interface ResourceTarget {
  pluginName: string;
  resourceKind: string;
  name: string;
  namespace: string | undefined;
}

function checkIsConditionsField(key: string, value: unknown): boolean {
  return key === 'conditions' && Array.isArray(value);
}

function toArray(val: unknown): unknown[] {
  return Array.isArray(val) ? val : [];
}

function toRecord(val: unknown): Record<string, unknown> {
  return (val as Record<string, unknown>) ?? {};
}

@Component({
  selector: 'app-resource-detail',
  imports: [
    RouterLink,
    FieldRendererComponent,
    PluginIframeComponent,
    PluginStatusBannerComponent,
    ResourceDeleteModalComponent,
  ],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  templateUrl: './resource-detail.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export default class ResourceDetailComponent implements OnInit {
  protected pageNav = inject(PageNavService);

  private route = inject(ActivatedRoute);

  private router = inject(Router);

  private titleService = inject(TitleService);

  private registry = inject(PluginRegistryService);

  protected clusterContext = inject(KubeClusterContextService);

  private loader = inject(KubePluginLoaderService);

  private config = inject(ConfigService);

  private routeParams = toSignal(this.route.paramMap, {
    initialValue: this.route.snapshot.paramMap,
  });

  /** Undefined on a cluster page; the plugin UI then lists cluster-wide. */
  protected projectId = computed(() => this.scope().projectId ?? undefined);

  private scope = computed(() =>
    pluginRouteScope(this.routeParams().get('id') ?? '', this.route.snapshot.data),
  );

  /** The route's cluster on a cluster page; on a project page, the project's
   *  cluster as the registry follows it. */
  protected clusterId = computed(
    () => this.scope().clusterId ?? this.clusterContext.selectedClusterId(),
  );

  private routeQuery = toSignal(this.route.queryParamMap, {
    initialValue: this.route.snapshot.queryParamMap,
  });

  protected pluginName = computed(() => this.routeParams().get('pluginName') ?? '');

  private resourceKind = computed(() => this.routeParams().get('resourceKind') ?? '');

  protected resourceId = computed(() => this.routeParams().get('resourceId') ?? '');

  protected resourceNamespace = computed(() => this.routeQuery().get('ns') || undefined);

  /** The resource the route names, as one value: the load follows it, and the
   *  plugin's frame is keyed on it. */
  private resourceTarget = computed<ResourceTarget>(
    () => ({
      pluginName: this.pluginName(),
      resourceKind: this.resourceKind(),
      name: this.resourceId(),
      namespace: this.resourceNamespace(),
    }),
    {
      equal: (a, b) =>
        a.pluginName === b.pluginName &&
        a.resourceKind === b.resourceKind &&
        a.name === b.name &&
        a.namespace === b.namespace,
    },
  );

  /** One key per resource the route names. The plugin's frame gets the
   *  resource once, in fundament:init, so another resource needs a new frame. */
  protected resourceKey = computed(() => {
    const target = this.resourceTarget();
    return `${target.pluginName}/${target.resourceKind}/${target.namespace ?? ''}/${target.name}`;
  });

  // Bumped by every full load, so a read that one overtook can tell its result
  // is for a resource no longer shown and drop it.
  private loads = 0;

  private plugin = computed(() => this.registry.getPlugin(this.pluginName()));

  customUIUrl = computed(() =>
    buildCustomUIUrl({
      plugin: this.plugin(),
      kind: this.crdDef()?.kind,
      view: 'detail',
      clusterId: this.clusterId(),
      pluginProxyUrl: this.config.getConfig().pluginProxyUrl,
    }),
  );

  protected installationId = computed(() => this.plugin()?.installationId ?? '');

  protected installationVersion = computed(() => this.plugin()?.installationVersion ?? '');

  isLoading = signal(false);

  errorMessage = signal<string | null>(null);

  crdDef = signal<ParsedCrd | undefined>(undefined);

  resource = signal<KubeResource | undefined>(undefined);

  // The CRD is the authoritative source for kind/apiVersion: a resource resolved
  // via the list-and-match fallback (deep link without ?ns=) is a List item,
  // which the apiserver returns without kind/apiVersion set.
  kind = computed(() => this.crdDef()?.kind ?? this.resource()?.kind ?? '');

  apiVersion = computed(() => {
    const crd = this.crdDef();
    if (crd) return `${crd.group}/${crd.version}`;
    return this.resource()?.apiVersion ?? '';
  });

  specSections = computed(() => {
    const crd = this.crdDef();
    if (!crd) return [];
    const fields = Object.entries(crd.specSchema.properties) as [string, CrdPropertySchema][];
    return [{ name: 'Configuration', fields }];
  });

  statusFields = computed<[string, unknown][]>(() => {
    const r = this.resource();
    if (!r?.status) return [];
    return Object.entries(r.status);
  });

  constructor() {
    effect(() => {
      const r = this.resource();
      this.titleService.setTitle(r?.metadata.name);
    });

    // Another project's detail reuses this component, so follow the route.
    effect(() => {
      const projectId = this.scope().projectId ?? '';
      untracked(() => this.projectNamespaces.load(projectId));
    });

    // On a project page the effect fires when selectedClusterId is set by
    // loadClusters() in ngOnInit. It follows the route too: another resource's
    // detail reuses this component (a sheet that navigates to the resource it
    // just created). On a project route it waits for the project's namespaces,
    // which the resource is checked against, and loads again when they do.
    effect(() => {
      const clusterId = this.clusterId();
      const target = this.resourceTarget();
      if (clusterId !== null && this.namespacesSettled()) {
        untracked(() => this.loadCrdAndResource(clusterId, target));
      }
    });

    pollResources(inject(DestroyRef), () => this.refreshResource());
  }

  async ngOnInit(): Promise<void> {
    // A cluster route names its cluster; only a project route needs the list.
    if (this.scope().clusterId !== null) return;
    try {
      // Sets selectedClusterId on completion, triggering the effect above.
      await this.clusterContext.loadClusters();
    } catch {
      this.errorMessage.set('Failed to load clusters.');
    }
  }

  private async loadCrdAndResource(clusterId: string, target: ResourceTarget): Promise<void> {
    this.loads += 1;
    const load = this.loads;
    this.isLoading.set(true);
    this.errorMessage.set(null);
    // What was shown is another resource's, or another cluster's. The CRD
    // too: the route may name another kind, whose schema and custom page
    // the previous one's must not stand in for, nor be polled with should
    // this load fail.
    this.crdDef.set(undefined);
    this.resource.set(undefined);

    const { projectId } = this.scope();

    try {
      const { crd, resource } = await this.loader.loadCrdAndResource(
        target.pluginName,
        target.resourceKind,
        clusterId,
        target.name,
        target.namespace,
        projectId ? { projectId } : undefined,
      );
      if (load !== this.loads) return;
      this.crdDef.set(crd);
      this.resource.set(this.withinProject(crd, resource));
    } catch (err) {
      if (load !== this.loads) return;
      // eslint-disable-next-line no-console
      console.error('[ResourceDetail] Failed to load resource:', err);
      this.errorMessage.set('Failed to load resource. Please try again.');
    } finally {
      if (load === this.loads) this.isLoading.set(false);
    }
  }

  /**
   * The poll's refresh, so the status and conditions follow the cluster.
   * Re-reads the resource only, without the loading state, which would blank
   * the page every few seconds. A custom detail UI reads its own, but the title
   * above it carries the condition badge, so it is read for that page too; the
   * frame is keyed on the route, not on this value, so it stays as it is. Read
   * by the loaded resource's own name and namespace, as the
   * delete is. Held back while a delete is out: the resource vanishing under
   * the modal would swap the page for "not found" before the delete returns.
   * A resource that is gone does show as gone, and keeps being read by the
   * route's name: a 404 can be passing (a CRD not served for a moment during a
   * plugin upgrade), and the resource then shows again by itself. A failed poll
   * keeps what is shown, and the next one tries again. Until the CRD has been
   * read it retries the whole load instead: one that failed, or found the CRD
   * not served yet, would otherwise stay empty after the plugin recovers.
   */
  private async refreshResource(): Promise<void> {
    const crd = this.crdDef();
    const clusterId = this.clusterId();
    const current = this.resource();
    const { projectId } = this.scope();
    const load = this.loads;
    if (clusterId === null || this.isLoading() || this.deleting()) return;
    if (!crd) {
      await this.retryLoad(clusterId);
      return;
    }
    try {
      const resource = await this.loader.loadResource(
        this.pluginName(),
        crd,
        clusterId,
        current?.metadata.name ?? this.resourceId(),
        current ? current.metadata.namespace : this.resourceNamespace(),
        projectId ? { projectId } : undefined,
      );
      // Moved on to another resource or cluster, or deleting, while this was out.
      if (load !== this.loads || this.deleting()) return;
      if (this.resource()?.metadata.uid !== current?.metadata.uid) return;
      if (this.clusterId() !== clusterId) return;
      this.resource.set(this.withinProject(crd, resource));
    } catch {
      // Kept as is; see above.
    }
  }

  /** loadCrdAndResource without its loading state, which would put a spinner
   *  over the error every few seconds. Clears the error once the load works. */
  private async retryLoad(clusterId: string): Promise<void> {
    const load = this.loads;
    const target = this.resourceTarget();
    const { projectId } = this.scope();
    try {
      const { crd, resource } = await this.loader.loadCrdAndResource(
        target.pluginName,
        target.resourceKind,
        clusterId,
        target.name,
        target.namespace,
        projectId ? { projectId } : undefined,
      );
      // A full load started, for this resource or another, while this was out.
      if (!crd || load !== this.loads || this.crdDef() !== undefined) return;
      if (this.clusterId() !== clusterId) return;
      this.crdDef.set(crd);
      this.resource.set(this.withinProject(crd, resource));
      this.errorMessage.set(null);
    } catch {
      // Kept as is; see refreshResource.
    }
  }

  readonly listLink = ['..'];

  /** The same destination as an href, so the back link is a real link: it can be
   *  middle-clicked and copied. routerLink cannot reach the anchor, which lives
   *  in nldd-link's shadow DOM. */
  get listHref(): string {
    return this.router.createUrlTree(this.listLink, { relativeTo: this.route }).toString();
  }

  /** Names the list the back button returns to: the same label as the list's
   *  own title, so the button says where it goes. */
  kindLabel = computed(() =>
    resourceListLabel(
      this.plugin()?.menu[this.scope().menuSection]?.find((i) => i.crd === this.resourceKind()),
      this.crdDef()?.kind,
      this.resourceKind(),
    ),
  );

  /** The title: the loaded resource's own name, else the route's, so a custom
   *  page has its title before the console has read the resource. */
  resourceName = computed(() => this.resource()?.metadata.name ?? this.resourceId());

  /** Where the title bar's back button leads: the cluster or project page the
   *  resource is listed on. The way back to the list is a link in the page itself. */
  backPath = computed(() => this.scope().backPath);

  // The project's namespaces, forwarded to the plugin iframe: custom detail
  // UIs embed create flows (the ceph-rook Buckets section), which need the
  // same namespace choices the create view gets. The iframe is held back until
  // they have settled.
  private projectNamespaces = new ProjectNamespacesLoader(
    inject(ProjectNamespacesService),
    'ResourceDetail',
  );

  namespaces = this.projectNamespaces.names;

  namespaceDisplayNames = this.projectNamespaces.displayNames;

  namespacesSettled = this.projectNamespaces.settled;

  /** On a project route, a namespaced resource outside the project's
   *  namespaces (a hand-written ?ns=) shows as not found. Unchecked when the
   *  lookup failed: the cluster's RBAC still applies. */
  private withinProject(
    crd: ParsedCrd | undefined,
    resource: KubeResource | undefined,
  ): KubeResource | undefined {
    if (!resource || crd?.scope !== 'Namespaced' || this.scope().projectId === null)
      return resource;
    if (this.projectNamespaces.failed()) return resource;
    return this.namespaces().includes(resource.metadata.namespace ?? '') ? resource : undefined;
  }

  /** withinProject for the custom UI, which reads the resource itself: the
   *  route's ?ns= outside the project shows as not found instead. */
  protected namespaceOutsideProject = computed(() => {
    const ns = this.resourceNamespace();
    if (ns === undefined || this.scope().projectId === null) return false;
    if (!this.namespacesSettled() || this.projectNamespaces.failed()) return false;
    return !this.namespaces().includes(ns);
  });

  goToList(event?: Event) {
    // The back event bubbles and composes, so the split view in the shell hears
    // it too and would navigate one step further up on its own.
    event?.stopPropagation();
    this.router.navigate(this.listLink, { relativeTo: this.route });
  }

  onBackClick(event: Event) {
    if (opensElsewhere(event)) return;
    event.preventDefault();
    this.router.navigate(this.listLink, { relativeTo: this.route });
  }

  showDeleteModal = signal(false);

  deleting = signal(false);

  deleteError = signal<string | null>(null);

  // Only offer delete in the native detail view — custom-UI plugins manage their
  // own resources through their iframe.
  private perm = inject(PermissionService);

  private projectPerm = this.perm.watchProject(() => this.scope().projectId);

  private clusterPerm = this.perm.watchCluster(() => this.scope().clusterId);

  /** Deleting takes a project admin in a project's namespaces, and
   *  cluster-wide access for the cluster's own resources. */
  private mayChange = computed(() =>
    this.scope().projectId !== null
      ? this.projectPerm().canEdit
      : this.clusterPerm().canManagePlugins,
  );

  canDelete = computed(
    () => this.mayChange() && !this.customUIUrl() && this.resource() !== undefined,
  );

  openDeleteModal(): void {
    this.deleteError.set(null);
    this.showDeleteModal.set(true);
  }

  closeDeleteModal(): void {
    if (!this.deleting()) this.showDeleteModal.set(false);
  }

  async confirmDelete(): Promise<void> {
    const crd = this.crdDef();
    const clusterId = this.clusterId();
    const resource = this.resource();
    if (!crd || !clusterId || !resource) return;

    this.deleting.set(true);
    this.deleteError.set(null);
    try {
      // Delete by the loaded resource's own name/namespace, not the route's ?ns=
      // query param: a deep link without ?ns= still resolves the resource via the
      // list-and-match fallback, so metadata.namespace is the authoritative value.
      await this.loader.deleteResource(
        this.pluginName(),
        crd,
        clusterId,
        resource.metadata.name,
        resource.metadata.namespace,
      );
      this.showDeleteModal.set(false);
      this.router.navigate(this.listLink, { relativeTo: this.route });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[ResourceDetail] Failed to delete resource:', err);
      this.deleteError.set(deleteErrorMessage(err));
    } finally {
      this.deleting.set(false);
    }
  }

  formatLabel = fieldNameToLabel;

  formatDateValue = toDateValue;

  formatSimpleValue = toSimpleValue;

  /**
   * A condition as one badge: the type and its status in the same breath, so a
   * row does not need a column that only ever says True or False. `status` is
   * True, False or Unknown, and the type names what it is about.
   */
  // eslint-disable-next-line class-methods-use-this
  conditionBadge(type: string, status: unknown): { text: string; color: string } {
    if (status === 'True') return { text: type, color: 'success' };
    if (status === 'False') {
      return { text: `Not ${type.charAt(0).toLowerCase()}${type.slice(1)}`, color: 'warning' };
    }
    return { text: `${type} unknown`, color: 'neutral' };
  }

  /** Every condition the resource reports, each with its own status, message and
   *  the moment it last changed. Usually one, but a controller is free to keep
   *  several apart, and then they each have their own history. */
  conditions = computed(() =>
    this.statusFields()
      .filter(([key, value]) => checkIsConditionsField(key, value))
      .flatMap(([, value]) => toArray(value))
      .map((entry) => toRecord(entry)),
  );

  /**
   * Better words for status fields whose own name reads like schema. The console
   * knows nothing about a plugin, so this stays a short list of names we can
   * improve on rather than a place to describe a plugin's whole vocabulary; a
   * field that is not in it keeps the name the CRD gave it.
   *
   * `notAfter` is the moment the certificate stops being valid, and
   * `renewalTime` the moment the platform renews it. That second one lies in
   * the future, hence "Renews on" and not "Renewed on".
   */
  private static readonly STATUS_LABELS: Record<string, string> = {
    notAfter: 'Valid until',
    notBefore: 'Valid from',
    renewalTime: 'Renews on',
  };

  // eslint-disable-next-line class-methods-use-this
  statusLabel(key: string): string {
    return ResourceDetailComponent.STATUS_LABELS[key] ?? fieldNameToLabel(key);
  }

  /** What the status reports outside its conditions: single values like a
   *  certificate's expiry. They read as facts about the resource, so they join
   *  the list at the top and leave the status block to the conditions. */
  flatStatusFields = computed(() =>
    this.statusFields().filter(([key, value]) => !checkIsConditionsField(key, value)),
  );

  /** Those fields as rows: a list or an object is laid out under its name
   *  rather than printed as JSON (a Gateway's addresses and listeners). */
  statusRows = computed<StatusRow[]>(() =>
    this.flatStatusFields().flatMap(([key, value]) => statusRows(key, value, this.statusLabel(key))),
  );

  /** How far a nested status row is indented: 16px a level, as the spec
   *  section indents an object's keys, up to the spacer cell's 64. */
  // eslint-disable-next-line class-methods-use-this
  statusIndent(depth: number): number {
    return Math.min(depth, 4) * 16;
  }

  /** The one that says whether the thing works, beside the title where a cluster
   *  carries its status too. The printer column the list's card carries its badge
   *  from, so both pages say the same (a Gateway's Programmed, not its Accepted);
   *  without one Ready if there is one, otherwise the first. */
  primaryCondition = computed<{ text: string; color: string } | null>(() => {
    const resource = this.resource();
    const printed = resource
      ? (this.crdDef()?.additionalPrinterColumns ?? [])
          .map((col) => printedConditionBadge(col, printerColumnValue(resource, col)))
          .find((badge) => badge !== null)
      : undefined;
    if (printed) return printed;
    const all = this.conditions();
    const ready = all.find((entry) => entry['type'] === 'Ready') ?? all[0];
    return ready ? this.conditionBadge(String(ready['type'] ?? ''), ready['status']) : null;
  });

  isConditionsField = checkIsConditionsField;

  /**
   * An object whose values are all scalars reads as rows of its own: the field
   * name as a heading and one indented row per key, so the name is said once
   * instead of at the start of every line. Anything deeper stays with the field
   * renderer, which knows how to fold it into a single cell.
   */
  // eslint-disable-next-line class-methods-use-this
  flatObjectEntries(value: unknown): [string, unknown][] | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return null;
    if (entries.some(([, entry]) => entry !== null && typeof entry === 'object')) return null;
    return entries;
  }

  /** A field off a condition as a plain string, for the template. */
  // eslint-disable-next-line class-methods-use-this
  asRecordValue(entry: Record<string, unknown>, key: string): string {
    const value = entry[key];
    return value == null ? '' : String(value);
  }

  asArray = toArray;

  asRecord = toRecord;

  getSpecValue(fieldName: string): unknown {
    return this.resource()?.spec?.[fieldName] ?? null;
  }
}
