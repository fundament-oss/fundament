import {
  ChangeDetectionStrategy,
  Component,
  CUSTOM_ELEMENTS_SCHEMA,
  computed,
  input,
} from '@angular/core';
import { INTERNAL_MESSAGE, UNAVAILABLE_MESSAGE } from '../connect/readable-errors';

/**
 * Why a page has nothing to show. Offers to try again when that may help: after
 * an outage, not for a plugin that does not exist. Trying again is loading the
 * page again, which asks for everything on it.
 */
@Component({
  selector: 'app-load-error',
  changeDetection: ChangeDetectionStrategy.OnPush,
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  host: { class: 'block' },
  template: `
    <div class="bg-danger-50 dark:bg-danger-950 rounded-md p-4" role="alert">
      <p class="text-danger-800 dark:text-danger-200">{{ message() }}</p>
      @if (retryable()) {
        <nldd-button
          class="mt-3"
          text="Try again"
          appearance="neutral-tinted"
          (click)="reload()"
        ></nldd-button>
      }
    </div>
  `,
})
export default class LoadErrorComponent {
  readonly message = input.required<string>();

  protected readonly retryable = computed(() =>
    [UNAVAILABLE_MESSAGE, INTERNAL_MESSAGE].includes(this.message()),
  );

  // eslint-disable-next-line class-methods-use-this
  protected reload(): void {
    window.location.reload();
  }
}
