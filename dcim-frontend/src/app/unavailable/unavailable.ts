import { Location } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  CUSTOM_ELEMENTS_SCHEMA,
  inject,
  signal,
} from '@angular/core';
import { Router } from '@angular/router';

/**
 * What the auth guard shows when dcim-authn-api cannot say whether you are
 * signed in. The login page would be the wrong answer: the session may well be
 * fine, and signing in needs the same service.
 *
 * The address bar keeps the page that was asked for (see the guard), so trying
 * again is asking for that address once more.
 */
@Component({
  selector: 'app-unavailable',
  changeDetection: ChangeDetectionStrategy.OnPush,
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  templateUrl: './unavailable.html',
})
export default class UnavailableComponent {
  private readonly router = inject(Router);

  private readonly location = inject(Location);

  protected readonly retrying = signal(false);

  protected async retry(): Promise<void> {
    if (this.retrying()) return;
    this.retrying.set(true);
    const asked = this.location.path(true);
    // Opened by its own address there is nothing to go back to.
    const target = asked.startsWith('/unavailable') ? '/' : asked || '/';
    try {
      // A navigation that errors, say on code that did not load, leaves this
      // page up with the button ready for another go.
      await this.router
        .navigateByUrl(target, { onSameUrlNavigation: 'reload', replaceUrl: true })
        .catch(() => false);
    } finally {
      this.retrying.set(false);
    }
  }
}
