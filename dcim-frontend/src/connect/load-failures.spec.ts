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
    failures.failed('racks', UNAVAILABLE_MESSAGE);

    await router.navigateByUrl('/racks?dc=ams');
    expect(failures.any()).toBe(true);

    await router.navigateByUrl('/inventory');
    expect(failures.any()).toBe(false);
  });
});
