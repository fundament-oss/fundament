import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { Code, ConnectError, createRouterTransport } from '@connectrpc/connect';
import AuthService from './auth.service';
import AuthnUnavailableError from './authn-unavailable-error';
import { ConfigService } from './config.service';
import { AuthnService } from '../generated/dcimauthn/v1/dcimauthn_pb';
import { AUTHN_TRANSPORT } from '../connect/tokens';

// The split under test: only Unauthenticated ends the session. Any other
// GetUserInfo failure is a transient outage — the cookie may still be valid,
// so the auth hint must survive and the next navigation retries.
describe('AuthService.initializeAuth', () => {
  const serviceWith = (getUserInfo: () => { user: { id: string; name: string } }) => {
    TestBed.configureTestingModule({
      providers: [
        {
          provide: AUTHN_TRANSPORT,
          useValue: createRouterTransport(({ service }) => {
            service(AuthnService, { getUserInfo });
          }),
        },
      ],
    });
    return TestBed.inject(AuthService);
  };

  afterEach(() => localStorage.removeItem('dcim_auth_hint'));

  it('resolves the user when the directory answers', async () => {
    localStorage.setItem('dcim_auth_hint', 'true');
    const service = serviceWith(() => ({
      user: { id: '019b4000-1000-7000-8000-000000000001', name: 'Alice' },
    }));

    await service.initializeAuth();

    expect(service.user()).toEqual({
      id: '019b4000-1000-7000-8000-000000000001',
      name: 'Alice',
    });
    expect(service.isAuthenticated()).toBe(true);
  });

  it('ends the session and drops the hint on Unauthenticated', async () => {
    localStorage.setItem('dcim_auth_hint', 'true');
    const service = serviceWith(() => {
      throw new ConnectError('invalid or expired token', Code.Unauthenticated);
    });

    await service.initializeAuth();

    expect(service.user()).toBeUndefined();
    expect(localStorage.getItem('dcim_auth_hint')).toBeNull();
  });

  it('keeps the hint on a transient failure, so the next navigation retries', async () => {
    localStorage.setItem('dcim_auth_hint', 'true');
    const service = serviceWith(() => {
      throw new ConnectError('temporarily unavailable', Code.Unavailable);
    });

    await service.initializeAuth();

    expect(service.user()).toBeUndefined();
    expect(localStorage.getItem('dcim_auth_hint')).toBe('true');
  });

  it('skips the probe entirely without a hint', async () => {
    const service = serviceWith(() => {
      throw new Error('GetUserInfo must not be called without an auth hint');
    });

    await service.initializeAuth();

    expect(service.user()).toBeUndefined();
  });
});

// The REST side: refresh, login and logout. A failure to answer, or an answer
// that the service is down, is told apart from an answer that says no.
describe('AuthService REST calls', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  const service = () => {
    TestBed.configureTestingModule({
      providers: [
        {
          provide: ConfigService,
          useValue: { getConfig: () => ({ authnApiUrl: 'https://dcim-authn.test' }) },
        },
        {
          provide: AUTHN_TRANSPORT,
          useValue: createRouterTransport(({ service: route }) => {
            route(AuthnService, {
              getUserInfo: () => ({ user: { id: 'u1', name: 'Alice' } }),
            });
          }),
        },
      ],
    });
    return TestBed.inject(AuthService);
  };

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.removeItem('dcim_auth_hint');
  });

  it('counts a 503 as unavailable', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 503 }));

    await expect(service().refreshToken()).rejects.toBeInstanceOf(AuthnUnavailableError);
  });

  it('counts no answer in time as unavailable', async () => {
    fetchMock.mockRejectedValue(new DOMException('signal timed out', 'TimeoutError'));

    await expect(service().refreshToken()).rejects.toBeInstanceOf(AuthnUnavailableError);
  });

  it('does not count a refusal as unavailable', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 401 }));

    const refresh = service().refreshToken();

    await expect(refresh).rejects.toThrow('Refresh failed');
    await expect(refresh).rejects.not.toBeInstanceOf(AuthnUnavailableError);
  });

  it('gives a refresh 10 seconds and a login 15', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    fetchMock.mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
    const auth = service();

    await auth.refreshToken();
    await auth.login('alice@example.com', 'password');

    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([10_000, 15_000]);
  });

  it("shows the server's reason when a login is refused", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: 'authentication failed' }), { status: 401 }),
    );

    await expect(service().login('alice@example.com', 'wrong')).rejects.toThrow(
      'authentication failed',
    );
  });

  it('signs out here even when the server does not answer', async () => {
    localStorage.setItem('dcim_auth_hint', 'true');
    const auth = service();
    await auth.initializeAuth();
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));

    await expect(auth.logout()).rejects.toBeInstanceOf(AuthnUnavailableError);

    expect(auth.isAuthenticated()).toBe(false);
    expect(localStorage.getItem('dcim_auth_hint')).toBeNull();
  });
});
