import {
  DestroyRef,
  Injectable,
  type Signal,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router } from '@angular/router';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { filter, firstValueFrom } from 'rxjs';
import { PERMISSION } from '../connect/tokens';
import {
  GetClusterPermissionsRequestSchema,
  GetOrganizationPermissionsRequestSchema,
  GetProjectPermissionsRequestSchema,
} from '../generated/v1/permission_pb';
import OrganizationContextService from './organization-context.service';
import { OrganizationDataService } from './organization-data.service';
import { NotificationService } from './notification.service';

/** Where an answer about permissions stands. Until it is `loaded` every
 *  capability reads false, so an action does not show and then vanish for a
 *  viewer. `error` is not "no": it is "we could not ask", and nothing should
 *  read it as the user being a viewer. */
export type PermissionState = 'loading' | 'loaded' | 'error';

export interface OrganizationPermissions {
  canEdit: boolean;
  canCreateCluster: boolean;
  canInviteMember: boolean;
  canEditMember: boolean;
  canDeleteMember: boolean;
  canCreateApiKey: boolean;
  canCreatePlugin: boolean;
  canViewLogs: boolean;
  allProjectsViewable: boolean;
  viewableProjectIds: ReadonlySet<string>;
  /** On any of the organization's clusters, for a form that picks one. */
  canCreateProject: boolean;
  /** Install plugins and see what is installed, on every cluster. */
  canManagePlugins: boolean;
  /** The projects where ProjectPermissions.canCreateNamespace holds, for a
   *  menu that offers it per project without asking per project. */
  canCreateNamespaceProjectIds: ReadonlySet<string>;
  /** The same for ProjectPermissions.canManageMembers. */
  canManageMembersProjectIds: ReadonlySet<string>;
}

export interface ClusterPermissions {
  canEdit: boolean;
  canDelete: boolean;
  canCreateNodePool: boolean;
  canCreateProject: boolean;
  canViewLogs: boolean;
  /** A ServiceAccount in the cluster: organization admins and members of one
   *  of its projects. */
  canUseKubeconfig: boolean;
  /** Installed plugins, installing them and cluster-wide plugin resources:
   *  only organization admins have cluster-wide access in the cluster. */
  canManagePlugins: boolean;
}

export interface ProjectPermissions {
  canView: boolean;
  canEdit: boolean;
  canDelete: boolean;
  canManageMembers: boolean;
  canCreateNamespace: boolean;
}

export const NO_ORGANIZATION_PERMISSIONS: OrganizationPermissions = {
  canEdit: false,
  canCreateCluster: false,
  canInviteMember: false,
  canEditMember: false,
  canDeleteMember: false,
  canCreateApiKey: false,
  canCreatePlugin: false,
  canViewLogs: false,
  allProjectsViewable: false,
  viewableProjectIds: new Set(),
  canCreateProject: false,
  canManagePlugins: false,
  canCreateNamespaceProjectIds: new Set(),
  canManageMembersProjectIds: new Set(),
};

export const NO_CLUSTER_PERMISSIONS: ClusterPermissions = {
  canEdit: false,
  canDelete: false,
  canCreateNodePool: false,
  canCreateProject: false,
  canViewLogs: false,
  canUseKubeconfig: false,
  canManagePlugins: false,
};

export const NO_PROJECT_PERMISSIONS: ProjectPermissions = {
  canView: false,
  canEdit: false,
  canDelete: false,
  canManageMembers: false,
  canCreateNamespace: false,
};

interface Entry<T> {
  state: PermissionState;
  /** The last answer, kept while a fresh one is on its way. */
  value: T | null;
}

/** How often a failed request is tried again, and how long to wait first. */
const RETRIES = 3;
const RETRY_DELAY_MS = 1000;

/** How long an answer about the organization is fresh enough that moving to
 *  another page does not ask again. */
const ORGANIZATION_REFRESH_MS = 15_000;

/** The entry for id with its state set to state, keeping any earlier answer:
 *  while a fresh one loads, or after asking again failed, the last answer is
 *  still the best one there is. */
function withEntry<T>(
  map: ReadonlyMap<string, Entry<T>>,
  id: string,
  state: PermissionState,
): ReadonlyMap<string, Entry<T>> {
  const value = map.get(id)?.value ?? null;
  return new Map(map).set(id, { state: value ? 'loaded' : state, value });
}

/** A definite no rather than a failure to ask: the object is not the user's
 *  to see, or is gone. */
function isRefusal(error: unknown): boolean {
  const { code } = ConnectError.from(error);
  return code === Code.PermissionDenied || code === Code.NotFound;
}

/**
 * What the signed-in user may do in the current organization, on a cluster
 * and on a project, as organization-api's PermissionService says. Pages hide
 * what the user may not do instead of offering an action that can only fail.
 * The server still checks every call: this is only about what to show.
 *
 * Organization permissions load whenever the organization changes and again
 * when membersChanged fires, since your own role may be what changed. Someone
 * else may change it too, such as an admin who adds you to a project from
 * their own session, so they are also asked again when you move to another
 * page, at most every ORGANIZATION_REFRESH_MS. Cluster
 * and project permissions load when a page asks for them through
 * watchCluster()/watchProject(), and are asked again on every page visit: the
 * last answer shows meanwhile, and an object created a moment ago gets a
 * fresh answer once its permissions have synced.
 */
@Injectable({
  providedIn: 'root',
})
export default class PermissionService {
  private client = inject(PERMISSION);

  private organizationContext = inject(OrganizationContextService);

  private organizationData = inject(OrganizationDataService);

  private notifications = inject(NotificationService);

  /** The organization the cached answers belong to. */
  private organizationId: string | null = null;

  /** Bumped when the organization changes; an answer that comes back under
   *  another generation belongs to a cache that is gone and is dropped. */
  private generation = 0;

  private organizationLoad: Promise<void> | null = null;

  /** When the organization's permissions were last asked for. */
  private organizationAskedAt = 0;

  /** One notice per organization when permissions cannot be checked. */
  private warned = false;

  /** Retries waiting to run, cleared when the service goes. */
  private readonly retryTimers = new Set<ReturnType<typeof setTimeout>>();

  private readonly stopRetries = inject(DestroyRef).onDestroy(() => {
    this.generation += 1;
    this.retryTimers.forEach((timer) => clearTimeout(timer));
    this.retryTimers.clear();
  });

  private readonly organizationEntry = signal<Entry<OrganizationPermissions>>({
    state: 'loading',
    value: null,
  });

  private readonly clusters = signal<ReadonlyMap<string, Entry<ClusterPermissions>>>(new Map());

  private readonly projects = signal<ReadonlyMap<string, Entry<ProjectPermissions>>>(new Map());

  private readonly clusterLoads = new Map<string, Promise<void>>();

  private readonly projectLoads = new Map<string, Promise<void>>();

  readonly organizationState = computed(() => this.organizationEntry().state);

  /** What the user may do in the current organization; all false until known. */
  readonly organization = computed(
    () => this.organizationEntry().value ?? NO_ORGANIZATION_PERMISSIONS,
  );

  /** Only once the answer is in: a failed request must not read as "viewer". */
  readonly isOrganizationViewer = computed(
    () => this.organizationEntry().state === 'loaded' && !this.organization().canEdit,
  );

  private readonly loadOnOrganizationChange = effect(() => {
    const id = this.organizationContext.currentOrganizationId();
    untracked(() => {
      if (id === null) {
        this.reset(null);
        return;
      }
      this.ensureOrganization();
    });
  });

  private seenMembersChanged = this.organizationData.membersChanged();

  private readonly reloadOnMembersChanged = effect(() => {
    const changed = this.organizationData.membersChanged();
    if (changed === this.seenMembersChanged) return;
    this.seenMembersChanged = changed;
    untracked(() => this.refreshAll());
  });

  private readonly router = inject(Router);

  private readonly refreshOnNavigation = this.router.events
    .pipe(filter((event) => event instanceof NavigationEnd), takeUntilDestroyed())
    .subscribe(() => this.refreshOrganization());

  /** Whether a project is one the user may not open, to show it as such. False
   *  until the answer is in, so nobody sees a project marked closed and then
   *  opened. */
  isClosedProject(projectId: string): boolean {
    if (this.organizationEntry().state !== 'loaded') return false;
    const organization = this.organization();
    return !organization.allProjectsViewable && !organization.viewableProjectIds.has(projectId);
  }

  /** The permissions on the cluster `id()` names, loaded when it changes and
   *  each time the calling page is created. Call from an injection context,
   *  such as a field initializer. */
  watchCluster(id: () => string | null | undefined): Signal<ClusterPermissions> {
    effect(() => {
      const clusterId = id();
      if (clusterId) untracked(() => this.loadCluster(clusterId));
    });
    return computed(() => {
      const clusterId = id();
      return (clusterId && this.clusters().get(clusterId)?.value) || NO_CLUSTER_PERMISSIONS;
    });
  }

  /** Where the answer about a cluster stands, to tell "not allowed" from
   *  "not known yet". */
  clusterState(clusterId: string | null | undefined): PermissionState {
    return (clusterId && this.clusters().get(clusterId)?.state) || 'loading';
  }

  /** The same for a project. */
  projectState(projectId: string | null | undefined): PermissionState {
    return (projectId && this.projects().get(projectId)?.state) || 'loading';
  }

  /** The permissions on the project `id()` names, as watchCluster() does for
   *  a cluster. */
  watchProject(id: () => string | null | undefined): Signal<ProjectPermissions> {
    effect(() => {
      const projectId = id();
      if (projectId) untracked(() => this.loadProject(projectId));
    });
    return computed(() => {
      const projectId = id();
      return (projectId && this.projects().get(projectId)?.value) || NO_PROJECT_PERMISSIONS;
    });
  }

  /** For route guards: the organization's permissions once they have been
   *  asked for, with how that went. */
  async organizationReady(): Promise<{
    state: PermissionState;
    permissions: OrganizationPermissions;
  }> {
    await this.organizationContext.organizationIdSet();
    await this.ensureOrganization();
    return { state: this.organizationEntry().state, permissions: this.organization() };
  }

  /** For route guards: a fresh answer about one cluster. */
  async clusterReady(
    clusterId: string,
  ): Promise<{ state: PermissionState; permissions: ClusterPermissions }> {
    await this.organizationContext.organizationIdSet();
    await this.loadCluster(clusterId);
    const entry = this.clusters().get(clusterId);
    return {
      state: entry?.state ?? 'error',
      permissions: entry?.value ?? NO_CLUSTER_PERMISSIONS,
    };
  }

  /** The answer watchCluster() has or is getting about a cluster, for a page
   *  that watches it and must wait for it: unlike clusterReady() it does not
   *  ask again once the answer is in. */
  async clusterSettled(
    clusterId: string,
  ): Promise<{ state: PermissionState; permissions: ClusterPermissions }> {
    await this.organizationContext.organizationIdSet();
    const inFlight = this.clusterLoads.get(clusterId);
    if (inFlight) await inFlight;
    else if (this.clusters().get(clusterId)?.state !== 'loaded') await this.loadCluster(clusterId);
    const entry = this.clusters().get(clusterId);
    return {
      state: entry?.state ?? 'error',
      permissions: entry?.value ?? NO_CLUSTER_PERMISSIONS,
    };
  }

  /** For route guards: a fresh answer about one project. */
  async projectReady(
    projectId: string,
  ): Promise<{ state: PermissionState; permissions: ProjectPermissions }> {
    await this.organizationContext.organizationIdSet();
    await this.loadProject(projectId);
    const entry = this.projects().get(projectId);
    return {
      state: entry?.state ?? 'error',
      permissions: entry?.value ?? NO_PROJECT_PERMISSIONS,
    };
  }

  /** Starts the organization's load if the organization changed since the
   *  last one, and returns the load in progress or done. */
  private ensureOrganization(): Promise<void> {
    const id = this.organizationContext.currentOrganizationId();
    if (id === null) return Promise.resolve();
    if (id !== this.organizationId) this.reset(id);
    if (!this.organizationLoad) this.organizationLoad = this.loadOrganization(this.generation, 0);
    return this.organizationLoad;
  }

  private reset(organizationId: string | null) {
    this.organizationId = organizationId;
    this.generation += 1;
    this.organizationLoad = null;
    this.warned = false;
    this.organizationEntry.set({ state: 'loading', value: null });
    this.clusters.set(new Map());
    this.projects.set(new Map());
    this.clusterLoads.clear();
    this.projectLoads.clear();
  }

  /** Asks again for everything known: your own role may have changed. The
   *  answers on screen stay until the new ones are in. A new generation drops
   *  the answers still on their way, which were asked before the change and
   *  could otherwise land after the fresh ones. */
  private refreshAll() {
    if (this.organizationId === null) return;
    this.generation += 1;
    this.clusterLoads.clear();
    this.projectLoads.clear();
    this.organizationLoad = this.loadOrganization(this.generation, 0);
    [...this.clusters().keys()].forEach((id) => this.loadCluster(id));
    [...this.projects().keys()].forEach((id) => this.loadProject(id));
  }

  /** Asks again for the organization's permissions, in the background: the
   *  answer on screen stays until the new one is in, and stays if asking
   *  fails. Nothing on the way is dropped, so a guard waiting on it is not
   *  held up. */
  private refreshOrganization() {
    if (this.organizationId === null || this.organizationEntry().state !== 'loaded') return;
    if (Date.now() - this.organizationAskedAt < ORGANIZATION_REFRESH_MS) return;
    this.loadOrganization(this.generation, 0, true);
  }

  private async loadOrganization(
    generation: number,
    attempt: number,
    background = false,
  ): Promise<void> {
    this.organizationAskedAt = Date.now();
    try {
      const response = await firstValueFrom(
        this.client.getOrganizationPermissions(
          create(GetOrganizationPermissionsRequestSchema, {}),
        ),
      );
      if (generation !== this.generation) return;
      this.organizationEntry.set({
        state: 'loaded',
        value: {
          canEdit: response.canEdit,
          canCreateCluster: response.canCreateCluster,
          canInviteMember: response.canInviteMember,
          canEditMember: response.canEditMember,
          canDeleteMember: response.canDeleteMember,
          canCreateApiKey: response.canCreateApiKey,
          canCreatePlugin: response.canCreatePlugin,
          canViewLogs: response.canViewLogs,
          allProjectsViewable: response.allProjectsViewable,
          viewableProjectIds: new Set(response.viewableProjectIds),
          canCreateProject: response.canCreateProject,
          canManagePlugins: response.canManagePlugins,
          canCreateNamespaceProjectIds: new Set(response.canCreateNamespaceProjectIds),
          canManageMembersProjectIds: new Set(response.canManageMembersProjectIds),
        },
      });
    } catch (error) {
      if (generation !== this.generation) return;
      if (background) {
        // The last answer still holds; the next page visit asks again.
        // eslint-disable-next-line no-console
        console.error('Error refreshing permissions:', error);
        return;
      }
      this.organizationEntry.update((entry) => ({
        state: entry.value ? entry.state : 'error',
        value: entry.value,
      }));
      this.failed(error, attempt, () => {
        this.organizationLoad = this.loadOrganization(generation, attempt + 1);
      });
    }
  }

  private loadCluster(clusterId: string): Promise<void> {
    const inFlight = this.clusterLoads.get(clusterId);
    if (inFlight) return inFlight;
    // A page opened by its address may ask before the organization's id, and
    // with it the Fun-Organization header, is there.
    const load: Promise<void> = this.organizationContext
      .organizationIdSet()
      .then(() => {
        this.ensureOrganization();
        return this.fetchCluster(clusterId, this.generation, 0);
      })
      .catch(() => {
        // The organization was cleared while waiting: nothing to load.
      })
      .finally(() => {
        if (this.clusterLoads.get(clusterId) === load) this.clusterLoads.delete(clusterId);
      });
    this.clusterLoads.set(clusterId, load);
    return load;
  }

  private async fetchCluster(clusterId: string, generation: number, attempt: number) {
    this.clusters.update((map) => withEntry(map, clusterId, 'loading'));
    try {
      const response = await firstValueFrom(
        this.client.getClusterPermissions(create(GetClusterPermissionsRequestSchema, { clusterId })),
      );
      if (generation !== this.generation) return;
      this.clusters.update((map) =>
        new Map(map).set(clusterId, {
          state: 'loaded',
          value: {
            canEdit: response.canEdit,
            canDelete: response.canDelete,
            canCreateNodePool: response.canCreateNodePool,
            canCreateProject: response.canCreateProject,
            canViewLogs: response.canViewLogs,
            canUseKubeconfig: response.canUseKubeconfig,
            canManagePlugins: response.canManagePlugins,
          },
        }),
      );
    } catch (error) {
      if (generation !== this.generation) return;
      if (isRefusal(error)) {
        this.clusters.update((map) =>
          new Map(map).set(clusterId, { state: 'loaded', value: NO_CLUSTER_PERMISSIONS }),
        );
        return;
      }
      this.clusters.update((map) => withEntry(map, clusterId, 'error'));
      this.failed(error, attempt, () => {
        this.fetchCluster(clusterId, generation, attempt + 1);
      });
    }
  }

  private loadProject(projectId: string): Promise<void> {
    const inFlight = this.projectLoads.get(projectId);
    if (inFlight) return inFlight;
    // A page opened by its address may ask before the organization's id, and
    // with it the Fun-Organization header, is there.
    const load: Promise<void> = this.organizationContext
      .organizationIdSet()
      .then(() => {
        this.ensureOrganization();
        return this.fetchProject(projectId, this.generation, 0);
      })
      .catch(() => {
        // The organization was cleared while waiting: nothing to load.
      })
      .finally(() => {
        if (this.projectLoads.get(projectId) === load) this.projectLoads.delete(projectId);
      });
    this.projectLoads.set(projectId, load);
    return load;
  }

  private async fetchProject(projectId: string, generation: number, attempt: number) {
    this.projects.update((map) => withEntry(map, projectId, 'loading'));
    try {
      const response = await firstValueFrom(
        this.client.getProjectPermissions(create(GetProjectPermissionsRequestSchema, { projectId })),
      );
      if (generation !== this.generation) return;
      this.projects.update((map) =>
        new Map(map).set(projectId, {
          state: 'loaded',
          value: {
            canView: response.canView,
            canEdit: response.canEdit,
            canDelete: response.canDelete,
            canManageMembers: response.canManageMembers,
            canCreateNamespace: response.canCreateNamespace,
          },
        }),
      );
    } catch (error) {
      if (generation !== this.generation) return;
      if (isRefusal(error)) {
        this.projects.update((map) =>
          new Map(map).set(projectId, { state: 'loaded', value: NO_PROJECT_PERMISSIONS }),
        );
        return;
      }
      this.projects.update((map) => withEntry(map, projectId, 'error'));
      this.failed(error, attempt, () => {
        this.fetchProject(projectId, generation, attempt + 1);
      });
    }
  }

  /** Says once that permissions could not be checked, and tries again a few
   *  times with a growing pause. */
  private failed(error: unknown, attempt: number, retry: () => void) {
    // eslint-disable-next-line no-console
    console.error('Error loading permissions:', error);
    if (!this.warned) {
      this.warned = true;
      this.notifications.warning(
        'Could not check what you may do here',
        'Some actions stay hidden until Fundament answers. Reload the page to try again.',
      );
    }
    if (attempt + 1 >= RETRIES) return;
    const { generation } = this;
    const timer = setTimeout(() => {
      this.retryTimers.delete(timer);
      if (generation === this.generation) retry();
    }, RETRY_DELAY_MS * 2 ** attempt);
    this.retryTimers.add(timer);
  }
}
