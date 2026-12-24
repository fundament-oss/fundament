import { TestBed } from '@angular/core/testing';
import {
  ActivatedRouteSnapshot,
  RedirectCommand,
  Router,
  RouterStateSnapshot,
} from '@angular/router';
import { Code, ConnectError } from '@connectrpc/connect';
import { vi } from 'vitest';
import { throwError } from 'rxjs';
import authGuard from './auth.guard';
import { AUTHN } from '../connect/tokens';
import { ConfigService } from './config.service';

const PAGE = '/organizations/acme/clusters';

/**
 * The guard with the real service behind it: `userInfo` is how the session
 * check fails, `refresh` how authn-api answers a refresh, or null when it does
 * not answer at all.
 */
async function runGuard({
  hint = true,
  userInfo = Code.Unauthenticated,
  refresh = 401,
}: { hint?: boolean; userInfo?: Code; refresh?: number | null } = {}) {
  if (hint) localStorage.setItem('auth_hint', 'true');
  const fetch = vi.fn(async () => {
    if (refresh === null) throw new TypeError('Failed to fetch');
    return new Response('no healthy upstream', { status: refresh });
  });
  vi.stubGlobal('fetch', fetch);
  TestBed.configureTestingModule({
    providers: [
      {
        provide: AUTHN,
        useValue: { getUserInfo: () => throwError(() => new ConnectError('no', userInfo)) },
      },
      {
        provide: ConfigService,
        useValue: { getConfig: () => ({ authnApiUrl: 'https://authn.test' }) },
      },
    ],
  });
  const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  const result = await TestBed.runInInjectionContext(() =>
    authGuard({} as ActivatedRouteSnapshot, { url: PAGE } as RouterStateSnapshot),
  );
  return { result, navigate, fetch };
}

function expectUnavailable(result: unknown) {
  expect(result).toBeInstanceOf(RedirectCommand);
  const { redirectTo, navigationBehaviorOptions } = result as RedirectCommand;
  expect(redirectTo.toString()).toBe('/unavailable');
  // Trying again asks for the address in the address bar.
  expect(navigationBehaviorOptions?.browserUrl).toBe(PAGE);
}

describe('authGuard', () => {
  beforeEach(() => localStorage.clear());

  afterEach(() => vi.unstubAllGlobals());

  it('sends a visitor without a session to the login', async () => {
    const { result, navigate } = await runGuard();

    expect(result).toBe(false);
    expect(navigate).toHaveBeenCalledWith(['/login']);
    expect(localStorage.getItem('returnUrl')).toBe(PAGE);
    expect(localStorage.getItem('auth_hint')).toBeNull();
  });

  it('says so when the session cannot be checked, and keeps the session hint', async () => {
    const { result, navigate, fetch } = await runGuard({ userInfo: Code.Unavailable });

    expectUnavailable(result);
    expect(navigate).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(localStorage.getItem('auth_hint')).toBe('true');
  });

  it.each([null, 503])('says so when the refresh is answered with %s', async (refresh) => {
    const { result, navigate } = await runGuard({ hint: false, refresh });

    expectUnavailable(result);
    expect(navigate).not.toHaveBeenCalled();
  });
});
