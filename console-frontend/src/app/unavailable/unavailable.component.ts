import { Location } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  CUSTOM_ELEMENTS_SCHEMA,
  inject,
  signal,
} from '@angular/core';
import { Router } from '@angular/router';
import { TitleService } from '../title.service';
import '@nldd/design-system/button';
import '@nldd/design-system/inline-dialog';
import '@nldd/design-system/page';
import '@nldd/design-system/page-footer';
import '@nldd/design-system/simple-section';
import '@nldd/design-system/top-navigation-bar';

/**
 * What the auth guard shows when authn-api cannot say whether the visitor is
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
  templateUrl: './unavailable.component.html',
  // A flex item of nldd-shell, as the login page is.
  styles: `
    :host {
      display: block;
      flex: 1;
      min-height: 0;
    }
  `,
})
export default class UnavailableComponent {
  private router = inject(Router);

  private location = inject(Location);

  protected retrying = signal(false);

  constructor() {
    inject(TitleService).setTitle('Temporarily unavailable');
  }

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
