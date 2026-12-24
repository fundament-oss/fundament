import {
  computed,
  Component,
  inject,
  signal,
  OnInit,
  ChangeDetectionStrategy,
  CUSTOM_ELEMENTS_SCHEMA,
  viewChild,
  ElementRef,
} from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { ConnectError, Code } from '@connectrpc/connect';
import { create } from '@bufbuild/protobuf';
import { firstValueFrom } from 'rxjs';
import { TitleService } from '../title.service';
import { NotificationService } from '../notification.service';
import { OrganizationDataService } from '../organization-data.service';
import DialogSyncDirective from '../dialog-sync.directive';
import SheetSyncDirective from '../sheet-sync.directive';
import AutofocusDirective from '../autofocus.directive';
import focusFirstModalInput from '../modal-focus';
import { PROJECT, NAMESPACE, CLUSTER } from '../../connect/tokens';
import {
  GetProjectRequestSchema,
  UpdateProjectRequestSchema,
  DeleteProjectRequestSchema,
  Project,
} from '../../generated/v1/project_pb';
import { ListProjectNamespacesRequestSchema, Namespace } from '../../generated/v1/namespace_pb';
import {
  ListClustersRequestSchema,
  type ListClustersResponse_ClusterSummary as ClusterSummary,
} from '../../generated/v1/cluster_pb';
import { formatDate as formatDateUtil } from '../utils/date-format';
import PageNavService from '../page-nav.service';
import ProjectDefaultsBlockComponent from '../container-defaults/project-defaults-block.component';
import PermissionService from '../permission.service';

import '@nldd/design-system/activity-indicator';
import '@nldd/design-system/banner';
import '@nldd/design-system/box';
import '@nldd/design-system/button';
import '@nldd/design-system/cell';
import '@nldd/design-system/container';
import '@nldd/design-system/form';
import '@nldd/design-system/form-actions';
import '@nldd/design-system/form-field';
import '@nldd/design-system/icon-button';
import '@nldd/design-system/list';
import '@nldd/design-system/list-item';
import '@nldd/design-system/modal-dialog';
import '@nldd/design-system/page';
import '@nldd/design-system/rich-text';
import '@nldd/design-system/sheet';
import '@nldd/design-system/simple-section';
import '@nldd/design-system/spacer';
import '@nldd/design-system/spacer-cell';
import '@nldd/design-system/text';
import '@nldd/design-system/text-cell';
import '@nldd/design-system/text-field';
import '@nldd/design-system/title';
import '@nldd/design-system/top-title-bar';
import '@nldd/design-system/validation-list';

@Component({
  selector: 'app-project-detail',
  imports: [
    DialogSyncDirective,
    SheetSyncDirective,
    AutofocusDirective,
    ProjectDefaultsBlockComponent,
  ],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  templateUrl: './project-detail.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export default class ProjectDetailComponent implements OnInit {
  protected perm = inject(PermissionService);

  protected pageNav = inject(PageNavService);

  private titleService = inject(TitleService);

  private route = inject(ActivatedRoute);

  /** What the user may do in this project: a project viewer only looks. */
  protected projectPerm = this.perm.watchProject(() => this.route.snapshot.params['id']);

  private router = inject(Router);

  private projectClient = inject(PROJECT);

  private namespaceClient = inject(NAMESPACE);

  private clusterClient = inject(CLUSTER);

  private notificationService = inject(NotificationService);

  private organizationDataService = inject(OrganizationDataService);

  project = signal<Project | null>(null);

  /** Falls back to the bare noun while the project is still loading, so no
   *  button or dialog ever says "Delete undefined". */
  projectLabel = computed(() => {
    const p = this.project();
    return p?.alias || p?.name || 'this project';
  });

  namespaces = signal<Namespace[]>([]);

  clusters = signal<ClusterSummary[]>([]);

  isLoading = signal<boolean>(true);

  errorMessage = signal<string | null>(null);

  showEditModal = signal<boolean>(false);

  editingAlias = signal<string>('');

  saving = signal<boolean>(false);

  showDeleteModal = signal<boolean>(false);

  /** True while DeleteProject runs, so a second click cannot send it twice. */
  isDeleting = signal<boolean>(false);

  /** Separate from errorMessage, which belongs to the page behind the dialog. */
  deleteError = signal<string | null>(null);

  async ngOnInit() {
    const projectId = this.route.snapshot.params['id'];
    await this.loadProject(projectId);
  }

  async loadProject(projectId: string) {
    try {
      this.isLoading.set(true);
      this.errorMessage.set(null);

      const request = create(GetProjectRequestSchema, { projectId });
      const response = await firstValueFrom(this.projectClient.getProject(request));

      if (!response.project) {
        throw new Error('Project not found');
      }

      this.project.set(response.project);
      this.titleService.setTitle('Project overview');

      // Load namespaces and clusters for read-only display
      await Promise.all([this.loadNamespaces(projectId), this.loadClusters()]);
    } catch (error) {
      this.errorMessage.set(
        error instanceof Error
          ? `Failed to load project: ${error.message}`
          : 'Failed to load project',
      );
    } finally {
      this.isLoading.set(false);
    }
  }

  async loadNamespaces(projectId: string) {
    try {
      const request = create(ListProjectNamespacesRequestSchema, { projectId });
      const response = await firstValueFrom(this.namespaceClient.listProjectNamespaces(request));
      this.namespaces.set(response.namespaces);
    } catch (error) {
      this.notificationService.error(
        error instanceof Error
          ? `Failed to load namespaces: ${error.message}`
          : 'Failed to load namespaces',
      );
    }
  }

  async loadClusters() {
    try {
      const request = create(ListClustersRequestSchema, {});
      const response = await firstValueFrom(this.clusterClient.listClusters(request));
      this.clusters.set(response.clusters);
    } catch (error) {
      this.notificationService.error(
        error instanceof Error
          ? `Failed to load clusters: ${error.message}`
          : 'Failed to load clusters',
      );
    }
  }

  getClusterName(clusterId: string): string {
    const cluster = this.clusters().find((c) => c.id === clusterId);
    return cluster?.name || clusterId;
  }

  openEditModal() {
    const currentProject = this.project();
    if (!currentProject) return;
    this.editingAlias.set(currentProject.alias || currentProject.name);
    this.showEditModal.set(true);
  }

  async saveEdit(event?: Event) {
    // Enter in the only field submits the form itself and marks the keydown
    // handled, so the keydown that follows is not a second submit.
    if (event?.defaultPrevented) return;
    event?.preventDefault();
    // A repeated Enter or a second click while the first is out.
    if (this.saving()) return;
    const currentProject = this.project();
    const aliasToSave = this.editingAlias();

    if (!aliasToSave.trim() || !currentProject) {
      return;
    }

    this.saving.set(true);
    this.errorMessage.set(null);

    try {
      const request = create(UpdateProjectRequestSchema, {
        projectId: currentProject.id,
        alias: aliasToSave.trim(),
      });
      await firstValueFrom(this.projectClient.updateProject(request));

      this.project.set({
        ...currentProject,
        alias: aliasToSave.trim(),
      });
      this.organizationDataService.updateProjectAlias(currentProject.id, aliasToSave.trim());
      this.showEditModal.set(false);
      this.editingAlias.set('');
    } catch (err) {
      this.showEditModal.set(false);
      this.errorMessage.set(
        err instanceof Error
          ? `Failed to update project alias: ${err.message}`
          : 'Failed to update project alias',
      );
    } finally {
      this.saving.set(false);
    }
  }

  deleteConfirmationInput = signal<string>('');

  /**
   * Set by the delete button. The field is not wrong until you have asked for
   * the deletion: before that it is simply not filled in yet, and a button that
   * sits there dead says nothing about what is missing.
   */
  deleteAttempted = signal(false);

  deleteConfirmationInvalid = computed(() => this.deleteAttempted() && !this.isDeleteConfirmed());

  /**
   * The full slug ("orgname/clustername/projectname") the user must type to confirm deletion.
   * Empty until all parts are known, so a partial slug can never be confirmed.
   */
  deleteConfirmationSlug(): string {
    const orgName = this.organizationDataService.organizations()[0]?.name;
    const currentProject = this.project();
    if (!orgName || !currentProject) return '';
    const clusterName = this.clusters().find((c) => c.id === currentProject.clusterId)?.name;
    if (!clusterName) return '';
    return `${orgName}/${clusterName}/${currentProject.name}`;
  }

  isDeleteConfirmed(): boolean {
    const slug = this.deleteConfirmationSlug();
    return slug !== '' && this.deleteConfirmationInput().trim() === slug;
  }

  onDeleteConfirmationInput(event: Event): void {
    this.deleteConfirmationInput.set((event as CustomEvent<{ value: string }>).detail.value);
  }

  async deleteProject() {
    this.deleteAttempted.set(true);
    const currentProject = this.project();
    if (!currentProject) return;
    if (!this.isDeleteConfirmed() || this.isDeleting()) return;

    this.isDeleting.set(true);
    this.deleteError.set(null);
    try {
      const request = create(DeleteProjectRequestSchema, {
        projectId: currentProject.id,
      });

      await firstValueFrom(this.projectClient.deleteProject(request));

      this.showDeleteModal.set(false);
      this.notificationService.success(`Project '${currentProject.name}' deleted`);

      // Reload project data to update the sidebar. The project is gone by now,
      // so a failed reload is not a failed delete.
      await this.organizationDataService.reloadProjectsAndNamespaces().catch(() => {});

      this.pageNav.goTo('/');
    } catch (err) {
      if (err instanceof ConnectError && err.code === Code.FailedPrecondition) {
        this.showDeleteError('Delete all namespaces in this project before deleting the project.');
      } else {
        // The transport's readableErrors interceptor has already made the
        // message one for the reader, without Connect's "[code]" prefix.
        this.showDeleteError(
          err instanceof Error
            ? `Failed to delete project: ${err.message}`
            : 'Failed to delete project',
        );
      }
    } finally {
      this.isDeleting.set(false);
    }
  }

  /** In the dialog while it is open, as the cluster's delete dialog does. The
   *  dialog can be closed (Escape) while the call runs, and a failure must not
   *  then land in a dialog nobody sees: the page shows it instead. */
  private showDeleteError(message: string): void {
    if (this.showDeleteModal()) {
      this.deleteError.set(message);
    } else {
      this.errorMessage.set(message);
    }
  }

  deleteDialogRef = viewChild<ElementRef<HTMLElement>>('deleteDialog');

  onDeleteModalOpen(): void {
    this.deleteError.set(null);
    this.deleteConfirmationInput.set('');
    this.deleteAttempted.set(false);
    const el = this.deleteDialogRef()?.nativeElement;
    if (el) focusFirstModalInput(el);
  }

  readonly formatDate = formatDateUtil;
}
