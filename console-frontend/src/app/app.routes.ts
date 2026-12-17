import { inject } from '@angular/core';
import {
  Router,
  type ActivatedRouteSnapshot,
  type CanActivateFn,
  type Routes,
} from '@angular/router';
import authGuard from './auth.guard';
import { atRoot, HOME, inOrganization, organizationOf } from './address';
import OrganizationContextService from './organization-context.service';
import { OverlayService } from './overlay.service';
import {
  clusterAllows,
  organizationAllows,
  paramOf,
  projectAllows,
  whenPermitted,
} from './permission.guard';

/** The organization the address names, read from wherever it sits above. */
const organizationNameOf = (route: ActivatedRouteSnapshot): string | null =>
  route.pathFromRoot.map((step) => step.params['organizationName']).find(Boolean) ?? null;

/**
 * Keeps an address for a sheet the shell owns. The sheet is not a page, so the
 * route has nothing to render: it opens the sheet and sends you to the page the
 * thing lands on, with the sheet already over it. Opened from the toolbar
 * instead, the same sheet appears over whatever page you were reading, and no
 * address is involved at all.
 */
const opensSheet =
  (
    open: (overlays: OverlayService, route: ActivatedRouteSnapshot) => void,
    to: (route: ActivatedRouteSnapshot) => string,
  ): CanActivateFn =>
  (route) => {
    const overlays = inject(OverlayService);
    const router = inject(Router);
    const target = router.parseUrl(inOrganization(organizationNameOf(route), to(route)));
    // The query string belongs to the visit rather than to the address, so it
    // survives the redirect. The walkthrough keeps its deck state there
    // (`present`, `tour`, `slide`, `lang`), and dropping it on the way to a
    // sheet left the address bar with no way back into the slide it was on.
    target.queryParams = { ...route.queryParams };
    open(overlays, route);
    // The shell closes its sheets on arrival somewhere else, so it has to know
    // that this one arrival belongs to the sheet. Waiting for the navigation
    // instead would leave the sheet shut whenever the redirect lands on the
    // page you are already on: Angular skips that navigation, so the event
    // never comes and the sheet would open on whatever page you went to next.
    // Serialized, because that is the shape the arrival is compared against.
    overlays.openedFor.set(router.serializeUrl(target));
    return target;
  };

/** The three that belong to no page at all: they open over the home pane. */
const opensOverlay = (sheet: 'profile' | 'apiKeys' | 'newProject'): CanActivateFn =>
  opensSheet(
    (overlays) => overlays[sheet].set(true),
    () => '/',
  );

/**
 * The address names the organization, so the console follows the address rather
 * than the other way round. Its name is what stands there; the shell looks up
 * which organization that is and sets the id the API knows it by.
 */
const organizationFromAddress: CanActivateFn = (route) => {
  const name = route.paramMap.get('organizationName');
  if (name) inject(OrganizationContextService).setOrganizationName(name);
  return true;
};

/**
 * An address without an organization: the bare root the browser opens on, or a
 * link written before the organization was part of one. Both go into the
 * organization this browser was last in.
 *
 * The bare root is also sent on to the page the console opens on, so that
 * visiting it lands where logging in does rather than on an empty pane. Its
 * query string comes along: the walkthrough is started with `?present=1` on the
 * root, and dropping it would open the plain console instead.
 *
 * With no organization to go on the shell is still choosing, or asking which
 * one, and it navigates as soon as it knows — by then the address already says
 * `/clusters`, so it lands there too. An address that does name an organization
 * and still ends up here matched nothing below it, and is left alone rather than
 * prefixed a second time.
 */
const intoCurrentOrganization: CanActivateFn = (route, state) => {
  if (organizationOf(state.url)) return true;

  const url = atRoot(state.url) ? `${HOME}${state.url.slice(1)}` : state.url;
  const target = inOrganization(OrganizationContextService.getStoredOrganizationName(), url);
  // Nothing to add: redirecting to the address we are already on would only
  // arrive back here.
  return target === state.url ? true : inject(Router).parseUrl(target);
};

const routes: Routes = [
  {
    path: 'login',
    loadComponent: () => import('./login/login.component').then((m) => m.default),
  },
  {
    // The public platform overview (FUN-23). Anyone may read it, signed in or
    // not, so there is no guard; it sits above the organization's addresses and
    // the catch-all, both of which send an anonymous visitor to the login page.
    path: 'platform',
    loadComponent: () =>
      import('./platform-overview/platform-overview.component').then((m) => m.default),
  },
  {
    // Everything below is read inside one organization, and says so. The pages
    // that are about the organization itself sit here as well, next to the
    // clusters and the projects rather than under a second word for the same
    // thing: this address already names it.
    path: 'organizations/:organizationName',
    canActivate: [authGuard, organizationFromAddress],
    children: [
      {
        // The organization itself. A wide screen moves on to its overview (see
        // App); a narrow one shows the menu here. A componentless route so the
        // URL still matches while the outlet stays empty.
        path: '',
        children: [],
      },
      {
        path: 'general',
        loadComponent: () =>
          import('./organization-settings/organization-settings.component').then((m) => m.default),
      },
      {
        path: 'members',
        loadComponent: () =>
          import('./organization-members/organization-members.component').then((m) => m.default),
        // A route of its own so the reference can be linked to, shared and
        // closed with the back button; a child so the list stays mounted behind
        // the sheet.
        children: [
          {
            path: 'invite',
            canActivate: [
              whenPermitted(
                organizationAllows('canInviteMember'),
                () => '/members',
                opensSheet(
                  (o) => o.inviteMember.set(true),
                  () => '/members',
                ),
              ),
            ],
            children: [],
          },
          {
            path: 'permissions',
            loadComponent: () =>
              import('./permissions-sheet/permissions-sheet.component').then((m) => m.default),
          },
          {
            // After `invite` and `permissions`, or a member ID would have to
            // be told apart from them. The ID is the membership's, Member.id.
            path: ':memberId',
            loadComponent: () =>
              import('./organization-member-sheet/organization-member-sheet.component').then(
                (m) => m.default,
              ),
            // The sheet reads the ID once, as it opens.
            data: { remountOnParamChange: true },
          },
        ],
      },
      {
        // The organization Limits page is gone: defaults are per cluster now,
        // and the cluster list is where you pick one.
        path: 'limits',
        redirectTo: 'clusters',
        pathMatch: 'full',
      },
      {
        path: 'quotas',
        loadComponent: () => import('./quotas/quotas.component').then((m) => m.default),
      },
      {
        path: 'clusters',
        loadComponent: () => import('./dashboard/dashboard.component').then((m) => m.default),
        // The form is a sheet the shell owns, so the address only opens it.
        children: [
          {
            path: 'new',
            canActivate: [
              whenPermitted(
                organizationAllows('canCreateCluster'),
                () => '/clusters',
                opensSheet(
                  (o) => o.newCluster.set(true),
                  () => '/clusters',
                ),
              ),
            ],
            children: [],
          },
          { path: 'new/**', redirectTo: 'new' },
        ],
      },
      {
        path: 'projects/new',
        canActivate: [
          whenPermitted(
            organizationAllows('canCreateProject'),
            () => '/clusters',
            opensOverlay('newProject'),
          ),
        ],
        children: [],
      },
      {
        path: 'profile',
        canActivate: [opensOverlay('profile')],
        children: [],
      },
      {
        path: 'api-keys',
        canActivate: [opensOverlay('apiKeys')],
        children: [],
      },
      {
        // The project itself: its menu. A wide screen moves on to its overview
        // (see App). A componentless route so the URL still matches while the
        // outlet stays empty.
        path: 'projects/:id',
        children: [],
      },
      {
        path: 'projects/:id/general',
        loadComponent: () =>
          import('./project-detail/project-detail.component').then((m) => m.default),
        // The page reads the project, and the user's permissions on it, once,
        // as it opens.
        data: { remountOnParamChange: true },
      },
      {
        // The cluster itself, the way `projects/:id` is the project: its menu,
        // and on a wide screen its overview beside it (see App).
        path: 'clusters/:id',
        pathMatch: 'full',
        children: [],
      },
      {
        path: 'clusters/:id/projects',
        loadComponent: () =>
          import('./cluster-projects/cluster-projects.component').then((m) => m.default),
        // The page names itself once, as it opens; reused for another cluster,
        // it would not, and TitleService would drop "Projects".
        data: { remountOnParamChange: true },
      },
      {
        // A plugin is installed per cluster, so the plugins are a page of the
        // cluster: what runs on it, and what can be added to it.
        path: 'clusters/:id/plugins',
        loadComponent: () => import('./plugins/plugins.component').then((m) => m.default),
        // Both pages read the cluster once, as they open (see
        // RemountOnParamChangeStrategy).
        data: { pluginsView: 'cluster', remountOnParamChange: true },
      },
      {
        path: 'clusters/:id/metrics',
        loadComponent: () => import('./metrics/metrics.component').then((m) => m.default),
        data: { remountOnParamChange: true },
      },
      // The detail page was the cluster's own address before the cluster had a
      // menu of its own; links to its editors still land on them.
      ...['nodes', 'namespaces'].map((editor) => ({
        path: `clusters/:id/${editor}`,
        redirectTo: `clusters/:id/general/${editor}`,
        pathMatch: 'full' as const,
      })),
      {
        path: 'clusters/:id/general',
        loadComponent: () =>
          import('./cluster-details/cluster-details.component').then((m) => m.default),
        // The page and its editors read the cluster, and the user's permissions
        // on it, once, as they open.
        data: { remountOnParamChange: true },
        // The editors open as a sheet over the detail page, so they are children
        // of it: the page behind the sheet stays mounted and keeps its scroll.
        children: [
          {
            path: 'nodes',
            // An editor and nothing else: without the right to change the
            // pools it could only fail on Save.
            canActivate: [
              whenPermitted(
                clusterAllows('canCreateNodePool'),
                (route) => `/clusters/${paramOf(route, 'id')}/general`,
              ),
            ],
            loadComponent: () =>
              import('./cluster-nodes/cluster-nodes.component').then((m) => m.default),
          },
          {
            path: 'namespaces',
            loadComponent: () =>
              import('./cluster-namespaces/cluster-namespaces.component').then((m) => m.default),
          },
        ],
      },
      // Plugin resource routes (cluster-level): a page of their own, not a sheet
      // over the cluster page. The data tells the components `:id` is a cluster.
      {
        path: 'clusters/:id/plugin-resources/:pluginName',
        data: { pluginScope: 'cluster' },
        // Cluster-wide resources take cluster-wide access inside the cluster.
        // Without it the cluster's Plugins page says so, rather than these
        // pages failing on every request.
        canActivate: [
          whenPermitted(
            clusterAllows('canManagePlugins'),
            (route) => `/clusters/${paramOf(route, 'id')}/plugins`,
          ),
        ],
        children: [
          {
            path: ':resourceKind',
            loadComponent: () =>
              import('./plugin-resources/resource-list/resource-list.component').then(
                (m) => m.default,
              ),
          },
          {
            // Must precede :resourceKind/:resourceId so `create` is not parsed as an id.
            path: ':resourceKind/create',
            loadComponent: () =>
              import('./plugin-resources/resource-create/resource-create.component').then(
                (m) => m.default,
              ),
          },
          {
            path: ':resourceKind/:resourceId',
            loadComponent: () =>
              import('./plugin-resources/resource-detail/resource-detail.component').then(
                (m) => m.default,
              ),
          },
        ],
      },
      {
        path: 'projects/:id/namespaces',
        loadComponent: () => import('./namespaces/namespaces.component').then((m) => m.default),
        children: [
          {
            // Before `:name`, or a namespace called "new" would swallow it.
            path: 'new',
            canActivate: [
              whenPermitted(
                projectAllows('canCreateNamespace'),
                (route) => `/projects/${paramOf(route, 'id')}/namespaces`,
                opensSheet(
                  (o, route) => o.newNamespace.set(route.parent?.params['id'] ?? null),
                  (route) => `/projects/${route.parent?.params['id']}/namespaces`,
                ),
              ),
            ],
            children: [],
          },
          {
            // Everything about one namespace, the other way round from the member
            // sheet: who has access here. A route, so the row is a real link.
            path: ':name',
            loadComponent: () =>
              import('./namespace-sheet/namespace-sheet.component').then((m) => m.default),
          },
        ],
      },
      {
        path: 'projects/:id/members',
        loadComponent: () =>
          import('./project-members/project-members.component').then((m) => m.default),
        // The same reference as under organization members: a route of its own,
        // so the control that opens it can be a real link.
        children: [
          {
            // Before `:memberId`, or a member called "add" would swallow it.
            path: 'add',
            canActivate: [
              whenPermitted(
                projectAllows('canManageMembers'),
                (route) => `/projects/${paramOf(route, 'id')}/members`,
                opensSheet(
                  (o, route) => o.addProjectMember.set(route.parent?.params['id'] ?? null),
                  (route) => `/projects/${route.parent?.params['id']}/members`,
                ),
              ),
            ],
            children: [],
          },
          {
            path: 'permissions',
            loadComponent: () =>
              import('./permissions-sheet/permissions-sheet.component').then((m) => m.default),
          },
          {
            // Everything one member has here. A route, so the row that opens it
            // can be a real link.
            path: ':memberId',
            loadComponent: () =>
              import('./project-member-sheet/project-member-sheet.component').then(
                (m) => m.default,
              ),
            // The sheet reads the project and member IDs once, as it opens.
            data: { remountOnParamChange: true },
          },
        ],
      },
      {
        // The project Limits page is gone: its defaults are a block on General.
        path: 'projects/:id/limits',
        redirectTo: 'projects/:id/general',
        pathMatch: 'full',
      },
      {
        path: 'projects/:id/settings',
        redirectTo: 'projects/:id',
        pathMatch: 'full',
      },
      {
        // Plugins and metrics were organization pages before they moved to the
        // cluster they are about; old links land on the clusters to pick from.
        path: 'plugins',
        redirectTo: 'clusters',
        pathMatch: 'full',
      },
      {
        // Installing a plugin, on whichever clusters, as a page of its own: the
        // marketplace's "Install plugin" button lands here.
        path: 'plugins/:pluginId/install',
        canActivate: [whenPermitted(organizationAllows('canManagePlugins'), () => '/clusters')],
        loadComponent: () => import('./plugins/plugins.component').then((m) => m.default),
        data: { pluginsView: 'install', remountOnParamChange: true },
      },
      {
        // The plugin page is gone; a link to a plugin (with or without the old
        // ?install=1) is about doing something with it, which is installing.
        path: 'plugins/:pluginId',
        redirectTo: 'plugins/:pluginId/install',
        pathMatch: 'full',
      },
      {
        path: 'metrics',
        redirectTo: 'clusters',
        pathMatch: 'full',
      },
      {
        path: 'logs',
        canActivate: [whenPermitted(organizationAllows('canViewLogs'), () => '/clusters')],
        loadComponent: () =>
          import('./logs/log-explorer/log-explorer.component').then((m) => m.default),
        data: {
          breadcrumbs: [{ label: 'Log explorer' }],
        },
      },
      // 'logs/analytics' is intentionally unrouted. Every figure on that page is
      // a client-side reduce over the newest logs.MaxLimit lines, so "Total
      // logs" pins at 5,000 and "Volume over time" renders a traffic cliff that
      // does not exist. It needs a server-side aggregation query (Vali
      // count_over_time / sum by level) before it can be exposed; the component
      // is kept so that work has a starting point.
      // Plugin resource routes (project-level)
      {
        path: 'projects/:id/plugin-resources/:pluginName',
        children: [
          {
            path: ':resourceKind',
            loadComponent: () =>
              import('./plugin-resources/resource-list/resource-list.component').then(
                (m) => m.default,
              ),
          },
          {
            // Must precede :resourceKind/:resourceId so `create` is not parsed as an id.
            path: ':resourceKind/create',
            canActivate: [
              whenPermitted(
                projectAllows('canEdit'),
                (route) =>
                  `/projects/${paramOf(route, 'id')}/plugin-resources/${paramOf(route, 'pluginName')}/${paramOf(route, 'resourceKind')}`,
              ),
            ],
            loadComponent: () =>
              import('./plugin-resources/resource-create/resource-create.component').then(
                (m) => m.default,
              ),
          },
          {
            path: ':resourceKind/:resourceId',
            loadComponent: () =>
              import('./plugin-resources/resource-detail/resource-detail.component').then(
                (m) => m.default,
              ),
          },
        ],
      },
    ],
  },
  {
    // Anything the organization's own addresses did not match, the bare root
    // included. Reading any of it takes an account, so the guard stands here as
    // well: without one you are sent to the login page rather than left on a
    // page that renders nothing.
    path: '**',
    canActivate: [authGuard, intoCurrentOrganization],
    children: [],
  },
];

export default routes;
