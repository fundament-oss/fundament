import {
  ChangeDetectionStrategy,
  Component,
  CUSTOM_ELEMENTS_SCHEMA,
  computed,
  inject,
  OnInit,
  signal,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { NavigationEnd, Router, RouterOutlet } from '@angular/router';
import { filter } from 'rxjs/operators';
import AuthService, { LOGOUT_NOT_CONFIRMED } from '../auth.service';
import ThemeService from '../theme.service';
import ToastService from '../shared/toast.service';
import SecondaryNavService from './secondary-nav.service';
import OverlayService from './overlay.service';
import LoadFailuresService from '../load-failures.service';
import ProductSheetComponent from '../catalog/product-sheet/product-sheet';
import DatacenterSheetComponent from '../datacenters/datacenter-sheet/datacenter-sheet';
import RackSheetComponent from '../racks/rack-sheet/rack-sheet';
import TaskSheetComponent from '../tasks/task-sheet/task-sheet';
import AssetSheetComponent from '../inventory/asset-sheet/asset-sheet';
import CableSheetComponent from '../patch-mapping/cable-sheet/cable-sheet';
import PlacementSheetComponent from '../racks/placement-sheet/placement-sheet';
import InventoryStatsService from '../inventory/inventory-stats.service';
import CableAttentionService from '../patch-mapping/cable-attention.service';
import DatacenterHealthService from '../datacenters/datacenter-health.service';
import TaskAttentionService from '../tasks/task-attention.service';
import MetalMetricsService from '../bare-metal/metal-metrics.service';
import { machineCounts } from '../bare-metal/metal-derive';
import opensElsewhere from '../shared/opens-elsewhere';
import MainPaneDirective from '../shared/main-pane.directive';
import TaskStatusDialogsComponent from '../task-management/task-status-dialogs/task-status-dialogs';

/**
 * The sections, in the order the sidebar shows them.
 *
 * The icons say what the section holds, not what it is stored as: the catalog is
 * the reference work of what exists, the data centers are buildings, the racks
 * are racks. They used to be a stack of folders, a stack of layers and the
 * database cylinder, which all said "files" about a hall full of hardware.
 *
 * Inventory is a clipboard with a list on it: what you own, counted. Patch
 * mapping draws the cable runs themselves.
 */
const SECTIONS = [
  { text: 'Catalog', icon: 'books', path: '/catalog' },
  { text: 'Inventory', icon: 'inventory-alt', path: '/inventory' },
  { text: 'Data centers', icon: 'buildings', path: '/data-centers' },
  { text: 'Racks', icon: 'rack-servers', path: '/racks' },
  { text: 'Patch mapping', icon: 'network-patch-mapping', path: '/patch-mapping' },
  { text: 'Tasks', icon: 'tasks', path: '/tasks' },
  { text: 'Rounds', icon: 'tools', path: '/rounds' },
  // The estate as metal-stack sees it: partitions, machines and switches,
  // rather than the assets and racks above.
  { text: 'Bare metal', icon: 'servers', path: '/bare-metal' },
  // Not part of the data center: the clusters customers run on it (FUN-23).
  // Last, so the sections about the building stay together.
  { text: 'Platform', icon: 'kubernetes', path: '/platform' },
];

/**
 * What the add button in the bar can make, in the order the sections stand.
 *
 * A form for a new record belongs to nobody: you want it from wherever you are,
 * not only from the page that happens to hold it. So the shell holds them all,
 * and each one asks for the context a page would otherwise have supplied: which
 * data center a rack goes in, which one a cable runs through.
 */
// Each one opens a form before anything is made, so each one says so with an
// ellipsis. A command that needs more from you before it can finish is not the
// same as one that acts on the spot, and the menu is where that difference is
// worth a character.
//
// The label is a label. What each entry opens is named beside it rather than
// matched on the words, which broke the moment those words gained a character.
const CREATE_ACTIONS = [
  { text: 'New product…', opens: 'newProduct' },
  { text: 'New asset…', opens: 'newAsset' },
  { text: 'New data center…', opens: 'newDatacenter' },
  { text: 'New rack…', opens: 'newRack' },
  { text: 'New cable…', opens: 'newCable' },
  { text: 'New task…', opens: 'newTask' },
  // Apart from the six above it: this one does not make a record, it puts one
  // that exists into a rack. Hence a different verb, and the last place.
  { text: 'Add asset to rack…', opens: 'newPlacement' },
] as const satisfies readonly { text: string; opens: keyof OverlayService }[];

type CreateAction = (typeof CREATE_ACTIONS)[number];

/**
 * How deep the stacked (narrow) view is: the sections are the whole screen when
 * nothing is chosen, a section's own menu sits one step in, and what you opened
 * from it one step further.
 */
function depthForPath(url: string): number {
  const path = url.split(/[?#]/)[0];
  if (path === '/') return 0;
  return SECTIONS.some((section) => path === section.path) ? 1 : 2;
}

/** The section a url belongs to, which is the address of depth 1. Anything
 *  outside the sections belongs to none, and '/' is the list of them all. */
function sectionOf(url: string): string {
  const path = url.split(/[?#]/)[0];
  const section = SECTIONS.find(
    (candidate) => path === candidate.path || path.startsWith(`${candidate.path}/`),
  );
  return section?.path ?? '/';
}

// Shell wraps routes that share the navigation; task-management-technician sits outside it, since it has a different layout.
@Component({
  selector: 'app-shell',
  templateUrl: './shell.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    RouterOutlet,
    NgTemplateOutlet,
    MainPaneDirective,
    ProductSheetComponent,
    DatacenterSheetComponent,
    RackSheetComponent,
    TaskSheetComponent,
    AssetSheetComponent,
    CableSheetComponent,
    PlacementSheetComponent,
    TaskStatusDialogsComponent,
  ],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
})
export default class ShellComponent implements OnInit {
  private authService = inject(AuthService);

  protected readonly theme = inject(ThemeService);

  private router = inject(Router);

  private readonly toast = inject(ToastService);

  protected readonly secondaryNav = inject(SecondaryNavService);

  /** The sheets the shell owns, so a form that makes something new outlives the
   *  page it was opened from. */
  protected readonly overlays = inject(OverlayService);

  /** What could not be read for the page below, for the banner above it. */
  protected readonly failures = inject(LoadFailuresService);

  protected readonly reload = () => window.location.reload();

  private readonly stats = inject(InventoryStatsService);

  private readonly metalMetrics = inject(MetalMetricsService);

  protected readonly health = inject(DatacenterHealthService);

  protected readonly taskAttention = inject(TaskAttentionService);

  /**
   * Assets somebody has to do something about: what is broken, and what has
   * been asked for and still has to be ordered. Both are waiting on a person,
   * which is what the badge on the section is for.
   */
  /** How many cables are waiting on somebody, for the badge on Patch mapping. */
  protected readonly cableAttention = inject(CableAttentionService);

  protected readonly attentionCount = computed(() => {
    const s = this.stats.stats();
    return s ? s.needsRepair + s.requested : 0;
  });

  /** Machines metal-stack flags with a critical issue, for the badge on Bare
   *  metal. */
  protected readonly metalAttention = computed(() => {
    const snapshot = this.metalMetrics.snapshot();
    return snapshot ? machineCounts(snapshot.machines).criticalIssues : 0;
  });

  ngOnInit(): void {
    this.stats.refresh();
    this.cableAttention.refresh();
    this.health.refresh();
    this.taskAttention.refresh();
    this.metalMetrics.refresh();
  }

  protected readonly sections = SECTIONS;

  protected readonly createActions = CREATE_ACTIONS;

  /** Opens a create form wherever you are: either here, or in the section it
   *  belongs to, which reads the request off the address when it arrives. */
  create(action: CreateAction): void {
    this.overlays[action.opens]();
  }

  /** Read from the address rather than from routerLinkActive: the links live in
   *  the list item's shadow DOM, where that directive cannot reach them. */
  private readonly currentUrl = signal(this.router.url);

  protected readonly stackDepth = signal(depthForPath(this.router.url));

  /** True while the split view shows one pane at a time. */
  private readonly singleColumn = signal(false);

  readonly userName = computed(() => this.authService.user()?.name ?? '');

  constructor() {
    this.router.events
      .pipe(filter((event): event is NavigationEnd => event instanceof NavigationEnd))
      .subscribe((event) => {
        this.currentUrl.set(event.urlAfterRedirects);
        this.stackDepth.set(depthForPath(event.urlAfterRedirects));
      });
  }

  /**
   * Whether a row in the sections list is the one you are in, and whether that
   * is worth showing. Collapsed to one column the sections list is the whole
   * screen and nothing stands beside it, so marking a row would point at a pane
   * that is not there. Same at depth 0, where the section's menu has been left
   * behind.
   */
  isCurrent(path: string): boolean {
    if (this.singleColumn() || this.stackDepth() < 1) return false;
    const current = this.currentUrl().split(/[?#]/)[0];
    return current === path || current.startsWith(`${path}/`);
  }

  /** Set by the split view when it collapses to one visible pane. */
  onSingleColumnChange(event: Event): void {
    const detail = (event as CustomEvent<{ singleColumn: boolean }>).detail;
    this.singleColumn.set(detail.singleColumn);
  }

  /**
   * Routes a click in-app while the row stays a real `<a href>`, so middle-click
   * and "open in new tab" keep working. Anything with a modifier is left to the
   * browser.
   */
  navigate(event: Event, path: string): void {
    if (opensElsewhere(event)) return;

    event.preventDefault();
    this.router.navigateByUrl(path);
    // Set here too: clicking the section you are already in does not navigate,
    // so no NavigationEnd would arrive to derive the depth from.
    this.stackDepth.set(depthForPath(path));
  }

  /**
   * A back button, bubbled up from the title bar of whichever pane it sits in.
   * Which pane that is decides where you land: back from the page goes to the
   * section's menu, back from that menu to the sections.
   *
   * It navigates rather than counting the stack down a step. The depth is
   * derived from the address everywhere else, so setting it by hand here left
   * the two disagreeing from the first press onward: the outlet went on
   * rendering the page you had just left, and widening the window laid out a
   * depth the address had never heard of.
   */
  onPaneBack(event: Event): void {
    const pane = (event.target as HTMLElement | null)?.closest?.('nldd-split-view-pane');
    const up =
      pane?.getAttribute('slot') === 'secondary-sidebar' ? '/' : sectionOf(this.currentUrl());
    this.router.navigateByUrl(up);
  }

  async handleLogout(): Promise<void> {
    await this.authService.logout().catch(() => this.toast.warning(LOGOUT_NOT_CONFIRMED));
    await this.router.navigate(['/login']);
  }
}
