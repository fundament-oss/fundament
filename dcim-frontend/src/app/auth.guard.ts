import { inject } from '@angular/core';
import { CanActivateFn, RedirectCommand, Router } from '@angular/router';
import AuthService from './auth.service';
import AuthnUnavailableError from './authn-unavailable-error';

const authGuard: CanActivateFn = async (_, state) => {
  const authService = inject(AuthService);
  const router = inject(Router);

  // Says that DCIM does not answer, under the address that was asked for:
  // trying again, or reloading, then goes on to that page.
  const unavailable = () =>
    new RedirectCommand(router.parseUrl('/unavailable'), { browserUrl: state.url });

  if (authService.isAuthenticated()) {
    return true;
  }

  const session = await authService.initializeAuth();

  if (authService.isAuthenticated()) {
    return true;
  }

  // A refresh asks the same service, so it has nothing to add.
  if (session === 'unavailable') {
    return unavailable();
  }

  try {
    await authService.refreshToken();
    await authService.getUserInfo();
    return true;
  } catch (err) {
    if (err instanceof AuthnUnavailableError) return unavailable();
    localStorage.setItem('returnUrl', state.url);
    router.navigate(['/login']);
    return false;
  }
};

export default authGuard;
