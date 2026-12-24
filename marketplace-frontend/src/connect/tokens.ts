import { InjectionToken, PLATFORM_ID, inject } from '@angular/core';
import { isPlatformServer } from '@angular/common';
import { Transport } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-web';
import { DescService } from '@bufbuild/protobuf';
import { createObservableClient, ObservableClient } from './observable-client';
import createTransferCacheInterceptor from './transfer-cache';
import { ConfigService } from '../app/config.service';
import { CatalogService } from '../generated/catalog/v1/catalog_pb';
import { PublicationService } from '../generated/registry/v1/publication_pb';
import OrganizationContextService from '../app/organization-context.service';
import { credentialedFetch } from './credentialed-fetch';
import { READ_TIMEOUT_MS, answerInTime } from './answer-in-time';
import { readableErrors } from './readable-errors';

/** How long a server render waits for the catalog. The visitor sees nothing at
 *  all until the render is done, where a browser would show it is loading, and
 *  the browser asks again once the page is there. */
const SERVER_READ_TIMEOUT_MS = 4_000;

// One transport per deployable (FUN-20): the storefront, the developer's
// publishing API and the backoffice are three services behind three hosts.
// The backoffice's lives in admin.ts, so that the storefront and the portal,
// which share this file, do not carry the staff session's code.

// The catalog is anonymous and internet-facing, so it deliberately sends no
// credentials: `credentials: 'include'` would force the server into
// non-wildcard CORS, which is the coupling a credential-free catalog avoids.
export const CATALOG_TRANSPORT = new InjectionToken<Transport>('catalog-transport', {
  providedIn: 'root',
  factory: () =>
    createConnectTransport({
      baseUrl: inject(ConfigService).getConfig().catalogApiUrl,
      interceptors: [
        readableErrors,
        answerInTime({
          readTimeoutMs: isPlatformServer(inject(PLATFORM_ID))
            ? SERVER_READ_TIMEOUT_MS
            : READ_TIMEOUT_MS,
        }),
      ],
    }),
});

// Every registry.v1 RPC is organization-scoped through the Fun-Organization
// header (FUN-6). The active organization is resolved lazily from the
// session's membership list, so the first RPC waits for it.
function registryFetch(): typeof fetch {
  const base = credentialedFetch();
  const organizationContext = inject(OrganizationContextService);

  return async (input, init) => {
    const organizationId = await organizationContext.ensureOrganizationId();
    if (!organizationId) return base(input, init);
    const headers = new Headers(init?.headers);
    headers.set('Fun-Organization', organizationId);
    return base(input, { ...init, headers });
  };
}

export const REGISTRY_TRANSPORT = new InjectionToken<Transport>('registry-transport', {
  providedIn: 'root',
  factory: () =>
    createConnectTransport({
      baseUrl: inject(ConfigService).getConfig().registryApiUrl,
      fetch: registryFetch(),
      interceptors: [readableErrors, answerInTime()],
    }),
});

export function createClientToken<T extends DescService>(
  service: T,
  transportToken: InjectionToken<Transport>,
): InjectionToken<ObservableClient<T>> {
  return new InjectionToken<ObservableClient<T>>(`marketplace-client-${service.typeName}`, {
    providedIn: 'root',
    factory: () =>
      createObservableClient(service, inject(transportToken), createTransferCacheInterceptor()),
  });
}

export const CATALOG_CLIENT = createClientToken(CatalogService, CATALOG_TRANSPORT);
export const PUBLICATION_CLIENT = createClientToken(PublicationService, REGISTRY_TRANSPORT);
