import { Injectable, inject } from '@angular/core';
import { Code, ConnectError } from '@connectrpc/connect';
import { BehaviorSubject, Observable, firstValueFrom } from 'rxjs';
import type { User } from '../generated/authn/v1/authn_pb';
import { AUTHN } from '../connect/tokens';
import AuthnUnavailableError from './authn-unavailable-error';
import { ConfigService } from './config.service';
import { client as authnRestClient } from '../generated/authn-api/client.gen';
import {
  handleLoginMethods,
  handlePasswordLogin,
  handleRefresh,
  handleLogout,
  type LoginMethodsResponse,
} from '../generated/authn-api';
import OrganizationContextService from './organization-context.service';

const COOKIE_REQUEST_TIMEOUT_MS = 10_000;

/**
 * What asking authn-api for the session came to. 'unavailable' is not the same
 * as 'signed-out': authn-api did not answer, so nobody knows, and sending the
 * visitor to a login that authn-api has to answer as well would not help.
 */
export type SessionCheck = 'signed-in' | 'signed-out' | 'unavailable';

/**
 * Sends one request to authn-api's REST side, whose client rejects when there
 * is no answer at all and otherwise hands over whatever answered, the gateway
 * standing in front of a dead authn-api included.
 */
async function answered<T extends { response: Response }>(request: Promise<T>): Promise<T> {
  let result: T;
  try {
    result = await request;
  } catch (cause) {
    throw new AuthnUnavailableError({ cause });
  }
  if (result.response.status >= 500) throw new AuthnUnavailableError();
  return result;
}

@Injectable({
  providedIn: 'root',
})
export default class AuthnApiService {
  private client = inject(AUTHN);

  private restClient = authnRestClient;

  private configService = inject(ConfigService);

  private organizationContext = inject(OrganizationContextService);

  private currentUserSubject = new BehaviorSubject<User | undefined>(undefined);

  public currentUser$: Observable<User | undefined> = this.currentUserSubject.asObservable();

  private pendingGetUserInfo: Promise<User | undefined> | null = null;

  // Login, refresh and logout all answer by setting the auth cookie, and the
  // browser keeps whichever answer lands last. A refresh answered after a
  // logout would put the session back, or after a login the session before it,
  // so they go out one at a time.
  private lastCookieRequest: Promise<unknown> = Promise.resolve();

  constructor() {
    // Configure the authn REST client with the runtime base URL and credentials
    this.restClient.setConfig({
      baseUrl: this.configService.getConfig().authnApiUrl,
      credentials: 'include',
    });
  }

  // No `return_to`: password login answers with the token as JSON and sets the
  // cookie, it never redirects, so the caller stays on the page and routes
  // itself. Only the OIDC `/login` takes one.
  async login(email: string, password: string): Promise<void> {
    const { error } = await answered(
      this.oneAtATime((signal) =>
        handlePasswordLogin({
          client: this.restClient,
          body: { email, password },
          signal,
        }),
      ),
    );

    if (error) {
      throw new Error(error.error || 'Login failed');
    }

    // Backend sets HTTP-only cookie, no need to handle token in frontend
    // Set hint flag (optimization to avoid unnecessary 401s on page load)
    localStorage.setItem('auth_hint', 'true');

    // Fetch user info immediately after successful login to populate state
    await this.getUserInfo();
  }

  /**
   * How this deployment signs people in: the password form, a button to the
   * identity provider, or both. When authn-api does not answer, the form: it
   * is what every deployment had before there was a choice. The page shows
   * nothing until this settles, so a request that hangs is given up on.
   */
  async getLoginMethods(): Promise<LoginMethodsResponse> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), COOKIE_REQUEST_TIMEOUT_MS);
    try {
      const { data } = await handleLoginMethods({ client: this.restClient, signal: abort.signal });
      return data ?? { password: true };
    } catch {
      return { password: true };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Where a login at the identity provider starts. Unlike the password login
   * this is a page load: the provider's own pages come in between, and
   * authn-api sends the visitor to `returnTo` once the cookie is set.
   */
  ssoLoginUrl(returnTo: string): string {
    const query = new URLSearchParams({ return_to: returnTo });
    return `${this.configService.getConfig().authnApiUrl}/login?${query}`;
  }

  /**
   * Called on the way out to an external provider. The page that loads on the
   * way back only asks authn-api for the session when the hint says there may
   * be one, and nothing else sets it for this kind of login. If the login is
   * abandoned instead, the next load asks once and clears it again.
   */
  // An instance method so the login page can call it on the injected (and in
  // tests, faked) service.
  // eslint-disable-next-line class-methods-use-this
  expectSessionAfterRedirect(): void {
    try {
      localStorage.setItem('auth_hint', 'true');
    } catch {
      // Without the hint the visitor lands on the form and logs in again.
    }
  }

  async getUserInfo(): Promise<User | undefined> {
    if (this.pendingGetUserInfo) {
      return this.pendingGetUserInfo;
    }
    this.pendingGetUserInfo = firstValueFrom(this.client.getUserInfo({}))
      .then((response) => {
        this.currentUserSubject.next(response.user);
        return response.user;
      })
      .finally(() => {
        this.pendingGetUserInfo = null;
      });
    return this.pendingGetUserInfo;
  }

  /**
   * `ignoreHint` asks authn-api even without the hint. The hint lives in this
   * origin's storage while the cookie lives on the parent domain, so a session
   * can exist that the hint does not know about.
   */
  async initializeAuth({
    ignoreHint = false,
  }: { ignoreHint?: boolean } = {}): Promise<SessionCheck> {
    // Check hint flag to avoid unnecessary API calls when we know user isn't logged in
    // This is just an optimization - the server (via HTTP-only cookie) is still the source of truth
    if (!ignoreHint && !AuthnApiService.hasAuthHint()) {
      this.currentUserSubject.next(undefined);
      return 'signed-out';
    }

    // getUserInfo() already deduplicates concurrent calls; just attach the init-specific error handler
    return this.getUserInfo().then(
      () => {
        // Only an optimization, so a full or blocked storage must not turn a
        // session that exists into a failed check.
        try {
          localStorage.setItem('auth_hint', 'true');
        } catch {
          // Without the hint the next load skips the check; logging in sets it.
        }
        return this.isAuthenticated() ? 'signed-in' : 'signed-out';
      },
      (reason: unknown) => {
        this.currentUserSubject.next(undefined);
        // Only this answer says the session is over. Without one the hint stays:
        // the cookie may still be good, and the next check asks again.
        if (ConnectError.from(reason).code !== Code.Unauthenticated) return 'unavailable';
        localStorage.removeItem('auth_hint');
        return 'signed-out';
      },
    );
  }

  async refreshToken(): Promise<void> {
    const { error } = await answered(
      this.oneAtATime((signal) => handleRefresh({ client: this.restClient, signal })),
    );

    if (error) {
      throw new Error(error.error || 'Refresh failed');
    }
  }

  /**
   * Ends the console session. Returns the identity provider's logout URL when
   * there is one: the caller sends the browser there, so the provider ends its
   * own session too and the next login asks for credentials again.
   */
  async logout(): Promise<string | undefined> {
    const { data, error } = await this.oneAtATime((signal) =>
      handleLogout({ client: this.restClient, signal }),
    );

    if (error) {
      throw new Error(error.error || 'Logout failed');
    }

    // Clear user state, hint, and organization selection
    this.currentUserSubject.next(undefined);
    localStorage.removeItem('auth_hint');
    this.organizationContext.clearOrganizationId();

    return data?.logout_url || undefined;
  }

  isAuthenticated(): boolean {
    // Check if we have a current user in our state
    return this.currentUserSubject.value !== undefined;
  }

  // A request that never answers would hold up every one queued behind it, a
  // logout included, so each is aborted after a while. Aborted rather than
  // given up on: the browser then drops its answer, where one that still
  // arrived could set the cookie after the requests that followed it.
  private oneAtATime<T>(send: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const request = this.lastCookieRequest.then(() => {
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), COOKIE_REQUEST_TIMEOUT_MS);
      return send(abort.signal).finally(() => clearTimeout(timer));
    });
    this.lastCookieRequest = request.then(
      () => undefined,
      () => undefined,
    );
    return request;
  }

  private static hasAuthHint(): boolean {
    // This is just an optimization hint, not the source of truth
    return localStorage.getItem('auth_hint') === 'true';
  }
}
