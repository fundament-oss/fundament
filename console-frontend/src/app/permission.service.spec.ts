import { Injector, runInInjectionContext, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { NavigationEnd, Router } from '@angular/router';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { type Observable, Subject, of, throwError } from 'rxjs';
import { vi } from 'vitest';
import { PERMISSION } from '../connect/tokens';
import {
  GetClusterPermissionsResponseSchema,
  GetOrganizationPermissionsResponseSchema,
  GetProjectPermissionsResponseSchema,
  type GetClusterPermissionsResponse,
  type GetOrganizationPermissionsResponse,
  type GetProjectPermissionsResponse,
} from '../generated/v1/permission_pb';
import PermissionService from './permission.service';
import OrganizationContextService from './organization-context.service';
import { OrganizationDataService } from './organization-data.service';
import { NotificationService } from './notification.service';

const ORGANIZATION_ID = '019b4000-1000-7000-8000-000000000001';
const CLUSTER_ID = '019b4000-2000-7000-8000-000000000001';
const PROJECT_ID = '019b4000-3000-7000-8000-000000000001';

const viewer = (): GetOrganizationPermissionsResponse =>
  create(GetOrganizationPermissionsResponseSchema, {
    canCreateApiKey: true,
    viewableProjectIds: [PROJECT_ID],
    canCreateNamespaceProjectIds: [PROJECT_ID],
    canManageMembersProjectIds: [PROJECT_ID],
  });

const admin = (): GetOrganizationPermissionsResponse =>
  create(GetOrganizationPermissionsResponseSchema, {
    canEdit: true,
    canCreateCluster: true,
    canInviteMember: true,
    allProjectsViewable: true,
  });

/** The service against a PermissionService the test answers. */
function build() {
  const server = {
    organization: (): Observable<GetOrganizationPermissionsResponse> => of(admin()),
    cluster: (): Observable<GetClusterPermissionsResponse> =>
      of(create(GetClusterPermissionsResponseSchema, { canEdit: true, canUseKubeconfig: true })),
    project: (): Observable<GetProjectPermissionsResponse> =>
      of(create(GetProjectPermissionsResponseSchema, { canView: true, canEdit: true })),
    organizationCalls: 0,
    clusterCalls: 0,
  };
  const membersChanged = signal(0);
  const warning = vi.fn();
  const navigation = new Subject<unknown>();
  let navigations = 0;
  const navigate = () => {
    navigations += 1;
    const url = `/page/${navigations}`;
    navigation.next(new NavigationEnd(navigations, url, url));
  };

  TestBed.configureTestingModule({
    providers: [
      {
        provide: PERMISSION,
        useValue: {
          getOrganizationPermissions: () => {
            server.organizationCalls += 1;
            return server.organization();
          },
          getClusterPermissions: () => {
            server.clusterCalls += 1;
            return server.cluster();
          },
          getProjectPermissions: () => server.project(),
        },
      },
      { provide: OrganizationDataService, useValue: { membersChanged } },
      { provide: Router, useValue: { events: navigation } },
      { provide: NotificationService, useValue: { warning } },
    ],
  });

  const context = TestBed.inject(OrganizationContextService);
  const service = TestBed.inject(PermissionService);
  return { service, server, context, membersChanged, warning, navigate };
}

/** Lets the effects run and the answers come in. */
async function settle() {
  TestBed.tick();
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

describe('PermissionService', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reads all false until the answer is in, and is no viewer meanwhile', async () => {
    const { service, context } = build();

    expect(service.organization().canCreateCluster).toBe(false);
    expect(service.isOrganizationViewer()).toBe(false);

    context.setOrganizationId(ORGANIZATION_ID);
    await settle();

    expect(service.organizationState()).toBe('loaded');
    expect(service.organization().canCreateCluster).toBe(true);
    expect(service.isOrganizationViewer()).toBe(false);
  });

  it('names an organization viewer, and the projects they may open', async () => {
    const { service, server, context } = build();
    server.organization = () => of(viewer());

    context.setOrganizationId(ORGANIZATION_ID);
    await settle();

    expect(service.isOrganizationViewer()).toBe(true);
    expect(service.organization().canCreateApiKey).toBe(true);
    expect(service.isClosedProject(PROJECT_ID)).toBe(false);
    expect(service.isClosedProject('someone-elses')).toBe(true);
    expect(service.organization().canCreateNamespaceProjectIds).toEqual(new Set([PROJECT_ID]));
    expect(service.organization().canManageMembersProjectIds).toEqual(new Set([PROJECT_ID]));
  });

  it('does not read a failed request as a viewer', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { service, server, context, warning } = build();
    server.organization = () => throwError(() => new ConnectError('down', Code.Unavailable));

    context.setOrganizationId(ORGANIZATION_ID);
    await settle();

    expect(service.organizationState()).toBe('error');
    expect(service.isOrganizationViewer()).toBe(false);
    expect(service.isClosedProject(PROJECT_ID)).toBe(false);
    expect(warning).toHaveBeenCalledTimes(1);
  });

  it('asks again when the members change, since your own role may have', async () => {
    const { service, server, context, membersChanged } = build();
    context.setOrganizationId(ORGANIZATION_ID);
    await settle();
    expect(service.isOrganizationViewer()).toBe(false);

    server.organization = () => of(viewer());
    membersChanged.update((count) => count + 1);
    await settle();

    expect(server.organizationCalls).toBe(2);
    expect(service.isOrganizationViewer()).toBe(true);
  });

  it('asks again on another page once the answer is a while old', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const { service, server, context, navigate } = build();
    server.organization = () => of(viewer());
    context.setOrganizationId(ORGANIZATION_ID);
    await settle();
    expect(service.isClosedProject('added-elsewhere')).toBe(true);

    // An admin adds you to a project from their own session.
    const added = create(GetOrganizationPermissionsResponseSchema, {
      viewableProjectIds: [PROJECT_ID, 'added-elsewhere'],
    });
    server.organization = () => of(added);

    navigate();
    await settle();
    expect(server.organizationCalls).toBe(1);

    now.mockReturnValue(1_000_000 + 20_000);
    navigate();
    await settle();
    expect(server.organizationCalls).toBe(2);
    expect(service.isClosedProject('added-elsewhere')).toBe(false);
  });

  it('keeps the last answer quietly when asking again fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const { service, server, context, navigate, warning } = build();
    server.organization = () => of(viewer());
    context.setOrganizationId(ORGANIZATION_ID);
    await settle();

    server.organization = () => throwError(() => new ConnectError('down', Code.Unavailable));
    now.mockReturnValue(1_000_000 + 20_000);
    navigate();
    await settle();

    expect(server.organizationCalls).toBe(2);
    expect(service.organizationState()).toBe('loaded');
    expect(service.isOrganizationViewer()).toBe(true);
    expect(warning).not.toHaveBeenCalled();
  });

  it('drops an answer asked for before the members changed', async () => {
    const { service, server, context, membersChanged } = build();
    const stale = new Subject<GetOrganizationPermissionsResponse>();
    server.organization = () => stale;
    context.setOrganizationId(ORGANIZATION_ID);
    await settle();

    server.organization = () => of(viewer());
    membersChanged.update((count) => count + 1);
    await settle();
    expect(service.isOrganizationViewer()).toBe(true);

    // The admin answer from before the change lands last.
    stale.next(admin());
    stale.complete();
    await settle();

    expect(service.isOrganizationViewer()).toBe(true);
  });

  it('forgets everything when the organization changes', async () => {
    const { service, server, context } = build();
    context.setOrganizationId(ORGANIZATION_ID);
    await settle();

    server.organization = () => of(viewer());
    context.setOrganizationId('019b4000-1000-7000-8000-000000000002');
    TestBed.tick();
    expect(service.organization().canCreateCluster).toBe(false);
    await settle();

    expect(service.isOrganizationViewer()).toBe(true);
  });

  it('loads a watched cluster, and a refusal reads as no rather than as an error', async () => {
    const { service, server, context } = build();
    context.setOrganizationId(ORGANIZATION_ID);

    const watched = runInInjectionContext(TestBed.inject(Injector), () =>
      service.watchCluster(() => CLUSTER_ID),
    );
    expect(watched().canEdit).toBe(false);
    await settle();
    expect(watched().canEdit).toBe(true);
    expect(watched().canManagePlugins).toBe(false);

    server.cluster = () => throwError(() => new ConnectError('no', Code.PermissionDenied));
    const refused = await service.clusterReady(CLUSTER_ID);

    // A refusal is an answer of its own, not a failure: it replaces the last
    // one rather than leaving it standing.
    expect(refused.state).toBe('loaded');
    expect(refused.permissions.canEdit).toBe(false);
  });

  it('waits for a watched cluster without asking a second time', async () => {
    const { service, server, context } = build();
    context.setOrganizationId(ORGANIZATION_ID);
    runInInjectionContext(TestBed.inject(Injector), () => service.watchCluster(() => CLUSTER_ID));
    await settle();
    expect(server.clusterCalls).toBe(1);

    const { state, permissions } = await service.clusterSettled(CLUSTER_ID);

    expect(state).toBe('loaded');
    expect(permissions.canEdit).toBe(true);
    expect(server.clusterCalls).toBe(1);
  });

  it('answers a guard for a project only once the organization is known', async () => {
    const { service, context } = build();

    const ready = service.projectReady(PROJECT_ID);
    context.setOrganizationId(ORGANIZATION_ID);

    const { state, permissions } = await ready;
    expect(state).toBe('loaded');
    expect(permissions.canEdit).toBe(true);
  });
});
