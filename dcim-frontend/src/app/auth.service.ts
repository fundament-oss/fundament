import { Injectable, Injector, inject, signal, computed } from '@angular/core';
import { Client, Code, ConnectError, createClient } from '@connectrpc/connect';
import { ConfigService } from './config.service';
import { AuthnService } from '../generated/dcimauthn/v1/dcimauthn_pb';
import { AUTHN_TRANSPORT } from '../connect/tokens';
import AuthnUnavailableError from './authn-unavailable-error';

export interface DcimUser {
  id: string;
  name: string;
}

/** How long a refresh or a logout may take before dcim-authn-api counts as not
 *  answering. The session check has its limit from the transport. */
const REQUEST_TIMEOUT_MS = 10_000;

/** As above for signing in, which asks the identity provider in turn. */
const LOGIN_TIMEOUT_MS = 15_000;

/** What to tell somebody whose logout did not reach dcim-authn-api: they are
 *  signed out in this browser, but the session cookie is still valid there. */
export const LOGOUT_NOT_CONFIRMED =
  'Signed out here, but the server could not be reached. The session stays valid until it expires.';

/**
 * What asking dcim-authn-api for the session came to. 'unavailable' is not the
 * same as 'signed-out': it did not answer, so nobody knows, and sending
 * somebody to a login that it has to answer as well would not help.
 */
export type SessionCheck = 'signed-in' | 'signed-out' | 'unavailable';

@Injectable({
  providedIn: 'root',
})
export default class AuthService {
  private configService = inject(ConfigService);

  private injector = inject(Injector);

  private client?: Client<typeof AuthnService>;

  private currentUser = signal<DcimUser | undefined>(undefined);

  readonly isAuthenticated = computed(() => this.currentUser() !== undefined);

  readonly user = this.currentUser.asReadonly();

  private pendingUserInfo: Promise<DcimUser | undefined> | null = null;

  private get authnApiUrl(): string {
    return this.configService.getConfig().authnApiUrl;
  }

  // Lazy: the transport factory reads the runtime config, which is not loaded
  // yet when this service is injected early.
  private authnClient(): Client<typeof AuthnService> {
    this.client ??= createClient(AuthnService, this.injector.get(AUTHN_TRANSPORT));
    return this.client;
  }

  async login(email: string, password: string): Promise<void> {
    const response = await this.post('/login/password', LOGIN_TIMEOUT_MS, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });

    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error((body as { error?: string }).error ?? 'Login failed');
    }

    localStorage.setItem('dcim_auth_hint', 'true');
    await this.getUserInfo();
  }

  async getUserInfo(): Promise<DcimUser | undefined> {
    if (this.pendingUserInfo) {
      return this.pendingUserInfo;
    }
    this.pendingUserInfo = this.authnClient()
      .getUserInfo({})
      .then((resp) => {
        const user: DcimUser = { id: resp.user?.id ?? '', name: resp.user?.name ?? '' };
        this.currentUser.set(user);
        return user;
      })
      .catch((err: unknown) => {
        // Only Unauthenticated means the session is over; any other failure
        // (the service or its database briefly unavailable) must not end it.
        if (err instanceof ConnectError && err.code === Code.Unauthenticated) {
          throw new Error('unauthenticated');
        }
        throw new AuthnUnavailableError({ cause: err });
      })
      .finally(() => {
        this.pendingUserInfo = null;
      });
    return this.pendingUserInfo;
  }

  async initializeAuth(): Promise<SessionCheck> {
    if (!AuthService.hasAuthHint()) {
      this.currentUser.set(undefined);
      return 'signed-out';
    }
    try {
      await this.getUserInfo();
      return 'signed-in';
    } catch (err) {
      this.currentUser.set(undefined);
      // Keep the hint on a transient failure: the cookie may still be
      // valid, and the next navigation retries.
      if (err instanceof AuthnUnavailableError) return 'unavailable';
      localStorage.removeItem('dcim_auth_hint');
      return 'signed-out';
    }
  }

  async refreshToken(): Promise<void> {
    const response = await this.post('/refresh', REQUEST_TIMEOUT_MS);
    if (!response.ok) throw new Error('Refresh failed');
  }

  /** Signs out here whatever dcim-authn-api answers: somebody who chose to sign
   *  out should not stay signed in because the server did not answer. It still
   *  throws then, so the caller can say the session was not ended there. */
  async logout(): Promise<void> {
    try {
      await this.post('/logout', REQUEST_TIMEOUT_MS);
    } finally {
      this.currentUser.set(undefined);
      localStorage.removeItem('dcim_auth_hint');
    }
  }

  /** Posts to dcim-authn-api's REST side. Throws AuthnUnavailableError when
   *  there is no answer, or only the gateway's or its own that it is down. */
  private async post(path: string, timeoutMs: number, init?: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(`${this.authnApiUrl}${path}`, {
        ...init,
        method: 'POST',
        credentials: 'include',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (cause) {
      throw new AuthnUnavailableError({ cause });
    }
    if (response.status >= 500) throw new AuthnUnavailableError();
    return response;
  }

  private static hasAuthHint(): boolean {
    return localStorage.getItem('dcim_auth_hint') === 'true';
  }
}
