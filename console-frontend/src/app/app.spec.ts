import { TestBed } from '@angular/core/testing';
import { onTestFinished, vi } from 'vitest';
import { signal } from '@angular/core';
import { Router } from '@angular/router';
import { NEVER } from 'rxjs';
import { Code, ConnectError, Transport, createRouterTransport } from '@connectrpc/connect';
import { create } from '@bufbuild/protobuf';
import App, { isBarePageUrl } from './app';
import routes from './app.routes';
import AuthnApiService from './authn-api.service';
import {
  OrganizationService,
  ListOrganizationsResponseSchema,
  type Organization,
} from '../generated/v1/organization_pb';
import {
  InviteService,
  ListInvitationsResponseSchema,
  AcceptInvitationResponseSchema,
  InvitationSchema,
  type Invitation,
} from '../generated/v1/invite_pb';
import { ConfigService, type AppConfiguration } from './config.service';
import { OrganizationDataService } from './organization-data.service';
import OrganizationContextService from './organization-context.service';
import PluginRegistryService from './plugin-resources/plugin-registry.service';
import { UNAVAILABLE_MESSAGE, readableErrors } from '../connect/readable-errors';
import KubeClusterContextService from './plugin-resources/kube-cluster-context.service';
import {
  AUTHN_TRANSPORT,
  ORGANIZATION_TRANSPORT,
  MARKETPLACE_TRANSPORT,
  INSTALL_TRANSPORT,
} from '../connect/connect.module';
import provideAllPermissions, { ALL_ORGANIZATION } from './permission.testing';

// The shell injects service clients (MetricsHealthService among them), and every
// client token builds itself from one of these transports. Nothing here makes a
// call, so a transport that would throw if used is enough — the point is that the
// injector can build the component at all.
const unusedTransport = {
  unary: () => Promise.reject(new Error('no transport in tests')),
  stream: () => Promise.reject(new Error('no transport in tests')),
} as unknown as Transport;

// getConfig() throws until loadConfig() has run, which is an APP_INITIALIZER the
// TestBed does not execute. Empty URLs are what an environment with no demo and
// no marketplace deployed looks like.
const config: AppConfiguration = {
  authnApiUrl: '',
  organizationApiUrl: '',
  marketplaceApiUrl: '',
  kubeApiProxyUrl: '',
  pluginProxyUrl: '',
};

async function configure(extraProviders: unknown[] = []) {
  await TestBed.configureTestingModule({
    imports: [App],
    providers: [
      provideAllPermissions(),
      { provide: AUTHN_TRANSPORT, useValue: unusedTransport },
      { provide: ORGANIZATION_TRANSPORT, useValue: unusedTransport },
      { provide: MARKETPLACE_TRANSPORT, useValue: unusedTransport },
      { provide: INSTALL_TRANSPORT, useValue: unusedTransport },
      { provide: ConfigService, useValue: { getConfig: () => config } as ConfigService },
      ...(extraProviders as never[]),
    ],
  }).compileComponents();
}

const ORGANIZATION = { id: 'org-1', name: 'acme-corp', alias: 'acme' };

/**
 * The shell with only what settling on an organization touches: an authn
 * service whose token refresh records the call and does nothing else, and a
 * router that records where it was sent rather than going there. `arriving` is
 * the address of an arrival still under way, as `getCurrentNavigation()`
 * reports one; `url` is the page being left, which is all `router.url` knows
 * until that arrival lands.
 *
 * `calls` is the refresh and the organization load in the order they happened:
 * the token has to carry the membership before anything organization-scoped is
 * asked for, and which came first is the only way to see that.
 */
async function setUpShell(url: string, arriving: string | null, extraProviders: unknown[] = []) {
  const navigatedTo: string[] = [];
  const calls: string[] = [];
  const refreshToken = vi.fn(async () => {
    calls.push('refreshToken');
  });
  const userOrganizations = signal<Organization[]>([ORGANIZATION as Organization]);
  const loadError = signal<string | null>(null);
  await configure([
    ...(extraProviders as never[]),
    { provide: AuthnApiService, useValue: { refreshToken } },
    {
      provide: Router,
      useValue: {
        url,
        events: NEVER,
        getCurrentNavigation: () => (arriving ? { finalUrl: arriving } : null),
        serializeUrl: (tree: unknown) => tree as string,
        navigateByUrl: (to: string) => {
          navigatedTo.push(to);
        },
      },
    },
    {
      provide: OrganizationDataService,
      useValue: {
        userOrganizations,
        setUserOrganizations: (orgs: Organization[]) => userOrganizations.set(orgs),
        organizations: signal([ORGANIZATION]),
        clusterSummaries: signal([]),
        loadError,
        getOrganizationById: () => ORGANIZATION,
        getProjectById: () => undefined,
        getClusterById: () => undefined,
        loadOrganizationData: async () => {
          calls.push('loadOrganizationData');
        },
      },
    },
    {
      provide: OrganizationContextService,
      useValue: {
        currentOrganizationId: signal<string | null>(null),
        currentOrganizationName: signal<string | null>(null),
        setOrganizationId: () => {},
        setOrganizationName: () => {},
      },
    },
  ]);

  return {
    app: TestBed.createComponent(App).componentInstance,
    navigatedTo,
    refreshToken,
    calls,
    loadError,
  };
}

/**
 * The organization-api as a user with these memberships and invitations sees
 * it. What `handleOrganizationsRecheck` and answering an invitation touch, and
 * nothing else.
 */
function memberOf(organizations: Organization[], invitations: Invitation[] = []): unknown[] {
  const transport = createRouterTransport(({ service }) => {
    service(OrganizationService, {
      listOrganizations: () => create(ListOrganizationsResponseSchema, { organizations }),
    });
    service(InviteService, {
      listInvitations: () => create(ListInvitationsResponseSchema, { invitations }),
      acceptInvitation: () => create(AcceptInvitationResponseSchema, {}),
    });
  });
  return [{ provide: ORGANIZATION_TRANSPORT, useValue: transport }];
}

/**
 * The organization-api with its authorization service down while `outage.down`
 * holds, as the gateway answers once the pods go unready, and as a member of
 * ORGANIZATION once it is back. Its errors go through the same interceptor as
 * the console's own transport.
 */
function duringOutage() {
  const outage = { down: true };
  const transport = createRouterTransport(
    ({ service }) => {
      service(OrganizationService, {
        listOrganizations: () => {
          if (outage.down) throw new ConnectError('HTTP 503', Code.Unavailable);
          return create(ListOrganizationsResponseSchema, {
            organizations: [ORGANIZATION as Organization],
          });
        },
      });
      service(InviteService, {
        listInvitations: () => create(ListInvitationsResponseSchema, { invitations: [] }),
      });
    },
    { transport: { interceptors: [readableErrors] } },
  );
  return { outage, providers: [{ provide: ORGANIZATION_TRANSPORT, useValue: transport }] };
}

describe('App', () => {
  it('should create the app', async () => {
    await configure();
    const fixture = TestBed.createComponent(App);
    const app = fixture.componentInstance;
    expect(app).toBeTruthy();
  });

  it('writes the organization into the address it settled from', async () => {
    const { app, navigatedTo } = await setUpShell('/clusters', null);

    await app.handleOrgPickerSelection(ORGANIZATION.id);

    expect(navigatedTo).toEqual(['/organizations/acme-corp/clusters']);
  });

  it('leaves an arrival that is still under way to land where it was going', async () => {
    // Loading the organization takes a few calls, and the arrival that asked
    // for it can still be waiting on a guard or on its own chunk. Writing the
    // address from `router.url` would cancel it and drop the page it named.
    const { app, navigatedTo } = await setUpShell('/', '/organizations/acme-corp/clusters');

    await app.handleOrgPickerSelection(ORGANIZATION.id);

    expect(navigatedTo).toEqual([]);
  });

  it('sends an arrival that names no organization into the one it settled on', async () => {
    const { app, navigatedTo } = await setUpShell('/', '/clusters');

    await app.handleOrgPickerSelection(ORGANIZATION.id);

    expect(navigatedTo).toEqual(['/organizations/acme-corp/clusters']);
  });

  it('leaves the login page where it is, hand-off and all', async () => {
    // A session turning up while the login page is open would otherwise move
    // it to /organizations/acme-corp/login, which is no page, and the
    // marketplace's hand-off would never be sent back.
    const { app, navigatedTo } = await setUpShell(
      '/login?app=marketplace-registry&path=%2Fmanage',
      null,
    );

    await app.handleOrgPickerSelection(ORGANIZATION.id);

    expect(navigatedTo).toEqual([]);
  });

  // Signing in creates no organization. Someone in none gets the picker's
  // message rather than a blank pane, and stays there.
  it('shows the picker to someone in no organization', async () => {
    const { app, navigatedTo } = await setUpShell('/clusters', null, memberOf([]));

    await app.handleOrganizationsRecheck();

    expect(app.showOrgPicker()).toBe(true);
    expect(app.selectedOrgId()).toBeNull();
    expect(navigatedTo).toEqual([]);
  });

  // With the organizations out of reach the console would otherwise stay
  // empty: the shell says why, and checking again once it is back clears it.
  it('says why the organizations could not be loaded, until they can', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => quiet.mockRestore());
    const { outage, providers } = duringOutage();
    const { app, loadError } = await setUpShell('/clusters', null, providers);

    await app.handleOrganizationsRecheck();
    expect(loadError()).toBe(UNAVAILABLE_MESSAGE);
    expect(app.selectedOrgId()).toBeNull();

    outage.down = false;
    await app.handleOrganizationsRecheck();
    expect(loadError()).toBeNull();
    expect(app.selectedOrgId()).toBe(ORGANIZATION.id);
  });

  it('settles on the organization an operator has since added someone to', async () => {
    // The operator ran `funops organization member add` after the shell first
    // loaded; checking again finds the membership and goes in.
    const { app, navigatedTo } = await setUpShell(
      '/clusters',
      null,
      memberOf([ORGANIZATION as Organization]),
    );
    app.showOrgPicker.set(true);

    await app.handleOrganizationsRecheck();

    expect(app.showOrgPicker()).toBe(false);
    expect(app.selectedOrgId()).toBe(ORGANIZATION.id);
    expect(navigatedTo).toEqual(['/organizations/acme-corp/clusters']);
  });

  // The organizations are the database's answer and the token is sign-in's: a
  // membership added in between leaves the two out of step, and loading the
  // organization with the token that still names none is refused outright. So
  // the refresh has to come first, and once is enough.
  it('refreshes the token once, before loading the organization it settles on', async () => {
    const { app, refreshToken, calls } = await setUpShell(
      '/clusters',
      null,
      memberOf([ORGANIZATION as Organization]),
    );
    app.showOrgPicker.set(true);

    await app.handleOrganizationsRecheck();

    expect(calls).toEqual(['refreshToken', 'loadOrganizationData']);
    expect(refreshToken).toHaveBeenCalledTimes(1);
  });

  it('refreshes the token once when an accepted invitation settles the organization', async () => {
    const invitation = create(InvitationSchema, {
      id: 'inv-1',
      organizationId: ORGANIZATION.id,
      organizationAlias: ORGANIZATION.alias,
    });
    const { app, refreshToken, calls } = await setUpShell(
      '/clusters',
      null,
      memberOf([ORGANIZATION as Organization], [invitation]),
    );

    await app.handleAcceptInvitation(invitation);

    expect(calls).toEqual(['refreshToken', 'loadOrganizationData']);
    expect(refreshToken).toHaveBeenCalledTimes(1);
    expect(app.selectedOrgId()).toBe(ORGANIZATION.id);
  });

  // On a refresh a resource page starts the registry load on its own, while the
  // shell is still waiting on the project's cluster. The shell must not cut that
  // load off: the page would end up with no plugin and say it is not available.
  describe('plugin registry', () => {
    async function setUpProject() {
      const projects = signal<Record<string, { cluster: { id: string } }>>({});
      const registry = { loadPlugins: vi.fn(async () => {}), reset: vi.fn() };
      // Only the shell's effects are under test, not its markup.
      TestBed.overrideTemplate(App, '');
      await configure([
        { provide: PluginRegistryService, useValue: registry },
        {
          provide: OrganizationDataService,
          useValue: {
            userOrganizations: signal([{ id: 'org-1', name: 'acme-corp' }]),
            organizations: signal([]),
            clusterSummaries: signal([]),
            clustersLoaded: signal(false),
            getOrganizationById: () => undefined,
            getProjectById: (id: string) => projects()[id],
            getClusterById: () => undefined,
          },
        },
      ]);
      const app = TestBed.createComponent(App).componentInstance;
      app.selectedOrgId.set('org-1');
      app.currentUrl.set(
        '/organizations/acme-corp/projects/p-1/plugin-resources/acme--openftv/openftvmanagers',
      );
      TestBed.tick();
      return { app, projects, registry };
    }

    it('leaves the registry alone before the project has a cluster', async () => {
      const { projects, registry } = await setUpProject();

      projects.set({ 'p-1': { cluster: { id: 'cl-1' } } });
      TestBed.tick();

      expect(registry.reset).not.toHaveBeenCalled();
      expect(registry.loadPlugins).toHaveBeenCalledWith('cl-1', { fresh: true });
    });

    it('keeps the registry while the open project is reloading', async () => {
      const { projects, registry } = await setUpProject();
      projects.set({ 'p-1': { cluster: { id: 'cl-1' } } });
      TestBed.tick();

      projects.set({});
      TestBed.tick();
      projects.set({ 'p-1': { cluster: { id: 'cl-1' } } });
      TestBed.tick();

      expect(registry.reset).not.toHaveBeenCalled();
      expect(registry.loadPlugins).toHaveBeenLastCalledWith('cl-1', { fresh: false });
    });

    it('resets the registry for a project with no cluster to follow', async () => {
      const { app, projects, registry } = await setUpProject();
      projects.set({ 'p-1': { cluster: { id: 'cl-1' } } });
      TestBed.tick();

      app.currentUrl.set('/organizations/acme-corp/projects/new');
      TestBed.tick();

      expect(registry.reset).toHaveBeenCalledTimes(1);
    });

    it('resets the registry when the organization changes under the open project', async () => {
      const { app, projects, registry } = await setUpProject();
      projects.set({ 'p-1': { cluster: { id: 'cl-1' } } });
      TestBed.tick();

      projects.set({});
      app.selectedOrgId.set('org-2');
      TestBed.tick();

      expect(registry.reset).toHaveBeenCalledTimes(1);
    });

    it('resets the registry once the project is left', async () => {
      const { app, projects, registry } = await setUpProject();
      projects.set({ 'p-1': { cluster: { id: 'cl-1' } } });
      TestBed.tick();

      app.currentUrl.set('/organizations/acme-corp/clusters');
      TestBed.tick();

      expect(registry.reset).toHaveBeenCalledTimes(1);
    });
  });

  it('follows the cluster in the URL when no project is active', async () => {
    const loadPlugins = vi.fn(async () => {});
    const reset = vi.fn();
    await configure([
      {
        provide: Router,
        useValue: {
          url: '/',
          events: NEVER,
          getCurrentNavigation: () => null,
          serializeUrl: (tree: unknown) => tree as string,
          navigateByUrl: () => {},
        },
      },
      {
        provide: OrganizationDataService,
        useValue: {
          userOrganizations: signal([
            { id: 'org-1', name: 'acme-corp' },
            { id: 'org-2', name: 'globex' },
          ]),
          organizations: signal([]),
          clusterSummaries: signal([]),
          clustersLoaded: signal(false),
          getOrganizationById: () => undefined,
          getProjectById: (id: string) => (id === 'p1' ? { cluster: { id: 'c1' } } : undefined),
          getClusterById: () => undefined,
        },
      },
      {
        provide: PluginRegistryService,
        useValue: { loadPlugins, reset, allPlugins: signal([]) },
      },
      { provide: KubeClusterContextService, useValue: { onClusterChange: () => {} } },
    ]);
    // Only the effects are under test; the sidebar would need the whole shell.
    TestBed.overrideComponent(App, { set: { template: '' } });
    const app = TestBed.createComponent(App).componentInstance;

    // A cluster page opened by its address knows its cluster before the
    // organization is selected. The definitions are read as the organization,
    // so the load waits for it rather than read them without one.
    app.currentUrl.set('/organizations/acme-corp/clusters/c2');
    TestBed.tick();
    expect(loadPlugins).not.toHaveBeenCalled();

    app.selectedOrgId.set('org-1');
    TestBed.tick();
    expect(loadPlugins).toHaveBeenLastCalledWith('c2', { fresh: true });

    app.currentUrl.set('/organizations/acme-corp/projects/p1');
    TestBed.tick();
    expect(loadPlugins).toHaveBeenLastCalledWith('c1', { fresh: true });

    loadPlugins.mockClear();
    app.currentUrl.set('/organizations/acme-corp/clusters/new');
    TestBed.tick();
    expect(reset).toHaveBeenCalled();
    expect(loadPlugins).not.toHaveBeenCalled();

    app.currentUrl.set('/organizations/acme-corp/clusters/c2');
    TestBed.tick();
    reset.mockClear();
    loadPlugins.mockClear();
    app.currentUrl.set('/organizations/acme-corp/clusters');
    TestBed.tick();
    expect(reset).toHaveBeenCalled();
    expect(loadPlugins).not.toHaveBeenCalled();

    // Switching organizations selects the new one before it navigates away
    // from the old one's cluster. That cluster is not read as the new
    // organization in between.
    app.currentUrl.set('/organizations/acme-corp/clusters/c2');
    TestBed.tick();
    loadPlugins.mockClear();
    app.selectedOrgId.set(null);
    TestBed.tick();
    app.selectedOrgId.set('org-2');
    TestBed.tick();
    expect(loadPlugins).not.toHaveBeenCalled();

    app.currentUrl.set('/organizations/globex/clusters/c3');
    TestBed.tick();
    expect(loadPlugins).toHaveBeenLastCalledWith('c3', { fresh: true });
  });

  it('loads no plugins for someone who may not manage them', async () => {
    const loadPlugins = vi.fn(async () => {});
    const reset = vi.fn();
    const onClusterChange = vi.fn();
    const organization = signal({ ...ALL_ORGANIZATION, canEdit: false, canManagePlugins: false });
    await configure([
      provideAllPermissions({ organization }),
      {
        provide: Router,
        useValue: {
          url: '/',
          events: NEVER,
          getCurrentNavigation: () => null,
          serializeUrl: (tree: unknown) => tree as string,
          navigateByUrl: () => {},
        },
      },
      {
        provide: OrganizationDataService,
        useValue: {
          userOrganizations: signal([{ id: 'org-1', name: 'acme-corp' }]),
          organizations: signal([]),
          clusterSummaries: signal([]),
          clustersLoaded: signal(false),
          getOrganizationById: () => undefined,
          getProjectById: () => undefined,
          getClusterById: () => undefined,
        },
      },
      {
        provide: PluginRegistryService,
        useValue: { loadPlugins, reset, allPlugins: signal([]) },
      },
      { provide: KubeClusterContextService, useValue: { onClusterChange } },
    ]);
    TestBed.overrideComponent(App, { set: { template: '' } });
    const app = TestBed.createComponent(App).componentInstance;

    // Every read of the cluster's plugin installations would be refused, but
    // the cluster in view is still the one the resource pages fall back on.
    app.selectedOrgId.set('org-1');
    app.currentUrl.set('/organizations/acme-corp/clusters/c2');
    TestBed.tick();
    expect(loadPlugins).not.toHaveBeenCalled();
    expect(onClusterChange).toHaveBeenLastCalledWith('c2');

    organization.set({ ...ALL_ORGANIZATION });
    TestBed.tick();
    expect(loadPlugins).toHaveBeenLastCalledWith('c2', { fresh: true });

    organization.set({ ...ALL_ORGANIZATION, canEdit: false, canManagePlugins: false });
    TestBed.tick();
    expect(reset).toHaveBeenCalledTimes(1);
  });
});

describe('isBarePageUrl', () => {
  it('treats the login page and the platform overview as bare', () => {
    expect(isBarePageUrl('/login')).toBe(true);
    expect(isBarePageUrl('/platform')).toBe(true);
  });

  it('ignores the query and the fragment', () => {
    // Another surface hands a visitor over as /login?app=…&path=…
    expect(isBarePageUrl('/login?app=marketplace&path=/plugins')).toBe(true);
    expect(isBarePageUrl('/platform#organizations')).toBe(true);
  });

  it('keeps every page inside an organization in the shell', () => {
    expect(isBarePageUrl('/')).toBe(false);
    expect(isBarePageUrl('/organizations/acme-corp/clusters')).toBe(false);
    // An organization may be called "platform"; its pages are not the overview.
    expect(isBarePageUrl('/organizations/platform')).toBe(false);
    expect(isBarePageUrl('/platform/extra')).toBe(false);
  });
});

describe('platform route', () => {
  it('is open to anyone and matched before the guarded addresses', () => {
    const index = routes.findIndex((route) => route.path === 'platform');
    expect(index).toBeGreaterThanOrEqual(0);
    expect(routes[index].canActivate).toBeUndefined();
    expect(index).toBeLessThan(routes.findIndex((route) => route.path === '**'));
    expect(index).toBeLessThan(
      routes.findIndex((route) => route.path === 'organizations/:organizationName'),
    );
  });
});
