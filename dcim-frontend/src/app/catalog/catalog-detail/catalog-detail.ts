import {
  ChangeDetectionStrategy,
  Component,
  computed,
  CUSTOM_ELEMENTS_SCHEMA,
  effect,
  inject,
  OnInit,
  signal,
  untracked,
  viewChild,
  TemplateRef,
  AfterViewInit,
  OnDestroy,
} from '@angular/core';
import { Title } from '@angular/platform-browser';
import { ActivatedRoute, Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { pageTitle } from '../../shell/page-title';
import {
  Asset,
  AssetStatus,
  CatalogEntry,
  PortDefinition,
  PortCompatibility,
} from '../../inventory/inventory';
import { ASSET_STATUS_TAG_COLOR, ASSET_STATUS_LABEL } from '../../inventory/asset-status';
import CatalogApiService from '../catalog-api.service';
import InventoryApiService from '../../inventory/inventory-api.service';
import connectErrorMessage from '../../../connect/error';
import parseValidationError from '../../../connect/validation';
import type { Asset as ProtoAsset } from '../../../generated/v1/asset_pb';
import categoryIcon from '../../shared/asset-category';
import CatalogNavComponent from '../catalog-nav';
import { CATALOG_PATH, catalogViewTitle, isCatalogView } from '../catalog-views';
import SecondaryNavService from '../../shell/secondary-nav.service';
import OverlayService from '../../shell/overlay.service';
import opensElsewhere from '../../shared/opens-elsewhere';
import LoadFailuresService from '../../load-failures.service';

interface NativeElementRef {
  nativeElement: { value: string; show?: () => void; hide?: () => void };
}

@Component({
  selector: 'app-catalog-detail',
  templateUrl: './catalog-detail.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [CatalogNavComponent],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
})
export default class CatalogDetailComponent implements OnInit, AfterViewInit, OnDestroy {
  protected readonly failures = inject(LoadFailuresService);

  private readonly secondaryNav = inject(SecondaryNavService);

  /** This section's menu, handed to the shell for as long as the page is open. */
  private readonly secondaryNavTemplate = viewChild.required<TemplateRef<unknown>>('secondaryNav');

  ngAfterViewInit(): void {
    this.secondaryNav.set(this.secondaryNavTemplate());
  }

  ngOnDestroy(): void {
    this.secondaryNav.clear(this.secondaryNavTemplate());
  }

  private readonly route = inject(ActivatedRoute);

  private readonly router = inject(Router);

  private readonly title = inject(Title);

  private readonly catalogApi = inject(CatalogApiService);

  /** The product form is the shell's, so this page only asks it to open. */
  private readonly overlays = inject(OverlayService);

  private readonly inventoryApi = inject(InventoryApiService);

  readonly catalogId = computed(() => this.route.snapshot.paramMap.get('id') ?? '');

  readonly entry = signal<CatalogEntry | undefined>(undefined);

  readonly entryLoaded = signal(false);

  /** Raw assets from the API; instances of this entry are derived in `assets`. */
  private readonly rawAssets = signal<ProtoAsset[]>([]);

  readonly assets = computed<Asset[]>(() => {
    const id = this.catalogId();
    const entry = this.entry();
    const catalog = entry ? new Map([[entry.id, entry]]) : new Map<string, CatalogEntry>();
    return this.rawAssets()
      .filter((a) => a.deviceCatalogId === id)
      .map((a) => InventoryApiService.mapAsset(a, catalog));
  });

  readonly deployedCount = computed(
    () => this.assets().filter((a) => a.status === 'deployed').length,
  );

  readonly availableCount = computed(
    () => this.assets().filter((a) => a.status === 'available').length,
  );

  readonly issuesCount = computed(
    () =>
      this.assets().filter((a) => a.status === 'needs-repair' || a.status === 'decommissioned')
        .length,
  );

  // ── Port definitions ───────────────────────────────────────────────────────
  readonly mutablePortDefs = signal<PortDefinition[]>([]);

  readonly mutableCompatibilities = signal<PortCompatibility[]>([]);

  readonly portDefs = computed(() =>
    this.mutablePortDefs().filter((p) => p.catalogEntryId === this.catalogId()),
  );

  readonly compatibilities = computed(() => {
    const pdIds = new Set(this.portDefs().map((p) => p.id));
    return this.mutableCompatibilities().filter((c) => pdIds.has(c.portDefinitionId));
  });

  // ── Port definition CRUD state ────────────────────────────────────────────
  editPortDef = signal<Partial<PortDefinition> | null>(null);

  portType = signal<string>('');

  portDirection = signal<string>('bidir');

  deletePortDef = signal<PortDefinition | null>(null);

  // ── Validation feedback (shared by the port + compatibility forms) ────────────
  readonly invalidFields = signal<Record<string, string>>({});

  readonly formErrorMessage = signal<string | null>(null);

  /** Selectable port-type enum values (proto-aligned keys + display labels). */
  readonly PORT_TYPES: { value: string; label: string }[] = [
    { value: 'network', label: 'Network' },
    { value: 'power_in', label: 'Power in' },
    { value: 'power_out', label: 'Power out' },
    { value: 'slot', label: 'Slot' },
    { value: 'bay', label: 'Bay' },
    { value: 'console', label: 'Console' },
  ];

  portTypeLabel(value: string): string {
    return this.PORT_TYPES.find((t) => t.value === value)?.label ?? value;
  }

  /** Selectable port-direction enum values (proto-aligned keys + labels). */
  readonly PORT_DIRECTIONS: { value: string; label: string }[] = [
    { value: 'bidir', label: 'Bidirectional' },
    { value: 'in', label: 'In' },
    { value: 'out', label: 'Out' },
  ];

  private readonly portSheetEl = viewChild<NativeElementRef>('portSheet');

  private readonly portModalEl = viewChild<NativeElementRef>('portModal');

  private readonly fPortName = viewChild<NativeElementRef>('fPortName');

  private readonly fPortMedia = viewChild<NativeElementRef>('fPortMedia');

  private readonly fPortSpeed = viewChild<NativeElementRef>('fPortSpeed');

  private readonly fPortPower = viewChild<NativeElementRef>('fPortPower');

  // ── Catalog list for compatibility dropdown ────────────────────────────────
  readonly allCatalogEntries = signal<CatalogEntry[]>([]);

  /**
   * Catalog entries selectable in the picker: every entry except this device
   * itself and the ones already marked compatible with the active port.
   */
  readonly availableCompatEntries = computed<CatalogEntry[]>(() => {
    const pdId = this.editPortDef()?.id ?? '';
    const taken = new Set(
      this.mutableCompatibilities()
        .filter((c) => c.portDefinitionId === pdId)
        .map((c) => c.compatibleCatalogEntryId),
    );
    return this.allCatalogEntries().filter((e) => e.id !== this.catalogId() && !taken.has(e.id));
  });

  constructor() {
    // The tab says which one you have open, not just which section.
    effect(() => {
      const name = this.entry()?.model;
      if (name) this.title.setTitle(pageTitle(name));
    });
    // The product form is the shell's now, so this page watches for a write
    // and reads its product again rather than patching it in place.
    effect(() => {
      this.catalogApi.revision();
      untracked(() => this.loadEntry());
    });
    effect(() => {
      const el = this.entryModalEl()?.nativeElement;
      if (this.deleteEntry() !== null) el?.show?.();
      else el?.hide?.();
    });
    effect(() => {
      const el = this.portSheetEl()?.nativeElement;
      if (this.editPortDef() !== null) el?.show?.();
      else el?.hide?.();
    });
    effect(() => {
      const el = this.portModalEl()?.nativeElement;
      if (this.deletePortDef() !== null) el?.show?.();
      else el?.hide?.();
    });
  }

  /**
   * The list this page was opened from, so the way back leads to it and says its
   * name. Read once, while the navigation that brought us here is still in
   * flight; a deep link has no previous page and falls back to everything.
   */
  private readonly cameFrom = ((): string => {
    const previous = this.router.getCurrentNavigation()?.previousNavigation?.finalUrl?.toString();
    return previous && isCatalogView(previous) ? previous : `${CATALOG_PATH}/all`;
  })();

  readonly backText = catalogViewTitle(this.cameFrom);

  /**
   * The back event bubbles out of the shadow root and composes, so the shell's
   * split view hears it too and would navigate to the section on its own. That
   * is a step short of where this button says it goes: the shell knows the
   * section, this page knows which list of it you left.
   */
  goToCatalog(event: Event): void {
    event.stopPropagation();
    this.router.navigateByUrl(this.cameFrom);
  }

  /** Same trade as the list rows: a real link, routed in-app without modifiers. */
  openAsset(event: Event, id: string): void {
    if (opensElsewhere(event)) return;

    event.preventDefault();
    this.router.navigateByUrl(`/inventory/${id}`);
  }

  /** Where an asset of this product stands, or nothing when it is unplaced. */
  readonly assetLocationLine = (asset: Asset): string | null =>
    asset.datacenter || asset.rack
      ? [asset.datacenter, asset.rack].filter(Boolean).join(' · ')
      : null;

  /** The four figures the summary card carried, in one line above the rows. */
  readonly assetSummary = computed(() => {
    const total = this.assets().length;
    if (total === 0) return this.failures.emptyText('No assets of this product yet');
    const parts = [
      `${total} ${total === 1 ? 'asset' : 'assets'}`,
      `${this.deployedCount()} deployed`,
      `${this.availableCount()} available`,
    ];
    if (this.issuesCount() > 0) parts.push(`${this.issuesCount()} with issues`);
    return parts.join(' · ');
  });

  // ── Edit and delete this product ───────────────────────────────────────────

  readonly deleteEntry = signal<CatalogEntry | null>(null);

  private readonly entryModalEl = viewChild<NativeElementRef>('entryModal');

  /** Editing opens the shell's product form on this product. */
  openEditEntry(): void {
    const entry = this.entry();
    if (entry) this.overlays.editProduct(entry);
  }

  /** One value at a time: unpicking the current one leaves it as it was. */
  onPortTypeToggle(value: string, selected: boolean): void {
    if (selected) this.portType.set(value);
  }

  onPortDirectionToggle(value: string, selected: boolean): void {
    if (selected) this.portDirection.set(value);
  }

  openDeleteEntry(): void {
    const entry = this.entry();
    if (entry) this.deleteEntry.set(entry);
  }

  cancelDeleteEntry(): void {
    this.deleteEntry.set(null);
  }

  /** The product is gone, so the page that showed it is too: back to the list. */
  confirmDeleteEntry(): void {
    const target = this.deleteEntry();
    if (!target) return;
    firstValueFrom(this.catalogApi.deleteCatalogEntry(target.id))
      .then(() => {
        this.deleteEntry.set(null);
        this.router.navigateByUrl(this.cameFrom);
      })
      // eslint-disable-next-line no-console
      .catch((err) => console.error(connectErrorMessage(err)));
  }

  /** Reads this product from the API. Called on open and after every write,
   *  wherever that write came from. */
  private loadEntry(): void {
    firstValueFrom(this.catalogApi.getCatalogEntry(this.catalogId()))
      .then((res) => {
        if (res.entry) this.entry.set(CatalogApiService.mapCatalogEntry(res.entry));
      })
      // eslint-disable-next-line no-console
      .catch((err) => console.error(connectErrorMessage(err)))
      .finally(() => this.entryLoaded.set(true));
  }

  ngOnInit(): void {
    firstValueFrom(this.catalogApi.listPortDefinitions(this.catalogId()))
      .then((res) => {
        const portDefs = res.portDefinitions.map((p) => CatalogApiService.mapPortDefinition(p));
        this.mutablePortDefs.set(portDefs);
        // Load each port's existing compatibilities so the "Compatible with"
        // chips render on initial page load, not just after opening the picker.
        return Promise.all(
          portDefs.map((pd) =>
            firstValueFrom(this.catalogApi.listPortCompatibilities(pd.id)).then((compatRes) =>
              compatRes.compatibilities.map((c) => CatalogApiService.mapPortCompatibility(c)),
            ),
          ),
        );
      })
      .then((compatArrays) => this.mutableCompatibilities.set(compatArrays.flat()))
      // eslint-disable-next-line no-console
      .catch((err) => console.error(connectErrorMessage(err)));

    firstValueFrom(
      this.inventoryApi.listAssets({ status: 'all', category: 'all', sortDirection: 'asc' }),
    )
      .then((res) => this.rawAssets.set(res.assets))
      // eslint-disable-next-line no-console
      .catch((err) => console.error(connectErrorMessage(err)));

    // Full catalog, for the port-compatibility picker and name resolution.
    firstValueFrom(this.catalogApi.listCatalog())
      .then((res) =>
        this.allCatalogEntries.set(
          res.entries.map((s) => CatalogApiService.mapCatalogEntry(s.entry!)),
        ),
      )
      // eslint-disable-next-line no-console
      .catch((err) => console.error(connectErrorMessage(err)));
  }

  // ── Port definition actions ────────────────────────────────────────────────

  isFieldInvalid(field: string): boolean {
    return field in this.invalidFields();
  }

  fieldError(field: string): string {
    return this.invalidFields()[field] ?? '';
  }

  private clearErrors(): void {
    this.invalidFields.set({});
    this.formErrorMessage.set(null);
  }

  private handleError(err: unknown): void {
    const { fields, message } = parseValidationError(err);
    this.invalidFields.set(fields);
    this.formErrorMessage.set(message);
  }

  openCreatePortDef(): void {
    this.clearErrors();
    this.editPortDef.set({
      id: '',
      catalogEntryId: this.catalogId(),
      name: '',
      portType: '',
      direction: 'bidir',
    });
    this.portType.set('');
    this.portDirection.set('bidir');
    this.portCompatIds.set([]);
  }

  openEditPortDef(pd: PortDefinition): void {
    this.clearErrors();
    this.editPortDef.set({ ...pd });
    this.portType.set(pd.portType);
    this.portDirection.set(pd.direction ?? 'bidir');
    this.portCompatIds.set(
      this.mutableCompatibilities()
        .filter((c) => c.portDefinitionId === pd.id)
        .map((c) => c.compatibleCatalogEntryId)
        .filter((id) => !!id),
    );
  }

  closePortDefForm(): void {
    this.clearErrors();
    this.editPortDef.set(null);
  }

  savePortDef(): void {
    const form = this.editPortDef();
    if (!form) return;
    this.clearErrors();
    const name = this.fPortName()?.nativeElement.value ?? '';
    const portType = this.portType();
    const direction = this.portDirection();
    const mediaType = this.fPortMedia()?.nativeElement.value ?? '';
    const speedRaw = this.fPortSpeed()?.nativeElement.value;
    const powerRaw = this.fPortPower()?.nativeElement.value;
    const speedGbps = speedRaw ? parseFloat(speedRaw) : undefined;
    const powerWatts = powerRaw ? parseFloat(powerRaw) : undefined;
    const pd: PortDefinition = {
      id: form.id || '',
      catalogEntryId: this.catalogId(),
      name,
      portType,
      direction,
      ordinal: form.ordinal ?? this.portDefs().length,
      ...(mediaType ? { mediaType } : {}),
      ...(speedGbps != null && !Number.isNaN(speedGbps) ? { speedGbps } : {}),
      ...(powerWatts != null && !Number.isNaN(powerWatts) ? { powerWatts } : {}),
    };
    if (form.id) {
      firstValueFrom(this.catalogApi.updatePortDefinition(pd))
        .then(() => this.saveCompatibilities(pd.id))
        .then(() => {
          this.mutablePortDefs.update((list) => list.map((p) => (p.id === form.id ? pd : p)));
          this.editPortDef.set(null);
        })
        .catch((err) => this.handleError(err));
    } else {
      firstValueFrom(this.catalogApi.createPortDefinition(pd))
        .then((res) =>
          this.saveCompatibilities(res.portDefinitionId).then(() => {
            this.mutablePortDefs.update((list) => [...list, { ...pd, id: res.portDefinitionId }]);
            this.editPortDef.set(null);
          }),
        )
        .catch((err) => this.handleError(err));
    }
  }

  openDeletePortDef(pd: PortDefinition): void {
    this.deletePortDef.set(pd);
  }

  cancelDeletePortDef(): void {
    this.deletePortDef.set(null);
  }

  confirmDeletePortDef(): void {
    const target = this.deletePortDef();
    if (!target) return;
    firstValueFrom(this.catalogApi.deletePortDefinition(target.id))
      .then(() => {
        this.mutablePortDefs.update((list) => list.filter((p) => p.id !== target.id));
        this.mutableCompatibilities.update((list) =>
          list.filter((c) => c.portDefinitionId !== target.id),
        );
        this.deletePortDef.set(null);
      })
      // eslint-disable-next-line no-console
      .catch((err) => console.error(connectErrorMessage(err)));
  }

  // ── Port compatibility actions ─────────────────────────────────────────────

  /** What the port being edited already accepts, as it stands on the server. */
  readonly editPortCompatibilities = computed<PortCompatibility[]>(() => {
    const pdId = this.editPortDef()?.id;
    if (!pdId) return [];
    return this.mutableCompatibilities().filter((c) => c.portDefinitionId === pdId);
  });

  /**
   * The products picked in the open form. Seeded when the form opens and only
   * written on save, like every other field: a form you can still cancel should
   * not have changed anything yet. A new port has none, and the compatibilities
   * are created right after the port itself exists.
   */
  readonly portCompatIds = signal<string[]>([]);

  /** Everything the port could accept: the whole catalog except the product the
   *  port belongs to. The token field takes the chosen ones out of the menu by
   *  itself. */
  readonly compatOptions = computed<CatalogEntry[]>(() =>
    this.allCatalogEntries().filter((e) => e.id !== this.catalogId()),
  );

  /** The token field hands back the whole set; the form keeps it until save. */
  onCompatibilitiesChange(values: string[]): void {
    this.portCompatIds.set(values);
  }

  /**
   * Writes the difference between what the form shows and what the server has:
   * a product added is a compatibility created, one taken away is one deleted.
   * Runs after the port is saved, so a new port has an id to point at.
   */
  private saveCompatibilities(pdId: string): Promise<unknown> {
    const before = this.mutableCompatibilities()
      .filter((c) => c.portDefinitionId === pdId)
      .map((c) => c.compatibleCatalogEntryId);
    const after = this.portCompatIds();
    const added = after.filter((id) => id && !before.includes(id));
    const removed = before.filter((id) => id && !after.includes(id));
    if (added.length === 0 && removed.length === 0) return Promise.resolve();

    const writes = [
      ...added.map((entryId) =>
        firstValueFrom(this.catalogApi.createPortCompatibility(pdId, entryId)),
      ),
      ...removed.map((entryId) =>
        firstValueFrom(this.catalogApi.deletePortCompatibility(pdId, entryId)),
      ),
    ];
    return Promise.all(writes).then(() => {
      this.mutableCompatibilities.update((list) => [
        ...list.filter((c) => c.portDefinitionId !== pdId),
        ...after.map((entryId) => ({
          id: `${pdId}:${entryId}`,
          portDefinitionId: pdId,
          compatibleCategory:
            this.allCatalogEntries().find((e) => e.id === entryId)?.category ?? 'Other',
          compatibleCatalogEntryId: entryId,
        })),
      ]);
    });
  }

  /** What a row says under the port name: nothing when the port accepts
   *  anything, otherwise the models it was narrowed to. */
  compatSummary(pdId: string): string {
    const names = this.compatibilitiesForPortDef(pdId).map((c) => this.compatLabel(c));
    return names.length > 0 ? `Compatible with ${names.join(', ')}` : '';
  }

  /** The numbers behind a port, as one line: 25 Gbps · 15 W. */
  readonly portRating = (pd: PortDefinition): string => {
    const parts: string[] = [];
    if (pd.speedGbps !== null && pd.speedGbps !== undefined) parts.push(`${pd.speedGbps} Gbps`);
    if (pd.powerWatts !== null && pd.powerWatts !== undefined) parts.push(`${pd.powerWatts} W`);
    return parts.join(' · ');
  };

  readonly compatibleEntryName = (entryId: string): string =>
    this.allCatalogEntries().find((e) => e.id === entryId)?.model ?? entryId;

  /**
   * Chip label for a compatibility: the specific model when narrowed to one
   * catalog entry, otherwise the whole accepted category (e.g. "Any Server").
   */
  readonly compatLabel = (compat: PortCompatibility): string =>
    compat.compatibleCatalogEntryId
      ? this.compatibleEntryName(compat.compatibleCatalogEntryId)
      : `Any ${compat.compatibleCategory}`;

  compatibilitiesForPortDef(pdId: string): PortCompatibility[] {
    return this.mutableCompatibilities().filter((c) => c.portDefinitionId === pdId);
  }

  readonly specEntries = (specs: Record<string, string>): { key: string; value: string }[] =>
    Object.entries(specs).map(([key, value]) => ({ key, value }));

  readonly categoryIcon = categoryIcon;

  readonly statusLabel = (status: AssetStatus): string => ASSET_STATUS_LABEL[status];

  readonly statusTagColor = (status: AssetStatus): string => ASSET_STATUS_TAG_COLOR[status];
}
