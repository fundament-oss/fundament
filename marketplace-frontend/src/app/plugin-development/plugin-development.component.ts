import {
  Component,
  inject,
  signal,
  computed,
  effect,
  OnInit,
  ChangeDetectionStrategy,
  CUSTOM_ELEMENTS_SCHEMA,
} from '@angular/core';
// Pads the empty state's box; loaded with this page rather than up front.
import '@nldd/design-system/container';
import { Router, RouterLink } from '@angular/router';
import { TitleService } from '../title.service';
import { ConfigService } from '../config.service';
import { PluginIconComponent } from '../icons';
import PluginDevelopmentService, { type AuthoredPlugin } from './plugin-development.service';
import OrganizationContextService from '../organization-context.service';
import {
  type SubmissionStatus,
  statusLabel,
  statusTagColor,
  statusBadgeClass,
} from '../status/submission-status';
import connectErrorMessage from '../../connect/error';
import LoadErrorComponent from '../load-error.component';

interface StatusSummary {
  status: SubmissionStatus;
  label: string;
  count: number;
  dotColorVar: string;
}

// The four states a version passes through on its way to the catalog. Rejected
// and withdrawn versions still show their status in the table; they do not get
// a counter, because neither is a stage a developer works through.
const SUMMARY_STATUSES: { status: SubmissionStatus; dotColorVar: string }[] = [
  { status: 'draft', dotColorVar: 'var(--primitives-color-neutral-500)' },
  { status: 'pending', dotColorVar: 'var(--primitives-color-accent-650)' },
  { status: 'changes_requested', dotColorVar: 'var(--primitives-color-warning-600)' },
  { status: 'approved', dotColorVar: 'var(--primitives-color-success-600)' },
];

@Component({
  selector: 'app-plugin-development',
  imports: [RouterLink, PluginIconComponent, LoadErrorComponent],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './plugin-development.component.html',
})
export default class PluginDevelopmentComponent implements OnInit {
  private titleService = inject(TitleService);

  // URL of the sibling deployable this page links out to (FUN-20); empty
  // when that area is not deployed, which hides the link.
  protected storefrontUrl = inject(ConfigService).getConfig().storefrontUrl ?? '';

  private service = inject(PluginDevelopmentService);

  private router = inject(Router);

  plugins = signal<AuthoredPlugin[]>([]);

  isLoading = signal(true);

  errorMessage = signal<string | null>(null);

  statusCounts = computed<StatusSummary[]>(() => {
    const plugins = this.plugins();
    return SUMMARY_STATUSES.map(({ status, dotColorVar }) => ({
      status,
      label: statusLabel(status),
      count: plugins.filter((plugin) => plugin.status === status).length,
      dotColorVar,
    }));
  });

  private organizationContext = inject(OrganizationContextService);

  // The organization the initial load ran under; a later switch reloads.
  private loadedForOrganization: string | null = null;

  private initialized = false;

  constructor() {
    this.titleService.setTitle('My plugins');

    // The header's organization picker changes which org the Fun-Organization
    // header names; a list fetched under the old org must not stay on screen
    // while actions from it would be sent under the new one.
    effect(() => {
      const organizationId = this.organizationContext.organizationId();
      if (this.initialized && organizationId !== this.loadedForOrganization) {
        this.loadedForOrganization = organizationId;
        this.load().catch(() => {});
      }
    });
  }

  async ngOnInit() {
    this.loadedForOrganization = await this.organizationContext.ensureOrganizationId();
    this.initialized = true;
    await this.load();
  }

  private async load() {
    this.isLoading.set(true);
    this.errorMessage.set(null);
    try {
      this.plugins.set(await this.service.listPlugins());
    } catch (error) {
      this.errorMessage.set(connectErrorMessage(error));
    } finally {
      this.isLoading.set(false);
    }
  }

  statusLabel = statusLabel;

  statusTagColor = statusTagColor;

  statusBadgeClass = statusBadgeClass;

  goToManage(id: string) {
    this.router.navigate(['/manage', id]);
  }
}
