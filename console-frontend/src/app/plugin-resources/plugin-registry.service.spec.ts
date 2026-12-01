import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { Code, ConnectError } from '@connectrpc/connect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PluginRegistryService from './plugin-registry.service';
import { ConfigService } from '../config.service';
import OrganizationContextService from '../organization-context.service';
import { INSTALL } from '../../connect/tokens';
import type { PluginInstallationItem } from './types';

function installation(
  phase: string | undefined,
  ready = phase === 'Running',
  message?: string,
): PluginInstallationItem {
  return {
    metadata: { name: 'acme--cert-manager', uid: 'uid-1' },
    spec: {
      definitionRef: {
        organizationName: 'acme',
        pluginName: 'cert-manager',
        pluginVersion: 'v1.0.0',
        definitionHash: 'sha256:abc',
      },
    },
    status:
      phase === undefined
        ? (undefined as unknown as PluginInstallationItem['status'])
        : { phase, ready, message },
  };
}

/** What the apiserver returns for the menu's CRD, cut down to what is read. */
const CRD = { spec: { names: { kind: 'Certificate' }, scope: 'Namespaced' } };

/** The same CRD with as much as a parsed schema needs. */
const SCHEMA = {
  spec: {
    group: 'cert-manager.io',
    scope: 'Namespaced',
    names: { kind: 'Certificate', plural: 'certificates', singular: 'certificate' },
    versions: [{ name: 'v1', storage: true, schema: { openAPIV3Schema: {} } }],
  },
};

function isCrdRead(url: unknown): boolean {
  return String(url).includes('customresourcedefinitions');
}

/** Reads of a CRD, which the menu's labels need: one per CRD, not on a clock. */
function crdReads(): number {
  return vi.mocked(fetch).mock.calls.filter((call) => isCrdRead(call[0])).length;
}

/** Reads of the installation list, apart from the CRD reads the menu's labels
 *  need: those are a one-off per CRD and not on the list's clock. */
function listReads(): number {
  return vi.mocked(fetch).mock.calls.filter((call) => !isCrdRead(call[0])).length;
}

// Guards the sidebar picking up a plugin that finishes installing after the
// project was opened: the menu is built on opening, which is usually while a
// plugin just installed is still deploying.
describe('PluginRegistryService', () => {
  let items: PluginInstallationItem[];
  let getPluginDefinition: ReturnType<typeof vi.fn>;
  let getConfig: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    items = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: RequestInfo | URL) =>
        isCrdRead(url)
          ? new Response(JSON.stringify(CRD), { status: 200 })
          : new Response(JSON.stringify({ items }), { status: 200 }),
      ),
    );
    getPluginDefinition = vi.fn(() =>
      of({
        definition: {
          metadata: { name: 'cert-manager', displayName: 'Cert Manager', version: 'v1.0.0' },
          menu: { project: [{ crd: 'certificates.cert-manager.io', label: '', icon: '' }] },
          crds: ['certificates.cert-manager.io'],
          customComponents: {},
          allowedResources: [],
        },
      }),
    );

    getConfig = vi.fn(() => ({ kubeApiProxyUrl: 'https://proxy.test' }));

    TestBed.configureTestingModule({
      providers: [
        {
          provide: ConfigService,
          useValue: { getConfig } as unknown as ConfigService,
        },
        { provide: INSTALL, useValue: { getPluginDefinition } },
      ],
    });
    // Definitions are fetched once the organization's id is known; the test at
    // the end covers the wait itself.
    TestBed.inject(OrganizationContextService).setOrganizationId('org-1');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('waits for the organization id before it fetches a definition', async () => {
    const context = TestBed.inject(OrganizationContextService);
    context.clearOrganizationId();
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Running')];

    // A page opened by its address: the cluster is known before the
    // organization's id, and a definition call without the id would carry no
    // Fun-Organization header.
    const load = registry.loadPlugins('cl-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(getPluginDefinition).not.toHaveBeenCalled();

    context.setOrganizationId('org-1');
    await load;

    expect(getPluginDefinition).toHaveBeenCalledTimes(1);
    expect(registry.allPlugins().map((p) => p.installationName)).toEqual(['acme--cert-manager']);
  });

  it('drops a load for a cluster left while it waited for the organization id', async () => {
    const context = TestBed.inject(OrganizationContextService);
    context.clearOrganizationId();
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Running')];

    registry.loadPlugins('cl-1').catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    const second = registry.loadPlugins('cl-2');
    await vi.advanceTimersByTimeAsync(0);

    context.setOrganizationId('org-1');
    await second;

    // Only the load for the cluster on screen fetches the definition.
    expect(getPluginDefinition).toHaveBeenCalledTimes(1);
  });

  it('does not stall a load when the organization id does not come', async () => {
    const context = TestBed.inject(OrganizationContextService);
    context.clearOrganizationId();
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Running')];

    // The organization fetch failed, or the user is not a member of it: no id
    // is set. The load ends after one poll, and the list is read again.
    const load = registry.loadPlugins('cl-1');
    await vi.advanceTimersByTimeAsync(5000);
    await load;
    await vi.advanceTimersToNextTimerAsync();
    expect(getPluginDefinition).not.toHaveBeenCalled();
    expect(listReads()).toBe(2);

    // An id that comes later still builds the menu.
    context.setOrganizationId('org-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(getPluginDefinition).toHaveBeenCalledTimes(1);
    expect(registry.allPlugins().map((p) => p.installationName)).toEqual(['acme--cert-manager']);
  });

  it('keeps a plugin in the menu while it is still deploying, and follows its phase', async () => {
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Deploying')];

    await registry.loadPlugins('cl-1');
    expect(registry.allPlugins().map((p) => p.installationName)).toEqual(['acme--cert-manager']);
    expect(registry.installationHealth('acme--cert-manager')?.phase).toBe('Deploying');

    items = [installation('Running')];
    await vi.advanceTimersByTimeAsync(5000);

    expect(registry.installationHealth('acme--cert-manager')).toEqual({
      phase: 'Running',
      ready: true,
      message: '',
      installedBy: '',
      createdAt: '',
    });
    // A phase change is not a new installation: the definition is not refetched.
    expect(getPluginDefinition).toHaveBeenCalledTimes(1);
  });

  it('fetches the definition from install.v1 by organization and plugin name', async () => {
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Running')];

    await registry.loadPlugins('cl-1');

    expect(getPluginDefinition).toHaveBeenCalledWith(
      expect.objectContaining({
        lookup: { case: 'name', value: { organizationName: 'acme', pluginName: 'cert-manager' } },
        version: 'v1.0.0',
        includeDefinition: true,
      }),
    );
  });

  it('treats an installation the controller has not picked up yet as on its way', async () => {
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation(undefined)];

    await registry.loadPlugins('cl-1');
    expect(registry.installationHealth('acme--cert-manager')?.phase).toBe('Pending');
    await vi.advanceTimersByTimeAsync(5000);

    expect(listReads()).toBe(2);
  });

  it('keeps a degraded plugin in the menu with its reason, and reads it again sooner', async () => {
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Degraded', false, 'storage cluster HEALTH_ERR')];

    await registry.loadPlugins('cl-1');
    expect(registry.allPlugins()).toHaveLength(1);
    expect(registry.installationHealth('acme--cert-manager')?.message).toBe(
      'storage cluster HEALTH_ERR',
    );

    items = [installation('Running')];
    await vi.advanceTimersByTimeAsync(10000);

    expect(listReads()).toBe(2);
    expect(registry.installationHealth('acme--cert-manager')?.phase).toBe('Running');
  });

  it('leaves an installation that is being removed out of the menu', async () => {
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Terminating')];

    await registry.loadPlugins('cl-1');

    expect(registry.allPlugins()).toEqual([]);
    expect(registry.installationHealth('acme--cert-manager')).toBeUndefined();
  });

  it('stops reading once nothing is on its way, and does not refetch an unchanged menu', async () => {
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Running')];

    await registry.loadPlugins('cl-1');
    expect(registry.allPlugins()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(20000);

    expect(listReads()).toBe(1);
    expect(getPluginDefinition).toHaveBeenCalledTimes(1);
  });

  it("names a menu entry's CRD by the kind the CRD declares", async () => {
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Running')];

    await registry.loadPlugins('cl-1');
    await vi.advanceTimersByTimeAsync(0);

    // "certificates.cert-manager.io" alone can only give "Certificates"; the
    // kind is what a label like "DNS Endpoints" needs.
    expect(registry.crdKind('certificates.cert-manager.io')).toBe('Certificate');
  });

  it("reads the scope of a menu entry's CRD from the same read", async () => {
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Running')];

    await registry.loadPlugins('cl-1');
    await vi.advanceTimersByTimeAsync(0);

    expect(registry.crdScope('certificates.cert-manager.io')).toBe('Namespaced');
    expect(registry.crdScope('unknown.example.io')).toBeUndefined();
  });

  it('maps menu.organization and reads the CRDs it points at', async () => {
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Running')];
    getPluginDefinition.mockImplementation(() =>
      of({
        definition: {
          metadata: { name: 'cert-manager', displayName: 'Cert Manager', version: 'v1.0.0' },
          menu: { organization: [{ crd: 'clusterissuers.cert-manager.io', label: '', icon: '' }] },
          crds: ['clusterissuers.cert-manager.io'],
          customComponents: {},
          allowedResources: [],
        },
      }),
    );
    vi.mocked(fetch).mockImplementation(async (url) =>
      isCrdRead(url)
        ? new Response(
            JSON.stringify({ spec: { names: { kind: 'ClusterIssuer' }, scope: 'Cluster' } }),
            { status: 200 },
          )
        : new Response(JSON.stringify({ items }), { status: 200 }),
    );

    await registry.loadPlugins('cl-1');
    await vi.advanceTimersByTimeAsync(0);

    expect(registry.allPlugins()[0].menu.organization?.map((e) => e.crd)).toEqual([
      'clusterissuers.cert-manager.io',
    ]);
    expect(registry.crdKind('clusterissuers.cert-manager.io')).toBe('ClusterIssuer');
    expect(registry.crdScope('clusterissuers.cert-manager.io')).toBe('Cluster');
  });

  it('leaves the kind unknown when the CRD cannot be read', async () => {
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Running')];
    vi.mocked(fetch).mockImplementation(async (url) =>
      isCrdRead(url)
        ? new Response('', { status: 403 })
        : new Response(JSON.stringify({ items }), { status: 200 }),
    );

    await registry.loadPlugins('cl-1');
    await vi.advanceTimersByTimeAsync(0);

    // The menu still stands: the label falls back to the CRD reference.
    expect(registry.allPlugins()).toHaveLength(1);
    expect(registry.crdKind('certificates.cert-manager.io')).toBeUndefined();
  });

  it('reads a kind again on the next poll when the CRD was not there yet', async () => {
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Running')];
    // Right after an install the CRD is often not served yet. The menu does not
    // change when it appears, so the read has to be retried on its own.
    vi.mocked(fetch).mockImplementation(async (url) => {
      if (!isCrdRead(url)) return new Response(JSON.stringify({ items }), { status: 200 });
      // mock.calls already holds this read, so the first one sees a count of 1.
      return crdReads() > 1
        ? new Response(JSON.stringify(CRD), { status: 200 })
        : new Response('', { status: 404 });
    });

    await registry.loadPlugins('cl-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(registry.crdKind('certificates.cert-manager.io')).toBeUndefined();

    await vi.advanceTimersByTimeAsync(30000);

    expect(registry.crdKind('certificates.cert-manager.io')).toBe('Certificate');
  });

  it("does not read a Failed installation's CRDs until it is up", async () => {
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Failed')];

    await registry.loadPlugins('cl-1');
    await vi.advanceTimersByTimeAsync(10000 * 3);

    // Still in the menu, but its CRDs are mostly not served: no 404 per sync.
    expect(registry.allPlugins()).toHaveLength(1);
    expect(crdReads()).toBe(0);

    items = [installation('Running')];
    await vi.advanceTimersByTimeAsync(10000);

    expect(registry.crdKind('certificates.cert-manager.io')).toBe('Certificate');
  });

  it('does not read a kind it already knows again', async () => {
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Running')];

    await registry.loadPlugins('cl-1');
    await vi.advanceTimersByTimeAsync(30000 * 3);

    expect(registry.crdKind('certificates.cert-manager.io')).toBe('Certificate');
    expect(crdReads()).toBe(1);
  });

  it('backs off a list that keeps failing', async () => {
    const registry = TestBed.inject(PluginRegistryService);
    vi.mocked(fetch).mockImplementation(async () => new Response('', { status: 403 }));

    await registry.loadPlugins('cl-1');
    await vi.advanceTimersByTimeAsync(5000);
    expect(listReads()).toBe(2);
    await vi.advanceTimersByTimeAsync(9999);
    expect(listReads()).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(listReads()).toBe(3);
  });

  it('retries a definition that keeps failing no slower than the idle pace', async () => {
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Running')];
    getPluginDefinition.mockImplementation(() => throwError(() => new Error('gone')));

    await registry.loadPlugins('cl-1');
    // 5s, 10s, 20s, then capped at 30s.
    await vi.advanceTimersByTimeAsync(5000 + 10000 + 20000 + 30000);
    expect(listReads()).toBe(5);
    await vi.advanceTimersByTimeAsync(30000);
    expect(listReads()).toBe(6);
  });

  it('retries a definition the catalog could not parse', async () => {
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Running')];
    const parsed = getPluginDefinition.getMockImplementation()!;
    getPluginDefinition.mockImplementationOnce(() => of({ definition: undefined }));

    await registry.loadPlugins('cl-1');
    expect(registry.allPlugins()).toEqual([]);

    getPluginDefinition.mockImplementation(parsed);
    await vi.advanceTimersByTimeAsync(5000);
    expect(registry.allPlugins().map((p) => p.installationName)).toEqual(['acme--cert-manager']);
  });

  it('does not retry a definition the catalog does not have', async () => {
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Failed')];
    getPluginDefinition.mockImplementation(() =>
      throwError(() => new ConnectError('not found', Code.NotFound)),
    );

    await registry.loadPlugins('cl-1');
    await vi.advanceTimersByTimeAsync(60000);
    expect(getPluginDefinition).toHaveBeenCalledTimes(1);

    // Opening a project again does not refetch it either.
    await registry.loadPlugins('cl-1');
    expect(getPluginDefinition).toHaveBeenCalledTimes(1);
  });

  it('backs off a failing definition while another installation is still on its way', async () => {
    const registry = TestBed.inject(PluginRegistryService);
    items = [
      installation('Running'),
      { ...installation('Deploying'), metadata: { name: 'acme--other', uid: 'uid-2' } },
    ];
    getPluginDefinition.mockImplementation(() => throwError(() => new Error('gone')));

    await registry.loadPlugins('cl-1');
    // The list is read every 5s; the definitions only at 5s, then 15s, two
    // installations each time.
    await vi.advanceTimersByTimeAsync(5000 + 10000);
    expect(listReads()).toBe(4);
    expect(getPluginDefinition).toHaveBeenCalledTimes(6);
  });

  it('retries a failed read at once when the plugins are asked for again', async () => {
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Running')];
    vi.mocked(fetch).mockImplementationOnce(async () => new Response('', { status: 403 }));

    await registry.loadPlugins('cl-1');
    expect(registry.allPlugins()).toEqual([]);

    await registry.loadPlugins('cl-1');
    expect(listReads()).toBe(2);
    expect(registry.allPlugins()).toHaveLength(1);

    // A read that went through is not repeated on the next ask.
    await registry.loadPlugins('cl-1');
    expect(listReads()).toBe(2);
  });

  it('starts over after a first load that threw', async () => {
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Running')];
    getConfig.mockImplementationOnce(() => {
      throw new Error('no config yet');
    });

    await expect(registry.loadPlugins('cl-1')).rejects.toThrow('no config yet');
    await registry.loadPlugins('cl-1');

    expect(registry.allPlugins()).toHaveLength(1);
  });

  it('reads again at once when a fresh read is asked for', async () => {
    const registry = TestBed.inject(PluginRegistryService);
    await registry.loadPlugins('cl-1');

    items = [installation('Running')];
    await registry.loadPlugins('cl-1', { fresh: true });

    expect(listReads()).toBe(2);
    expect(registry.allPlugins()).toHaveLength(1);
  });

  // A resource page and the app shell both load on a refresh: the second
  // caller must join the first, not cut it off.
  it('joins a read under way when a fresh read is asked for', async () => {
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Running')];

    const first = registry.loadPlugins('cl-1');
    const second = registry.loadPlugins('cl-1', { fresh: true });
    await Promise.all([first, second]);

    expect(listReads()).toBe(1);
    expect(registry.getPlugin('acme--cert-manager')).toBeDefined();
  });

  it("does not hand back a cluster's CRD schema after switching away and back", async () => {
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Running')];
    await registry.loadPlugins('cl-1');
    vi.mocked(fetch).mockImplementationOnce(
      async () => new Response(JSON.stringify(SCHEMA), { status: 200 }),
    );
    await registry.loadCrdsForPlugin('acme--cert-manager', 'cl-1', 'https://proxy.test');
    expect(registry.getCrd('acme--cert-manager', 'certificates', 'cl-1')).toBeDefined();

    await registry.loadPlugins('cl-2');
    await registry.loadPlugins('cl-1');
    vi.mocked(fetch).mockImplementation(async (url) =>
      isCrdRead(url)
        ? new Response('', { status: 403 })
        : new Response(JSON.stringify({ items }), { status: 200 }),
    );
    await registry.loadCrdsForPlugin('acme--cert-manager', 'cl-1', 'https://proxy.test');

    expect(registry.getCrd('acme--cert-manager', 'certificates', 'cl-1')).toBeUndefined();
  });

  it('drops a CRD schema that arrives after a cluster switch', async () => {
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Running')];
    await registry.loadPlugins('cl-1');
    let respond: (response: Response) => void = () => {};
    vi.mocked(fetch).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          respond = resolve;
        }),
    );
    const read = registry.loadCrdsForPlugin('acme--cert-manager', 'cl-1', 'https://proxy.test');

    await registry.loadPlugins('cl-2');
    await registry.loadPlugins('cl-1');
    respond(new Response(JSON.stringify(SCHEMA), { status: 200 }));

    // The caller still gets what it read; only the cache is not refilled.
    expect((await read).map((crd) => crd.kind)).toEqual(['Certificate']);
    expect(registry.getCrd('acme--cert-manager', 'certificates', 'cl-1')).toBeUndefined();
  });

  it('keeps the menu when a load for the same cluster follows one that threw', async () => {
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Running')];
    await registry.loadPlugins('cl-1');

    getConfig.mockImplementationOnce(() => {
      throw new Error('no config');
    });
    await vi.advanceTimersByTimeAsync(30000);
    const next = registry.loadPlugins('cl-1');

    expect(registry.allPlugins()).toHaveLength(1);
    await next;
  });

  it("drops the previous cluster's menu when switching clusters", async () => {
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Running')];
    await registry.loadPlugins('cl-1');

    items = [];
    const next = registry.loadPlugins('cl-2');
    expect(registry.allPlugins()).toEqual([]);
    await next;
  });

  it('stops reading when the project is left', async () => {
    const registry = TestBed.inject(PluginRegistryService);
    items = [installation('Deploying')];

    await registry.loadPlugins('cl-1');
    registry.reset();

    items = [installation('Running')];
    await vi.advanceTimersByTimeAsync(20000);

    expect(listReads()).toBe(1);
    expect(registry.allPlugins()).toEqual([]);
  });
});
