// Demo-only in-memory ConnectRPC transport for the static walkthrough build.
// Redirects every RPC to handwritten fixtures — no network, no backend.
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, Transport, createRouterTransport } from '@connectrpc/connect';
import { NodePoolStatus, type ContainerDefaults } from '../../generated/v1/common_pb';
import {
  PermissionService,
  GetOrganizationPermissionsResponseSchema,
  GetClusterPermissionsResponseSchema,
  GetProjectPermissionsResponseSchema,
} from '../../generated/v1/permission_pb';
import {
  OrganizationService,
  ListOrganizationsResponseSchema,
  GetOrganizationQuotasResponseSchema,
  GetOrganizationResponseSchema,
} from '../../generated/v1/organization_pb';
import {
  ClusterService,
  ListClustersResponseSchema,
  GetClusterResponseSchema,
  ListNodePoolsResponseSchema,
  GetClusterActivityResponseSchema,
  CreateClusterResponseSchema,
  ListRegionsResponseSchema,
  ListClustersResponse_ClusterSummarySchema,
  ClusterDetailsSchema,
  GetClusterDefaultsResponseSchema,
  UpdateClusterDefaultsResponseSchema,
  NodePoolSchema,
  SetNodePoolsResponseSchema,
} from '../../generated/v1/cluster_pb';
import {
  NamespaceService,
  ListClusterNamespacesResponseSchema,
  ListProjectNamespacesResponseSchema,
  GetNamespaceByProjectAndNameResponseSchema,
  CreateNamespaceResponseSchema,
  DeleteNamespaceResponseSchema,
  NamespaceSchema,
} from '../../generated/v1/namespace_pb';
import {
  ProjectService,
  ListProjectsResponseSchema,
  GetProjectResponseSchema,
  ListProjectMembersResponseSchema,
  GetProjectDefaultsResponseSchema,
  UpdateProjectDefaultsResponseSchema,
} from '../../generated/v1/project_pb';
import { MemberService, ListMembersResponseSchema } from '../../generated/v1/member_pb';
import { InviteService, ListInvitationsResponseSchema } from '../../generated/v1/invite_pb';
import { APIKeyService, ListAPIKeysResponseSchema } from '../../generated/v1/apikey_pb';
import {
  OverviewService,
  GetPlatformOverviewResponseSchema,
} from '../../generated/platform/v1/overview_pb';
import {
  CatalogService,
  ListPluginsResponseSchema as CatalogListPluginsResponseSchema,
  PluginSummarySchema as CatalogPluginSummarySchema,
  PluginDetailsSchema as CatalogPluginDetailsSchema,
  GetPluginResponseSchema as CatalogGetPluginResponseSchema,
  ListCategoriesResponseSchema as CatalogListCategoriesResponseSchema,
  ListPublishersResponseSchema as CatalogListPublishersResponseSchema,
  ListPluginVersionsResponseSchema as CatalogListPluginVersionsResponseSchema,
  ListPresetsResponseSchema as CatalogListPresetsResponseSchema,
  PublishedVersionSchema,
  GetPluginDefinitionResponseSchema as CatalogGetPluginDefinitionResponseSchema,
  type GetPluginRequest,
  type ListPluginVersionsRequest,
} from '../../generated/catalog/v1/catalog_pb';
import { InstallService } from '../../generated/install/v1/install_pb';
import {
  CategorySchema,
  PresetSchema,
  PublisherSchema,
  DocumentationLinkSchema as MarketplaceDocumentationLinkSchema,
} from '../../generated/marketplace/v1/common_pb';
import {
  LogsService,
  QueryLogsResponseSchema,
  GetLogHistogramResponseSchema,
  GetLogLabelsResponseSchema,
  LogEntrySchema,
  LogBackend,
  type QueryLogsRequest,
  type GetLogHistogramRequest,
  type TailLogsRequest,
  type GetLogLabelsRequest,
} from '../../generated/v1/logs_pb';
import { AuthnService, GetUserInfoResponseSchema } from '../../generated/authn/v1/authn_pb';
import {
  MetricsService,
  GetOrgWorkloadMetricsResponseSchema,
  GetProjectWorkloadMetricsResponseSchema,
  GetClusterWorkloadMetricsResponseSchema,
  GetWorkloadTimeSeriesResponseSchema,
  StreamWorkloadMetricsResponseSchema,
} from '../../generated/v1/metrics_pb';
import { ClusterStatus } from '../../generated/v1/common_pb';
import * as fx from './fixtures';

// Artificial latency so the app's loading/skeleton states are visible while presenting.
const LATENCY_MS = 260;
/**
 * The log fixtures are templates without a time of their own, so an entry is
 * stamped as it is handed out: the demo then always has lines inside whatever
 * range the page asks for, however long the tab has been open.
 */
function logEntry(line: fx.DemoLogLine, clusterId: string, at: Date) {
  return create(LogEntrySchema, {
    timestamp: timestampFromDate(at),
    level: line.level,
    cluster: clusterId,
    namespace: line.namespace,
    pod: line.pod,
    container: line.container,
    message: line.message,
    fields: line.fields ?? {},
  });
}

/** The same narrowing the backend would do, so the filter menus do something. */
function logMatches(
  line: fx.DemoLogLine,
  filter: { namespace: string; pod: string; container: string; search: string; levels: string[] },
): boolean {
  if (filter.namespace && line.namespace !== filter.namespace) return false;
  if (filter.pod && line.pod !== filter.pod) return false;
  if (filter.container && line.container !== filter.container) return false;
  if (filter.levels.length > 0 && !filter.levels.includes(line.level)) return false;
  if (filter.search && !line.message.toLowerCase().includes(filter.search.toLowerCase())) {
    return false;
  }
  return true;
}

const delay = (ms = LATENCY_MS) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

// The seeded 'system' organization publishes every demo plugin; catalog.v1
// returns its id and leaves the name to ListPublishers.
const DEMO_PUBLISHER_ID = 'org-system';

// The categories the fixtures actually use, deduplicated — the catalog serves
// the whole list, not one per plugin.
const demoCategories = () => {
  const byId = new Map<string, { id: string; name: string }>();
  fx.plugins.forEach((p) =>
    p.categories.forEach((c) => byId.set(c.id, { id: c.id, name: c.name })),
  );
  return [...byId.values()];
};

/**
 * The rule tenant.project_defaults_violation holds: a project's value may not
 * exceed the cluster's, and the effective request may not exceed the effective
 * limit. Returns the first problem as the trigger would word it, or null.
 */
function defaultsViolation(
  cluster: ContainerDefaults | undefined,
  project: ContainerDefaults | undefined,
): string | null {
  if (!project) return null;
  const fields: [keyof ContainerDefaults, string, string][] = [
    ['memoryRequestMi', 'default memory request', 'Mi'],
    ['memoryLimitMi', 'default memory limit', 'Mi'],
    ['cpuRequestM', 'default CPU request', 'm'],
    ['cpuLimitM', 'default CPU limit', 'm'],
  ];
  const over = fields.find(([field]) => {
    const own = project[field];
    const ceiling = cluster?.[field];
    return own !== undefined && ceiling !== undefined && own > ceiling;
  });
  if (over) {
    const [field, name, unit] = over;
    return `${name} ${project[field]}${unit} exceeds the cluster's ${cluster?.[field]}${unit}`;
  }
  // The effective pair, project value first: a request above its limit is
  // refused too, however the two were mixed.
  const pairs: [keyof ContainerDefaults, keyof ContainerDefaults, string, string][] = [
    ['memoryRequestMi', 'memoryLimitMi', 'memory', 'Mi'],
    ['cpuRequestM', 'cpuLimitM', 'CPU', 'm'],
  ];
  const crossed = pairs.find(([requestField, limitField]) => {
    const request = project[requestField] ?? cluster?.[requestField];
    const limit = project[limitField] ?? cluster?.[limitField];
    return request !== undefined && limit !== undefined && request > limit;
  });
  if (!crossed) return null;
  const [requestField, limitField, resource, unit] = crossed;
  const request = project[requestField] ?? cluster?.[requestField];
  const limit = project[limitField] ?? cluster?.[limitField];
  return `effective default ${resource} request ${request}${unit} exceeds the effective limit ${limit}${unit}`;
}

export default function createDemoTransport(): Transport {
  return createRouterTransport((router) => {
    router.service(AuthnService, {
      getUserInfo: async () => {
        await delay(80);
        return create(GetUserInfoResponseSchema, { user: fx.demoUser });
      },
    });

    // The demo user is an organization admin: every action is there to show.
    router.service(PermissionService, {
      getOrganizationPermissions: async () => {
        await delay(80);
        return create(GetOrganizationPermissionsResponseSchema, {
          canEdit: true,
          canCreateCluster: true,
          canInviteMember: true,
          canEditMember: true,
          canDeleteMember: true,
          canCreateApiKey: true,
          canCreatePlugin: true,
          canViewLogs: true,
          allProjectsViewable: true,
          canCreateProject: true,
          canManagePlugins: true,
          canCreateNamespaceProjectIds: fx.projects.map((project) => project.id),
          canManageMembersProjectIds: fx.projects.map((project) => project.id),
        });
      },
      getClusterPermissions: async () => {
        await delay(80);
        return create(GetClusterPermissionsResponseSchema, {
          canEdit: true,
          canDelete: true,
          canCreateNodePool: true,
          canCreateProject: true,
          canViewLogs: true,
          canUseKubeconfig: true,
          canManagePlugins: true,
        });
      },
      getProjectPermissions: async () => {
        await delay(80);
        return create(GetProjectPermissionsResponseSchema, {
          canView: true,
          canEdit: true,
          canDelete: true,
          canManageMembers: true,
          canCreateNamespace: true,
        });
      },
    });

    router.service(OrganizationService, {
      listOrganizations: async () => {
        await delay();
        return create(ListOrganizationsResponseSchema, { organizations: [fx.organization] });
      },
      getOrganization: async () => {
        await delay();
        return create(GetOrganizationResponseSchema, { organization: fx.organization });
      },
      // The clusters in use are counted off the list the demo adds to, so the
      // page agrees with the cluster list after a cluster was created here.
      // Both lines are counted off what the demo has, so the page follows a
      // cluster created or a pool added, resized or removed here: the clusters
      // off the list, the nodes as the sum of the pool maxima per region and
      // machine type, which is what the real counters do.
      getOrganizationQuotas: async () => {
        await delay();
        const nodesInUse = (region: string, machineType: string) =>
          fx.clusterSummaries
            .filter((c) => c.region === region)
            .flatMap((c) => fx.nodePoolsByCluster.get(c.id) ?? [])
            .filter((pool) => pool.machineType === machineType)
            .reduce((sum, pool) => sum + pool.maxNodes, 0);
        return create(GetOrganizationQuotasResponseSchema, {
          clusters: {
            quota: fx.organizationQuotas.clusters?.quota ?? 0,
            inUse: fx.clusterSummaries.length,
          },
          nodes: fx.organizationQuotas.nodes.map((node) => ({
            ...node,
            inUse: nodesInUse(node.region, node.machineType),
          })),
        });
      },
    });

    router.service(ClusterService, {
      listClusters: async () => {
        await delay();
        return create(ListClustersResponseSchema, { clusters: fx.clusterSummaries });
      },
      getCluster: async (req) => {
        await delay();
        const details = fx.clusterDetails.get(req.clusterId);
        return create(GetClusterResponseSchema, { cluster: details });
      },
      getClusterByName: async (req) => {
        await delay();
        const details = [...fx.clusterDetails.values()].find((c) => c.name === req.name);
        return create(GetClusterResponseSchema, { cluster: details });
      },
      listNodePools: async (req) => {
        await delay();
        return create(ListNodePoolsResponseSchema, {
          nodePools: fx.nodePoolsByCluster.get(req.clusterId) ?? [],
        });
      },
      // Applies the set the way the API does: a pool keeps its id while its
      // name and machine type stay, everything else is replaced.
      setNodePools: async (req) => {
        await delay();
        const current = fx.nodePoolsByCluster.get(req.clusterId) ?? [];
        const pools = req.nodePools.map((spec) => {
          const kept = current.find(
            (pool) => pool.name === spec.name && pool.machineType === spec.machineType,
          );
          return create(NodePoolSchema, {
            id: kept?.id ?? `np-${req.clusterId}-${spec.name}`,
            name: spec.name,
            machineType: spec.machineType,
            // Live nodes: an existing pool keeps its count within the new bounds.
            currentNodes: kept
              ? Math.min(Math.max(kept.currentNodes, spec.autoscaleMin), spec.autoscaleMax)
              : spec.autoscaleMin,
            minNodes: spec.autoscaleMin,
            maxNodes: spec.autoscaleMax,
            status: kept?.status ?? NodePoolStatus.HEALTHY,
            statusMessage: kept?.statusMessage,
            version: kept?.version ?? fx.clusterDetails.get(req.clusterId)?.kubernetesVersion ?? '',
          });
        });
        fx.nodePoolsByCluster.set(req.clusterId, pools);
        const summary = fx.clusterSummaries.find((c) => c.id === req.clusterId);
        if (summary) summary.nodePoolCount = pools.length;
        return create(SetNodePoolsResponseSchema, {});
      },
      listRegions: async () => {
        await delay();
        return create(ListRegionsResponseSchema, { regions: fx.regions });
      },
      getClusterActivity: async () => {
        await delay();
        return create(GetClusterActivityResponseSchema, { events: fx.clusterActivity });
      },
      getClusterDefaults: async (req) => {
        await delay();
        return create(GetClusterDefaultsResponseSchema, {
          defaults: fx.clusterDefaults.get(req.clusterId),
          suggested: fx.suggestedDefaults,
        });
      },
      // Refuses what the real triggers refuse: a project's own values may not
      // end up above the cluster's.
      updateClusterDefaults: async (req) => {
        await delay();
        const refused = fx.projects
          .filter((p) => p.clusterId === req.clusterId)
          .map((p) => ({
            p,
            reason: defaultsViolation(req.defaults, fx.projectDefaults.get(p.id)),
          }))
          .find(({ reason }) => reason !== null);
        if (refused) {
          throw new ConnectError(
            `project ${refused.p.name}: ${refused.reason}`,
            Code.FailedPrecondition,
          );
        }
        if (req.defaults) fx.clusterDefaults.set(req.clusterId, req.defaults);
        else fx.clusterDefaults.delete(req.clusterId);
        return create(UpdateClusterDefaultsResponseSchema, {});
      },
      createCluster: async (req, ctx) => {
        await delay(500);
        // Same as createNamespace: the caller polls until this header says the
        // work is done, so without it the form sits on a cluster that exists.
        ctx.responseHeader.set('Idempotency-Status', 'completed');
        const id = `cl-${req.name}`;
        // Append so the cluster list reflects the form result on the next visit.
        if (!fx.clusterSummaries.some((c) => c.id === id)) {
          fx.clusterSummaries.push(
            create(ListClustersResponse_ClusterSummarySchema, {
              id,
              name: req.name,
              status: ClusterStatus.PROVISIONING,
              region: req.region || 'local',
              projectCount: 0,
              nodePoolCount: 1,
            }),
          );
          fx.clusterDetails.set(
            id,
            create(ClusterDetailsSchema, {
              id,
              name: req.name,
              region: req.region || 'local',
              kubernetesVersion: req.kubernetesVersion || '1.34.0',
              status: ClusterStatus.PROVISIONING,
            }),
          );
        }
        return create(CreateClusterResponseSchema, { clusterId: id });
      },
    });

    router.service(NamespaceService, {
      listClusterNamespaces: async (req) => {
        await delay();
        return create(ListClusterNamespacesResponseSchema, {
          namespaces: fx.namespaces.filter((n) => n.clusterId === req.clusterId),
        });
      },
      listProjectNamespaces: async (req) => {
        await delay();
        return create(ListProjectNamespacesResponseSchema, {
          namespaces: fx.namespaces.filter((n) => n.projectId === req.projectId),
        });
      },
      getNamespaceByProjectAndName: async (req) => {
        await delay();
        const cluster = fx.clusterSummaries.find((c) => c.name === req.clusterName);
        const project = fx.projects.find(
          (p) => p.clusterId === cluster?.id && p.name === req.projectName,
        );
        const namespace = fx.namespaces.find(
          (n) => n.projectId === project?.id && n.name === req.namespaceName,
        );
        if (!namespace) throw new ConnectError('namespace not found', Code.NotFound);
        return create(GetNamespaceByProjectAndNameResponseSchema, { namespace });
      },
      createNamespace: async (req, ctx) => {
        await delay();
        // The caller polls until this header says the work is done (see
        // withIdempotency). Without it a create in the demo never resolves and
        // the sheet stays open on something that already happened.
        ctx.responseHeader.set('Idempotency-Status', 'completed');
        const id = `ns-${req.name}`;
        // Append so the list shows what was just created, the way the cluster
        // form does. The access handed out with it lives in the mock role
        // bindings and needs the namespace to exist to be visible at all.
        if (!fx.namespaces.some((n) => n.id === id)) {
          const project = fx.projects.find((p) => p.id === req.projectId);
          fx.namespaces.push(
            create(NamespaceSchema, {
              id,
              name: req.name,
              clusterSideName: `tnt-${project?.name ?? 'demo'}--${req.name}`,
              projectId: req.projectId,
              clusterId: project?.clusterId ?? 'cl-production',
              created: timestampFromDate(new Date()),
            }),
          );
        }
        return create(CreateNamespaceResponseSchema, { namespaceId: id });
      },
      deleteNamespace: async (req) => {
        await delay();
        // Drop it from the fixtures, the mirror of what createNamespace appends:
        // without this the demo answers "unimplemented" and the row stays put.
        const index = fx.namespaces.findIndex((n) => n.id === req.namespaceId);
        if (index !== -1) fx.namespaces.splice(index, 1);
        return create(DeleteNamespaceResponseSchema, {});
      },
    });

    router.service(ProjectService, {
      listProjects: async (req) => {
        await delay();
        const projects = req.clusterId
          ? fx.projects.filter((p) => p.clusterId === req.clusterId)
          : fx.projects;
        return create(ListProjectsResponseSchema, { projects });
      },
      getProject: async (req) => {
        await delay();
        return create(GetProjectResponseSchema, {
          project: fx.projects.find((p) => p.id === req.projectId),
        });
      },
      getProjectByName: async (req) => {
        await delay();
        return create(GetProjectResponseSchema, {
          project: fx.projects.find((p) => p.clusterId === req.clusterId && p.name === req.name),
        });
      },
      listProjectMembers: async (req) => {
        await delay();
        return create(ListProjectMembersResponseSchema, {
          members: fx.projectMembersByProject.get(req.projectId) ?? [],
        });
      },
      // The cluster's values come along: the block shows what an unset field
      // inherits and caps the inputs with them.
      getProjectDefaults: async (req) => {
        await delay();
        const project = fx.projects.find((p) => p.id === req.projectId);
        return create(GetProjectDefaultsResponseSchema, {
          defaults: fx.projectDefaults.get(req.projectId),
          clusterDefaults: project && fx.clusterDefaults.get(project.clusterId),
        });
      },
      updateProjectDefaults: async (req) => {
        await delay();
        const project = fx.projects.find((p) => p.id === req.projectId);
        const reason = defaultsViolation(
          project && fx.clusterDefaults.get(project.clusterId),
          req.defaults,
        );
        if (reason) throw new ConnectError(reason, Code.InvalidArgument);
        if (req.defaults) fx.projectDefaults.set(req.projectId, req.defaults);
        else fx.projectDefaults.delete(req.projectId);
        return create(UpdateProjectDefaultsResponseSchema, {});
      },
    });

    router.service(MemberService, {
      listMembers: async () => {
        await delay();
        return create(ListMembersResponseSchema, { members: fx.members });
      },
    });

    router.service(InviteService, {
      listInvitations: async () => {
        await delay(80);
        return create(ListInvitationsResponseSchema, { invitations: [] });
      },
    });

    // The storefront and install.v1 (FUN-22) share these read handlers: the
    // demo has one organization, so the installer sees the same listings.
    const catalogReads = {
      listPlugins: async () => {
        await delay();
        return create(CatalogListPluginsResponseSchema, {
          plugins: fx.plugins.map((p) =>
            create(CatalogPluginSummarySchema, {
              id: p.id,
              name: p.name,
              displayName: p.displayName,
              descriptionShort: p.descriptionShort,
              organizationId: DEMO_PUBLISHER_ID,
              image: p.image,
              categoryIds: p.categories.map((c) => c.id),
              tags: p.tags.map((t) => t.name),
              logo: p.logo,
              logoDark: p.logoDark,
            }),
          ),
        });
      },
      listCategories: async () => {
        await delay(80);
        return create(CatalogListCategoriesResponseSchema, {
          categories: demoCategories().map((c) => create(CategorySchema, c)),
        });
      },
      listPresets: async () => {
        await delay(80);
        return create(CatalogListPresetsResponseSchema, {
          presets: fx.presets.map((p) =>
            create(PresetSchema, {
              id: p.id,
              name: p.name,
              description: p.description,
              pluginIds: p.pluginIds,
            }),
          ),
        });
      },
      listPublishers: async () => {
        await delay(80);
        return create(CatalogListPublishersResponseSchema, {
          publishers: [
            create(PublisherSchema, {
              id: DEMO_PUBLISHER_ID,
              name: 'system',
              displayName: 'System',
            }),
          ],
        });
      },
      getPlugin: async (req: GetPluginRequest) => {
        await delay();
        const detail = fx.pluginDetail(req.pluginId);
        if (!detail) {
          return create(CatalogGetPluginResponseSchema, {});
        }
        return create(CatalogGetPluginResponseSchema, {
          plugin: create(CatalogPluginDetailsSchema, {
            id: detail.id,
            name: detail.name,
            displayName: detail.displayName,
            description: detail.description,
            descriptionShort: detail.descriptionShort,
            organizationId: DEMO_PUBLISHER_ID,
            categoryIds: detail.categories.map((c) => c.id),
            tags: detail.tags.map((t) => t.name),
            authorName: detail.author?.name ?? '',
            authorUrl: detail.author?.url ?? '',
            repositoryUrl: detail.repositoryUrl,
            logo: detail.logo,
            logoDark: detail.logoDark,
            documentationLinks: detail.documentationLinks.map((l) =>
              create(MarketplaceDocumentationLinkSchema, {
                id: l.id,
                title: l.title,
                urlName: l.urlName,
                url: l.url,
              }),
            ),
          }),
        });
      },
      // The install modal's version picker. Left unanswered it errors, and the modal
      // shows "Couldn't load versions" instead of letting the install slide run.
      listPluginVersions: async (req: ListPluginVersionsRequest) => {
        await delay(80);
        return create(CatalogListPluginVersionsResponseSchema, {
          versions: fx.pluginDefinitionVersions(req.pluginId).map((d) =>
            create(PublishedVersionSchema, {
              id: `ver-${req.pluginId}-${d.version}`,
              version: d.version,
              definitionHash: d.hash,
            }),
          ),
        });
      },
      // The install modal's config-schema fetch. Left unanswered it errors, and the
      // modal shows schemaError instead of letting the install slide run.
      getPluginDefinition: async () => {
        await delay(80);
        return create(CatalogGetPluginDefinitionResponseSchema, {
          manifest: new Uint8Array(),
          definitionHash: '',
          configSchema: [],
        });
      },
    };
    router.service(CatalogService, catalogReads);
    router.service(InstallService, {
      listPlugins: catalogReads.listPlugins,
      getPlugin: catalogReads.getPlugin,
      listPluginVersions: catalogReads.listPluginVersions,
      listPublishers: catalogReads.listPublishers,
      getPluginDefinition: catalogReads.getPluginDefinition,
    });

    // Metrics, so the charts have something to draw. One snapshot per stream:
    // the demo is about the shape of the page, not about watching it tick.
    const timeSeries = (windowSeconds: number, stepSeconds: number) => {
      const step = stepSeconds || 300;
      const span = windowSeconds || 7 * 24 * 3600;
      const count = Math.min(240, Math.max(12, Math.round(span / step)));
      const now = Date.now();
      const toSamples = (points: { timestamp: Date; value: number }[]) =>
        points.map((point) => ({
          timestamp: timestampFromDate(point.timestamp),
          value: point.value,
        }));
      return create(GetWorkloadTimeSeriesResponseSchema, {
        cpuCores: toSamples(fx.metricSeries(count, step, 2.4, 0.6, 0.1, now)),
        memoryGib: toSamples(fx.metricSeries(count, step, 12.8, 2.4, 0.4, now)),
        podCount: toSamples(fx.metricSeries(count, step, 28, 4, 0.7, now)),
        networkReceiveMbS: toSamples(fx.metricSeries(count, step, 1.8, 0.7, 0.2, now)),
        networkTransmitMbS: toSamples(fx.metricSeries(count, step, 0.9, 0.4, 0.9, now)),
      });
    };

    const snapshot = (level: 'org' | 'cluster' | 'project', windowSeconds = 0, stepSeconds = 0) =>
      create(StreamWorkloadMetricsResponseSchema, {
        totals:
          level === 'project'
            ? {
                cpu: { used: 1.4, total: 4, unit: 'cores' },
                memory: { used: 6.1, total: 16, unit: 'GiB' },
                pods: { used: 14, total: 55, unit: 'pods' },
              }
            : {
                cpu: { used: 3.3, total: 12, unit: 'cores' },
                memory: { used: 16.4, total: 48, unit: 'GiB' },
                pods: { used: 37, total: 165, unit: 'pods' },
              },
        clusters: level === 'org' ? fx.clusterUsage : [],
        nodes: level === 'cluster' ? fx.nodeUsage : [],
        namespaces: level === 'project' ? fx.namespaceMetrics.slice(0, 1) : [],
        timeSeries: timeSeries(windowSeconds, stepSeconds),
        refreshedAt: timestampFromDate(new Date()),
      });

    router.service(MetricsService, {
      getOrgWorkloadMetrics: async () => {
        await delay(80);
        return create(GetOrgWorkloadMetricsResponseSchema, {
          clusters: fx.clusterUsage,
        });
      },
      getClusterWorkloadMetrics: async () => {
        await delay();
        return create(GetClusterWorkloadMetricsResponseSchema, {
          nodes: fx.nodeUsage,
        });
      },
      getProjectWorkloadMetrics: async () => {
        await delay();
        return create(GetProjectWorkloadMetricsResponseSchema, {
          namespaces: fx.namespaceMetrics.slice(0, 1),
        });
      },
      getOrgWorkloadTimeSeries: async () => {
        await delay();
        return timeSeries(0, 0);
      },
      getClusterWorkloadTimeSeries: async () => {
        await delay();
        return timeSeries(0, 0);
      },
      getProjectWorkloadTimeSeries: async () => {
        await delay();
        return timeSeries(0, 0);
      },
      async *streamOrgWorkloadMetrics(req) {
        await delay();
        yield snapshot('org', req.windowSeconds, req.stepSeconds);
      },
      async *streamClusterWorkloadMetrics(req) {
        await delay();
        yield snapshot('cluster', req.windowSeconds, req.stepSeconds);
      },
      async *streamProjectWorkloadMetrics(req) {
        await delay();
        yield snapshot('project', req.windowSeconds, req.stepSeconds);
      },
    });

    router.service(LogsService, {
      queryLogs: async (req: QueryLogsRequest) => {
        await delay();
        const now = Date.now();
        const start = req.start ? Number(req.start.seconds) * 1000 : 0;
        const end = req.end ? Number(req.end.seconds) * 1000 : now;
        const entries = fx.logLines
          .filter((line) => logMatches(line, req))
          .map((line) => ({ line, at: now - line.ago * 1000 }))
          .filter(({ at }) => at >= start && at <= end)
          .sort((a, b) => b.at - a.at)
          .slice(0, req.limit > 0 ? req.limit : fx.logLines.length)
          .map(({ line, at }) => logEntry(line, req.clusterId, new Date(at)));
        return create(QueryLogsResponseSchema, { entries, backend: LogBackend.LOKI });
      },
      getLogLabels: async (req: GetLogLabelsRequest) => {
        await delay(60);
        const inScope = fx.logLines.filter(
          (line) => !req.namespace || line.namespace === req.namespace,
        );
        const unique = (values: string[]) => [...new Set(values)].sort();
        return create(GetLogLabelsResponseSchema, {
          namespaces: unique(fx.logLines.map((line) => line.namespace)),
          pods: unique(inScope.map((line) => line.pod)),
          containers: unique(inScope.map((line) => line.container)),
          backend: LogBackend.LOKI,
        });
      },
      // The demo's histogram is counted over the whole window, like the real
      // backend's: the fixture lines are the population, not a page of it.
      getLogHistogram: async (req: GetLogHistogramRequest) => {
        await delay(60);
        const now = Date.now();
        const start = req.start ? Number(req.start.seconds) * 1000 : now - 3600_000;
        const end = req.end ? Number(req.end.seconds) * 1000 : now;
        const count = req.buckets > 0 ? req.buckets : 30;
        const width = Math.max(1, (end - start) / count);
        const buckets = Array.from({ length: count }, (_, i) => ({
          start: timestampFromDate(new Date(start + i * width)),
          errorCount: 0n,
          warnCount: 0n,
          infoCount: 0n,
          debugCount: 0n,
        }));
        fx.logLines
          .filter((line) => logMatches(line, req))
          .map((line) => ({ line, at: now - line.ago * 1000 }))
          .filter(({ at }) => at >= start && at <= end)
          .forEach(({ line, at }) => {
            const bucket = buckets[Math.min(Math.floor((at - start) / width), count - 1)];
            if (line.level === 'ERROR') bucket.errorCount += 1n;
            else if (line.level === 'WARN') bucket.warnCount += 1n;
            else if (line.level === 'DEBUG') bucket.debugCount += 1n;
            else bucket.infoCount += 1n;
          });
        return create(GetLogHistogramResponseSchema, {
          buckets,
          backend: LogBackend.LOKI,
          exact: true,
        });
      },
      // Live tail: a line every second or so, off the same set, so the stream
      // button has something to stream. It stops when the page unsubscribes.
      async *tailLogs(req: TailLogsRequest) {
        const matching = fx.logLines.filter((line) => logMatches(line, req));
        for (let i = 0; i < 500 && matching.length > 0; i += 1) {
          // The wait is the pacing: each line is meant to land a second after
          // the last one, so the awaits have to run in series.
          // eslint-disable-next-line no-await-in-loop
          await delay(900);
          yield logEntry(matching[i % matching.length], req.clusterId, new Date());
        }
      },
    });

    router.service(APIKeyService, {
      listAPIKeys: async () => {
        await delay(80);
        return create(ListAPIKeysResponseSchema, { apiKeys: [] });
      },
    });

    router.service(OverviewService, {
      getPlatformOverview: async () => {
        await delay();
        const organizations = fx.platformOrganizations;
        const sum = (pick: (o: (typeof organizations)[number]) => number) =>
          organizations.reduce((total, o) => total + pick(o), 0);
        return create(GetPlatformOverviewResponseSchema, {
          organizations,
          totals: {
            organizations: organizations.length,
            clusters: sum((o) => o.clusters),
            projects: sum((o) => o.projects),
            namespaces: sum((o) => o.namespaces),
          },
          generatedAt: timestampFromDate(new Date()),
        });
      },
    });
  });
}
