import { type Provider, computed, signal } from '@angular/core';
import PermissionService, {
  type ClusterPermissions,
  type OrganizationPermissions,
  type ProjectPermissions,
} from './permission.service';

export const ALL_ORGANIZATION: OrganizationPermissions = {
  canEdit: true,
  canCreateCluster: true,
  canInviteMember: true,
  canEditMember: true,
  canDeleteMember: true,
  canCreateApiKey: true,
  canCreatePlugin: true,
  canViewLogs: true,
  allProjectsViewable: true,
  viewableProjectIds: new Set(),
  canCreateProject: true,
  canManagePlugins: true,
  canCreateNamespaceProjectIds: new Set(),
  canManageMembersProjectIds: new Set(),
};

const ALL_CLUSTER: ClusterPermissions = {
  canEdit: true,
  canDelete: true,
  canCreateNodePool: true,
  canCreateProject: true,
  canViewLogs: true,
  canUseKubeconfig: true,
  canManagePlugins: true,
};

const ALL_PROJECT: ProjectPermissions = {
  canView: true,
  canEdit: true,
  canDelete: true,
  canManageMembers: true,
  canCreateNamespace: true,
};

/**
 * A PermissionService for an organization admin, who may do everything: for
 * specs about a page rather than about who may use it. Override what a spec
 * needs, such as `organization`, through `overrides`; what follows from the
 * organization's permissions follows the override.
 */
export default function provideAllPermissions(overrides: Partial<PermissionService> = {}): Provider {
  const organization = overrides.organization ?? signal(ALL_ORGANIZATION).asReadonly();
  // Every public member, so the compiler names one this stub lacks.
  const stub: { [K in keyof PermissionService]: unknown } = {
    organization,
    organizationState: signal('loaded' as const).asReadonly(),
    isOrganizationViewer: computed(() => !organization().canEdit),
    isClosedProject: (projectId: string) =>
      !organization().allProjectsViewable && !organization().viewableProjectIds.has(projectId),
    watchCluster: () => signal(ALL_CLUSTER).asReadonly(),
    watchProject: () => signal(ALL_PROJECT).asReadonly(),
    clusterState: () => 'loaded' as const,
    projectState: () => 'loaded' as const,
    organizationReady: async () => ({ state: 'loaded' as const, permissions: organization() }),
    clusterReady: async () => ({ state: 'loaded' as const, permissions: ALL_CLUSTER }),
    clusterSettled: async () => ({ state: 'loaded' as const, permissions: ALL_CLUSTER }),
    projectReady: async () => ({ state: 'loaded' as const, permissions: ALL_PROJECT }),
    ...overrides,
  };
  return { provide: PermissionService, useValue: stub };
}
