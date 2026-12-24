import { beforeEach, describe, expect, it } from 'vitest';
import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { Code, ConnectError, createClient, createRouterTransport } from '@connectrpc/connect';
import LoadFailuresService from '../app/load-failures.service';
import { RackService } from '../generated/v1/rack_pb';
import { MetalService } from '../generated/v1/metal_pb';
import reportLoadFailures from './load-failures';
import { readableErrors, UNAVAILABLE_MESSAGE } from './readable-errors';

@Component({ template: '' })
class PageComponent {}

describe('reportLoadFailures', () => {
  let failures: LoadFailuresService;
  let answer: () => never | object;

  const transport = () =>
    createRouterTransport(
      ({ service }) => {
        service(RackService, {
          listRacks: () => answer(),
          getRack: () => answer(),
          deleteRack: () => answer(),
        });
        service(MetalService, { getMetalSnapshot: () => answer() });
      },
      { transport: { interceptors: [reportLoadFailures(failures), readableErrors] } },
    );

  const failWith = (code: Code) => {
    answer = () => {
      throw new ConnectError('dial tcp: connection refused', code);
    };
  };

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([
          { path: 'racks', component: PageComponent },
          { path: 'inventory', component: PageComponent },
        ]),
      ],
    });
    failures = TestBed.inject(LoadFailuresService);
  });

  it('keeps an empty list from claiming there is nothing, until the read succeeds', async () => {
    const racks = createClient(RackService, transport());
    failWith(Code.Unavailable);
    await racks.listRacks({}).catch(() => {});

    expect(failures.message()).toBe(UNAVAILABLE_MESSAGE);
    expect(failures.emptyText('No racks found')).toBe('Could not be loaded');

    answer = () => ({});
    await racks.listRacks({});

    expect(failures.message()).toBeNull();
    expect(failures.emptyText('No racks found')).toBe('No racks found');
  });

  it('does not call a list empty while the read is still out', async () => {
    answer = () => ({});
    const read = createClient(RackService, transport()).listRacks({});

    expect(failures.emptyText('No racks found')).toBe('Loading…');
    expect(failures.any()).toBe(false);

    await read;
    expect(failures.emptyText('No racks found')).toBe('No racks found');
  });

  it('takes a record that is not there for an answer', async () => {
    failWith(Code.NotFound);
    await createClient(RackService, transport())
      .getRack({})
      .catch(() => {});

    expect(failures.any()).toBe(false);
  });

  it('leaves a failed write, and the metal page, to say so themselves', async () => {
    failWith(Code.Unavailable);
    await createClient(RackService, transport())
      .deleteRack({})
      .catch(() => {});
    await createClient(MetalService, transport())
      .getMetalSnapshot({})
      .catch(() => {});

    expect(failures.any()).toBe(false);
  });

  it('starts clean on another page, but not on another view of the same one', async () => {
    const router = TestBed.inject(Router);
    await router.navigateByUrl('/racks');
    const page = failures.started();
    failures.failed(page, 'racks', UNAVAILABLE_MESSAGE);
    failures.settled(page);

    await router.navigateByUrl('/racks?dc=ams');
    expect(failures.any()).toBe(true);

    await router.navigateByUrl('/inventory');
    expect(failures.any()).toBe(false);
  });

  it('does not let a read for a page that was left speak for the next one', async () => {
    const router = TestBed.inject(Router);
    await router.navigateByUrl('/racks');
    let fail!: () => void;
    const late = new Promise<never>((_, reject) => {
      fail = () => reject(new ConnectError('dial tcp: connection refused', Code.Unavailable));
    });
    const racks = createClient(
      RackService,
      createRouterTransport(
        ({ service }) => {
          service(RackService, { listRacks: () => late });
        },
        { transport: { interceptors: [reportLoadFailures(failures), readableErrors] } },
      ),
    );
    const read = racks.listRacks({}).catch(() => {});
    expect(failures.loading()).toBe(true);

    await router.navigateByUrl('/inventory');
    expect(failures.loading()).toBe(false);

    fail();
    await read;
    expect(failures.any()).toBe(false);
    expect(failures.loading()).toBe(false);
  });

  it('says loading rather than failed while another read is still out', () => {
    const page = failures.started();
    failures.failed(page, 'stats', UNAVAILABLE_MESSAGE);
    failures.settled(page);
    const list = failures.started();

    expect(failures.emptyText('No assets')).toBe('Loading…');

    failures.settled(list);
    expect(failures.emptyText('No assets')).toBe('Could not be loaded');
  });
});
