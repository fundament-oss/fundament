import { InjectionToken, inject } from '@angular/core';
import { Transport } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-web';
import { DescService } from '@bufbuild/protobuf';
import { createObservableClient, ObservableClient } from './observable-client';
import { answerInTime } from './answer-in-time';
import reportLoadFailures from './load-failures';
import { readableErrors } from './readable-errors';
import { ConfigService } from '../app/config.service';
import LoadFailuresService from '../app/load-failures.service';
import { AssetService } from '../generated/v1/asset_pb';
import { CatalogService } from '../generated/v1/catalog_pb';
import { PhysicalConnectionService } from '../generated/v1/connection_pb';
import {
  LogicalDeviceService,
  LogicalConnectionService,
  LogicalDeviceLayoutService,
} from '../generated/v1/design_pb';
import { RackService } from '../generated/v1/rack_pb';
import { SiteService } from '../generated/v1/site_pb';
import { RoomService } from '../generated/v1/room_pb';
import { RackRowService } from '../generated/v1/rack_row_pb';
import { NoteService } from '../generated/v1/note_pb';
import { PlacementService } from '../generated/v1/placement_pb';
import { TaskService, TaskStepService } from '../generated/v1/task_pb';
import { UserService } from '../generated/v1/user_pb';
import { MetalService } from '../generated/v1/metal_pb';
import { FleetService } from '../generated/fleet/v1/fleet_pb';

export const DCIM_TRANSPORT = new InjectionToken<Transport>('dcim-transport', {
  providedIn: 'root',
  factory: () => {
    const config = inject(ConfigService).getConfig();
    return createConnectTransport({
      baseUrl: config.apiUrl,
      fetch: (input, init) => fetch(input, { ...init, credentials: 'include' }),
      interceptors: [
        // First, so what it reports is the readable text.
        reportLoadFailures(inject(LoadFailuresService)),
        readableErrors,
        // The metal snapshot is a set of queries on a metrics store.
        answerInTime({ slow: [MetalService.typeName] }),
      ],
    });
  },
});

// The authn service is a separate host: the session RPCs (GetUserInfo) live
// there, next to the cookie-setting login endpoints.
export const AUTHN_TRANSPORT = new InjectionToken<Transport>('dcim-authn-transport', {
  providedIn: 'root',
  factory: () => {
    const config = inject(ConfigService).getConfig();
    return createConnectTransport({
      baseUrl: config.authnApiUrl,
      fetch: (input, init) => fetch(input, { ...init, credentials: 'include' }),
      interceptors: [readableErrors, answerInTime()],
    });
  },
});

function createClientToken<T extends DescService>(service: T) {
  return new InjectionToken<ObservableClient<T>>(`dcim-client-${service.typeName}`, {
    providedIn: 'root',
    factory: () => createObservableClient(service, inject(DCIM_TRANSPORT)),
  });
}

export const ASSET_CLIENT = createClientToken(AssetService);
export const CATALOG_CLIENT = createClientToken(CatalogService);
export const DEVICE_CLIENT = createClientToken(LogicalDeviceService);
export const CONNECTION_CLIENT = createClientToken(LogicalConnectionService);
export const LAYOUT_CLIENT = createClientToken(LogicalDeviceLayoutService);
export const PHYSICAL_CONNECTION_CLIENT = createClientToken(PhysicalConnectionService);
export const RACK_CLIENT = createClientToken(RackService);
export const SITE_CLIENT = createClientToken(SiteService);
export const ROOM_CLIENT = createClientToken(RoomService);
export const RACK_ROW_CLIENT = createClientToken(RackRowService);
export const NOTE_CLIENT = createClientToken(NoteService);
export const PLACEMENT_CLIENT = createClientToken(PlacementService);
export const TASK_CLIENT = createClientToken(TaskService);
export const TASK_STEP_CLIENT = createClientToken(TaskStepService);
export const USER_CLIENT = createClientToken(UserService);
export const METAL_CLIENT = createClientToken(MetalService);

// The staff fleet view (FUN-23) lives in platform-api, not in dcim-api: another
// host, so another transport. It accepts the same dcim_auth cookie.
export const PLATFORM_TRANSPORT = new InjectionToken<Transport>('platform-transport', {
  providedIn: 'root',
  factory: () => {
    const config = inject(ConfigService).getConfig();
    return createConnectTransport({
      baseUrl: config.platformApiUrl ?? '',
      fetch: (input, init) => fetch(input, { ...init, credentials: 'include' }),
      interceptors: [readableErrors, answerInTime()],
    });
  },
});

export const FLEET_CLIENT = new InjectionToken<ObservableClient<typeof FleetService>>(
  'platform-client-fleet',
  {
    providedIn: 'root',
    factory: () => createObservableClient(FleetService, inject(PLATFORM_TRANSPORT)),
  },
);
