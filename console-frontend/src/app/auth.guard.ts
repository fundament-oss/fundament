import { inject } from '@angular/core';
import { Code, ConnectError } from '@connectrpc/connect';
import { CanActivateFn, RedirectCommand, Router } from '@angular/router';
import AuthnApiService from './authn-api.service';
import AuthnUnavailableError from './authn-unavailable-error';

const authGuard: CanActivateFn = async (route, state) => {
  const apiService = inject(AuthnApiService);
  const router = inject(Router);

  // Says that Fundament does not answer, under the address that was asked for:
  // trying again, or reloading, then goes on to that page.
  const unavailable = () =>
    new RedirectCommand(router.parseUrl('/unavailable'), { browserUrl: state.url });

  // If we already have user info in state, allow access
  if (apiService.isAuthenticated()) {
    return true;
  }

  // Wait for app-level initialization (deduplicates with App.ngOnInit's initializeAuth call)
  const session = await apiService.initializeAuth();

  if (apiService.isAuthenticated()) {
    return true;
  }

  // A refresh asks the same authn-api, so it has nothing to add.
  if (session === 'unavailable') {
    return unavailable();
  }

  // Still not authenticated - try refreshing the token
  try {
    await apiService.refreshToken();
    await apiService.getUserInfo();
    return true;
  } catch (reason) {
    const refused =
      reason instanceof ConnectError
        ? reason.code === Code.Unauthenticated
        : !(reason instanceof AuthnUnavailableError);
    if (!refused) return unavailable();

    // Refresh failed - not authenticated, store return URL and redirect to
    // login. The bare root names no page in particular, so there is nothing to
    // come back to: logging in from there lands on the default page instead.
    if (state.url === '/') {
      localStorage.removeItem('returnUrl');
    } else {
      localStorage.setItem('returnUrl', state.url);
    }

    router.navigate(['/login']);
    return false;
  }
};

export default authGuard;
