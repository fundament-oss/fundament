import {
  ChangeDetectionStrategy,
  Component,
  CUSTOM_ELEMENTS_SCHEMA,
  computed,
  inject,
  input,
} from '@angular/core';

import { NotificationService } from '../notification.service';
import type { PluginInstallationCondition } from '../plugin-resources/types';
import copyToClipboard from '../utils/clipboard';
import { reportedStatusDetail } from '../utils/plugin-install-status';

import '@nldd/design-system/button';

/** The conditions worth showing next to the message: the ones that say
 *  something. One without a message only repeats the phase. */
export function conditionsToShow(
  conditions: readonly PluginInstallationCondition[],
): PluginInstallationCondition[] {
  return conditions.filter((condition) => (condition.message ?? '').trim() !== '');
}

/** A condition's status and, when it has one, its reason: "False, Invalid". */
export function conditionState(condition: PluginInstallationCondition): string {
  return condition.reason ? `${condition.status}, ${condition.reason}` : condition.status;
}

/**
 * The details of one plugin installation that a project team needs when it is
 * not running as it should: the full status message and conditions, which
 * other screens cut down to one line. The message can be the plugin's own
 * words, so it is labelled as such and shown as plain text.
 */
@Component({
  selector: 'app-plugin-install-details',
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="space-y-3 text-sm text-gray-600 dark:text-gray-300">
      @if (detail(); as text) {
        <div>
          <div class="flex items-center justify-between gap-2">
            <p
              [id]="messageLabelId()"
              class="text-xs font-medium tracking-wide text-gray-500 uppercase dark:text-gray-400"
            >
              Reported by the installation
            </p>
            <nldd-button
              size="sm"
              appearance="secondary"
              start-icon="copy"
              text="Copy message"
              (click)="copyMessage()"
            ></nldd-button>
          </div>
          <!-- Scrolls rather than grows: a stack trace must not push the rest
               of the screen away. Focusable, so the keyboard can scroll it. -->
          <pre
            data-testid="plugin-status-detail"
            tabindex="0"
            role="region"
            [attr.aria-labelledby]="messageLabelId()"
            class="mt-1 max-h-64 overflow-auto rounded-md border border-gray-200 bg-white p-3 font-mono text-xs break-words whitespace-pre-wrap text-gray-900 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100"
            >{{ text }}</pre>
        </div>
      }

      @if (shownConditions().length > 0) {
        <ul class="space-y-1" data-testid="plugin-conditions">
          @for (condition of shownConditions(); track condition.type) {
            <li>
              <span class="font-medium text-gray-900 dark:text-white">{{ condition.type }}</span>
              ({{ conditionState(condition) }}): {{ condition.message }}
            </li>
          }
        </ul>
      }
    </div>
  `,
})
export default class PluginInstallDetailsComponent {
  private notifications = inject(NotificationService);

  /** The installation's status.message, as the CR has it. */
  message = input<string>('');

  conditions = input<readonly PluginInstallationCondition[]>([]);

  /** Tells this instance's message label apart from another's on the page. */
  labelKey = input<string>('');

  protected detail = computed(() => reportedStatusDetail(this.message()));

  protected shownConditions = computed(() => conditionsToShow(this.conditions()));

  protected conditionState = conditionState;

  protected messageLabelId = computed(() => `plugin-status-detail-label-${this.labelKey()}`);

  protected async copyMessage(): Promise<void> {
    try {
      await copyToClipboard(this.detail());
      this.notifications.success('Message copied');
    } catch {
      this.notifications.error('Message not copied', 'Select the message and copy it from there.');
    }
  }
}
