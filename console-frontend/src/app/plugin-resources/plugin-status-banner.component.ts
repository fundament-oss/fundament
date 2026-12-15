import {
  ChangeDetectionStrategy,
  Component,
  CUSTOM_ELEMENTS_SCHEMA,
  computed,
  inject,
  input,
} from '@angular/core';
import PluginRegistryService from './plugin-registry.service';
import PluginInstallDetailsComponent from '../plugin-installation/plugin-install-details.component';
import {
  isInstallRunning,
  reportedStatusDetail,
  reportedStatusMessage,
} from '../utils/plugin-install-status';

import '@nldd/design-system/banner';
import '@nldd/design-system/spacer';

interface BannerContent {
  variant: 'warning' | 'critical' | 'accent';
  text: string;
  supportingText: string;
}

/**
 * Says, at the top of a plugin's own screen, that the plugin is not running as
 * it should, and why. The sidebar keeps a plugin's screens whatever its state,
 * so without this a Degraded plugin's errors would read as the screen's own.
 * Its supporting text cuts the reason down to one line; the details under it
 * hold the reason in full. Renders nothing while the plugin runs.
 */
@Component({
  selector: 'app-plugin-status-banner',
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PluginInstallDetailsComponent],
  template: `
    @if (content(); as banner) {
      <nldd-banner
        [attr.variant]="banner.variant"
        [attr.text]="banner.text"
        [attr.supporting-text]="banner.supportingText"
      >
        @if (fullMessage(); as message) {
          <details class="mt-2" data-testid="plugin-status-details">
            <summary class="cursor-pointer text-sm font-medium">Show full message</summary>
            <div class="mt-2">
              <app-plugin-install-details
                [message]="message"
                [labelKey]="installationName()"
              ></app-plugin-install-details>
            </div>
          </details>
        }
      </nldd-banner>
      <nldd-spacer size="16"></nldd-spacer>
    }
  `,
})
export default class PluginStatusBannerComponent {
  private registry = inject(PluginRegistryService);

  /** The installation name, as in the plugin's routes. */
  installationName = input.required<string>();

  protected health = computed(() => this.registry.installationHealth(this.installationName()));

  /** The installation's message in full; '' when it says nothing, so there is
   *  nothing to expand. */
  protected fullMessage = computed(() => reportedStatusDetail(this.health()?.message ?? ''));

  protected content = computed<BannerContent | null>(() => {
    const health = this.health();
    if (!health || (isInstallRunning(health.phase) && health.ready)) return null;

    // The console's own explanation always leads; the installation's message,
    // which can be the plugin's own words, follows in quotes (see
    // reportedStatusMessage).
    const reported = reportedStatusMessage(health.message);
    const explain = (text: string) => (reported ? `${text} ${reported}` : text);

    switch (health.phase) {
      case 'Degraded':
        return {
          variant: 'warning',
          text: 'This plugin is degraded',
          supportingText: explain(
            'It is running, but not everything works. This screen may show errors until it recovers.',
          ),
        };
      case 'Running':
        // Running, but the controller does not report it ready.
        return {
          variant: 'warning',
          text: 'This plugin is not ready',
          supportingText: explain(
            'It is running, but not ready. This screen may show errors until it is.',
          ),
        };
      case 'Failed':
        return {
          variant: 'critical',
          text: 'This plugin failed',
          supportingText: explain(
            'This screen will not work until the installation is retried or the plugin is reinstalled.',
          ),
        };
      default:
        return {
          variant: 'accent',
          text: 'This plugin is still being installed',
          supportingText: explain('This screen works once the plugin is running.'),
        };
    }
  });
}
