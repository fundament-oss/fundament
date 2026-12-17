import { EnvironmentInjector, runInInjectionContext } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  provideRouter,
  Router,
  UrlTree,
  type ActivatedRouteSnapshot,
  type CanActivateFn,
  type RouterStateSnapshot,
} from '@angular/router';
import { vi } from 'vitest';
import { organizationAllows, paramOf, projectAllows, whenPermitted } from './permission.guard';
import PermissionService, {
  NO_ORGANIZATION_PERMISSIONS,
  NO_PROJECT_PERMISSIONS,
  type PermissionState,
} from './permission.service';

/** A route under organization `acme`, for project `p1`. */
const route = {
  pathFromRoot: [{ params: {} }, { params: { organizationName: 'acme' } }, { params: { id: 'p1' } }],
  queryParams: { present: '1' },
} as unknown as ActivatedRouteSnapshot;

const state = { url: '/organizations/acme/projects/p1/members/add' } as RouterStateSnapshot;

function build(organization: PermissionState, canInviteMember: boolean) {
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      {
        provide: PermissionService,
        useValue: {
          organizationReady: async () => ({
            state: organization,
            permissions: { ...NO_ORGANIZATION_PERMISSIONS, canInviteMember },
          }),
          projectReady: async () => ({
            state: 'loaded',
            permissions: { ...NO_PROJECT_PERMISSIONS, canManageMembers: true },
          }),
        },
      },
    ],
  });
}

function run(guard: CanActivateFn) {
  return runInInjectionContext(TestBed.inject(EnvironmentInjector), () => guard(route, state));
}

describe('whenPermitted', () => {
  it('sends someone who may not to the page the form belongs to, and opens nothing', async () => {
    build('loaded', false);
    const then = vi.fn(() => true);

    const result = await run(whenPermitted(organizationAllows('canInviteMember'), () => '/members', then));

    expect(result).toBeInstanceOf(UrlTree);
    expect(TestBed.inject(Router).serializeUrl(result as UrlTree)).toBe(
      '/organizations/acme/members?present=1',
    );
    expect(then).not.toHaveBeenCalled();
  });

  it('runs the next guard for someone who may', async () => {
    build('loaded', true);
    const then = vi.fn(() => false);

    const result = await run(whenPermitted(organizationAllows('canInviteMember'), () => '/members', then));

    expect(then).toHaveBeenCalledTimes(1);
    expect(result).toBe(false);
  });

  it('lets the user through when the permissions could not be checked', async () => {
    build('error', false);

    const result = await run(whenPermitted(organizationAllows('canInviteMember'), () => '/members'));

    expect(result).toBe(true);
  });

  it('checks the project the route above names', async () => {
    build('loaded', false);

    const result = await run(whenPermitted(projectAllows('canManageMembers'), () => '/clusters'));

    expect(result).toBe(true);
    expect(paramOf(route, 'id')).toBe('p1');
  });
});
