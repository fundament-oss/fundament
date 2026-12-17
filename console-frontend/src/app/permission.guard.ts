import { EnvironmentInjector, inject, runInInjectionContext } from '@angular/core';
import {
  Router,
  type ActivatedRouteSnapshot,
  type CanActivateFn,
  type GuardResult,
} from '@angular/router';
import { firstValueFrom, isObservable } from 'rxjs';
import { inOrganization } from './address';
import PermissionService, {
  type ClusterPermissions,
  type OrganizationPermissions,
  type ProjectPermissions,
} from './permission.service';

/** Whether the user may go on: true or false once known, null when it could
 *  not be asked. Unknown lets the user through: the server still refuses what
 *  they may not do, and a hiccup must not send an admin away from a form. */
type Check = (perm: PermissionService, route: ActivatedRouteSnapshot) => Promise<boolean | null>;

/** Past this the guard stops waiting and lets the user through, as for an
 *  answer that could not be had. The organization's id can wait on the user
 *  picking an organization, and a navigation should not hang on that. */
const WAIT_MS = 10_000;

/** A parameter of the route or of any route above it: `:id` sits on the parent
 *  of a child route such as `members/add`. */
export const paramOf = (route: ActivatedRouteSnapshot, name: string): string =>
  [...route.pathFromRoot]
    .reverse()
    .map((step) => step.params[name])
    .find(Boolean) ?? '';

const organizationNameOf = (route: ActivatedRouteSnapshot): string | null =>
  route.pathFromRoot.map((step) => step.params['organizationName']).find(Boolean) ?? null;

function withTimeout(check: Promise<boolean | null>): Promise<boolean | null> {
  return Promise.race([
    check.catch(() => null),
    new Promise<null>((resolve) => {
      setTimeout(() => resolve(null), WAIT_MS);
    }),
  ]);
}

async function settle(result: ReturnType<CanActivateFn>): Promise<GuardResult> {
  if (isObservable(result)) return firstValueFrom(result);
  return result;
}

/**
 * Keeps a page that can only fail away from someone who may not use it: a
 * link to a create form, pasted or bookmarked, sends a viewer to the page the
 * form belongs to instead. `fallback` is that page, relative to the
 * organization.
 *
 * `then` is a guard to run once the user may go on, such as one that opens a
 * sheet. It runs after the check rather than beside it: Angular calls every
 * guard of a route, so a sheet opened beside a refusal would open anyway.
 */
export const whenPermitted =
  (
    check: Check,
    fallback: (route: ActivatedRouteSnapshot) => string,
    then?: CanActivateFn,
  ): CanActivateFn =>
  async (route, state) => {
    const injector = inject(EnvironmentInjector);
    const perm = inject(PermissionService);
    const router = inject(Router);

    const allowed = await withTimeout(check(perm, route));
    if (allowed === false) {
      const target = router.parseUrl(inOrganization(organizationNameOf(route), fallback(route)));
      target.queryParams = { ...route.queryParams };
      return target;
    }
    return then ? settle(runInInjectionContext(injector, () => then(route, state))) : true;
  };

/** The organization's permissions that are a yes or no rather than a list of
 *  projects. */
type OrganizationCapability = {
  [K in keyof OrganizationPermissions]: OrganizationPermissions[K] extends boolean ? K : never;
}[keyof OrganizationPermissions];

/** A permission in the organization. */
export const organizationAllows =
  (key: OrganizationCapability): Check =>
  async (perm) => {
    const { state, permissions } = await perm.organizationReady();
    return state === 'loaded' ? permissions[key] : null;
  };

/** A permission on the cluster the route's `:id` names. */
export const clusterAllows =
  (key: keyof ClusterPermissions): Check =>
  async (perm, route) => {
    const { state, permissions } = await perm.clusterReady(paramOf(route, 'id'));
    return state === 'loaded' ? permissions[key] : null;
  };

/** A permission on the project the route's `:id` names. */
export const projectAllows =
  (key: keyof ProjectPermissions): Check =>
  async (perm, route) => {
    const { state, permissions } = await perm.projectReady(paramOf(route, 'id'));
    return state === 'loaded' ? permissions[key] : null;
  };
