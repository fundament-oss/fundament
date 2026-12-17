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

/**
 * What the portal's auth guard shows when authn-api cannot say whether the
 * visitor is signed in. The address bar keeps the page that was asked for (see
 * the guard), so trying again is asking for that address once more.
 */
@Component({
  selector: 'app-unavailable',
  changeDetection: ChangeDetectionStrategy.OnPush,
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  template: `
    <nldd-inline-dialog
      variant="alert"
      text="Fundament is temporarily unavailable"
      supporting-text="We could not check whether you are signed in. Try again in a moment."
    >
      <nldd-button
        slot="actions"
        appearance="primary"
        text="Try again"
        [attr.loading]="retrying() ? '' : null"
        (click)="retry()"
      ></nldd-button>
    </nldd-inline-dialog>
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
