import {
  Component,
  inject,
  signal,
  computed,
  OnInit,
  ChangeDetectionStrategy,
  CUSTOM_ELEMENTS_SCHEMA,
} from '@angular/core';
// Pads the empty state's box; loaded with this page rather than up front.
import '@nldd/design-system/container';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { TitleService } from '../title.service';
import { ConfigService } from '../config.service';
import MarketplaceService, {
  type MarketplacePluginSummary,
  type Category,
} from './marketplace.service';
import PluginCardComponent from './plugin-card.component';
import PluginLabelsComponent from './plugin-labels.component';
import { PluginIconComponent } from '../icons';
import connectErrorMessage from '../../connect/error';
import LoadErrorComponent from '../load-error.component';
import DeveloperLinkComponent from '../developer-link.component';

/** The "Other" sidebar entry: the plugins filed under no category. Not a
 *  UUID, so it can never collide with a real category id. */
export const OTHER = 'other';

/** Whether a plugin is in none of the listed categories. An id that is not
 *  listed (a category deleted since) does not count as a category. */
export function isUncategorized(
  plugin: Pick<MarketplacePluginSummary, 'categoryIds'>,
  listed: ReadonlySet<string>,
): boolean {
  return !plugin.categoryIds.some((id) => listed.has(id));
}

/** The categories worth a sidebar entry: those with at least one plugin in
 *  the catalog. An empty one only ever says 0, and drags the hero's count up. */
export function browseCategories(
  categories: Category[],
  plugins: Pick<MarketplacePluginSummary, 'categoryIds'>[],
): Category[] {
  return categories.filter((category) =>
    plugins.some((plugin) => plugin.categoryIds.includes(category.id)),
  );
}

@Component({
  selector: 'app-marketplace-index',
  imports: [
    PluginCardComponent,
    PluginLabelsComponent,
    PluginIconComponent,
    RouterLink,
    DeveloperLinkComponent,
    LoadErrorComponent,
  ],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './index.component.html',
})
export default class MarketplaceIndexComponent implements OnInit {
  private titleService = inject(TitleService);

  // URL of the sibling deployable this page links out to (FUN-20); empty
  // when that area is not deployed, which hides the link.
  protected developerUrl = inject(ConfigService).getConfig().developerUrl ?? '';

  // The demo bundle has no portal URL but does carry the manage routes, so
  // its call to action links internally. Neither means no portal exists in
  // this environment and the whole panel is dropped.
  protected bundledDeveloperArea = inject(ConfigService).hasBundledDeveloperArea();

  private service = inject(MarketplaceService);

  private route = inject(ActivatedRoute);

  plugins = signal<MarketplacePluginSummary[]>([]);

  categories = signal<Category[]>([]);

  isLoading = signal(true);

  errorMessage = signal<string | null>(null);

  // 'all', OTHER or a category id.
  selectedCategory = signal<string>('all');

  protected readonly OTHER = OTHER;

  private listedCategoryIds = computed(
    () => new Set(this.categories().map((category) => category.id)),
  );

  /** The categories the sidebar and the hero show: the non-empty ones. */
  shownCategories = computed(() => browseCategories(this.categories(), this.plugins()));

  /** Whether any plugin is in no category, which earns it an entry: without
   *  one, "All plugins" counts plugins that no category below it does. */
  hasOther = computed(() =>
    this.plugins().some((plugin) => isUncategorized(plugin, this.listedCategoryIds())),
  );

  // Search query, driven by the ?q= URL param set from the top-nav search box.
  searchQuery = signal<string>('');

  constructor() {
    this.route.queryParamMap.pipe(takeUntilDestroyed()).subscribe((params) => {
      this.searchQuery.set(params.get('q') ?? '');
    });
  }

  // True when the user is actively filtering; hides the curated home sections
  // in favour of a flat results grid.
  isFiltering = computed(
    () => this.selectedCategory() !== 'all' || this.searchQuery().trim().length > 0,
  );

  private matchesSearch = (plugin: MarketplacePluginSummary): boolean => {
    const q = this.searchQuery().trim().toLowerCase();
    if (!q) return true;
    return (
      plugin.displayName.toLowerCase().includes(q) ||
      plugin.tagline.toLowerCase().includes(q) ||
      plugin.vendor.toLowerCase().includes(q) ||
      plugin.tags.some((tag) => tag.toLowerCase().includes(q))
    );
  };

  // The search is scoped to the selected category: category and query narrow
  // the list together rather than one replacing the other.
  private matchesFilters = (plugin: MarketplacePluginSummary): boolean => {
    const selected = this.selectedCategory();
    if (selected === OTHER) {
      if (!isUncategorized(plugin, this.listedCategoryIds())) return false;
    } else if (selected !== 'all' && !plugin.categoryIds.includes(selected)) {
      return false;
    }
    return this.matchesSearch(plugin);
  };

  filteredPlugins = computed(() => this.plugins().filter(this.matchesFilters));

  // Search hits across every category, ignoring the sidebar selection. Drives
  // the browse counts and the "search all categories" escape hatch, so a scoped
  // search that comes up empty can still point at where the matches live.
  searchMatches = computed(() => this.plugins().filter(this.matchesSearch));

  // Newest listing first. The catalog carries no curation flag, so publication
  // date is what orders the home page. Listings with no publication date sort
  // last: addedAt is '' for those, which compares below any real ISO date.
  newestPlugins = computed(() =>
    [...this.plugins()].sort((a, b) => b.addedAt.localeCompare(a.addedAt)),
  );

  // The newest listing gets a larger spotlight treatment; the rest fill the grid.
  spotlightPlugin = computed(() => this.newestPlugins()[0] ?? null);

  recentlyAdded = computed(() => this.newestPlugins().slice(1, 7));

  // Three recent plugins shown as floating preview cards in the hero panel.
  heroPlugins = computed(() => this.newestPlugins().slice(0, 3));

  coreCount = computed(
    () => this.plugins().filter((plugin) => plugin.labels.includes('core')).length,
  );

  // Counts track the active search, so the sidebar shows where the hits are
  // rather than a static catalogue total that contradicts the visible results.
  categoryCount(categoryId: string): number {
    if (categoryId === OTHER) {
      const listed = this.listedCategoryIds();
      return this.searchMatches().filter((plugin) => isUncategorized(plugin, listed)).length;
    }
    return this.searchMatches().filter((plugin) => plugin.categoryIds.includes(categoryId)).length;
  }

  // Hits for the current query outside the selected category. Only meaningful
  // when the scoped result set is empty, which is where it is offered.
  widenableMatchCount = computed(() =>
    this.selectedCategory() === 'all' || !this.searchQuery().trim()
      ? 0
      : this.searchMatches().length,
  );

  // Categories are addressed by UUID, so every user-facing mention of the
  // selection has to go through the resolved name.
  selectedCategoryName = computed(() => {
    const selected = this.selectedCategory();
    if (selected === 'all') return 'All plugins';
    if (selected === OTHER) return 'Other';
    return this.categories().find((category) => category.id === selected)?.name ?? selected;
  });

  emptyStateMessage = computed(() => {
    const query = this.searchQuery().trim();
    const category = this.selectedCategoryName();
    if (!query) return `No plugins in ${category} yet.`;
    const outside = this.widenableMatchCount();
    if (outside > 0) {
      return `No plugins in ${category} match “${query}”, but ${outside} elsewhere ${outside === 1 ? 'does' : 'do'}.`;
    }
    return `No plugins match “${query}”. Try a different search term.`;
  });

  // Infra-flavoured icon per category, shown in the browse sidebar.
  private readonly categoryIcons: Record<string, string> = {
    Database: 'cylinder-split',
    Networking: 'centralized-network',
    Observability: 'chart-x-y-axis-line',
    Security: 'shield-check-mark',
  };

  categoryIcon(category: Category): string {
    return this.categoryIcons[category.name] ?? 'puzzle-piece';
  }

  async ngOnInit() {
    this.titleService.setTitle();
    try {
      const [plugins, categories] = await Promise.all([
        this.service.listPlugins(),
        this.service.listCategories(),
      ]);
      this.plugins.set(plugins);
      this.categories.set(categories);
    } catch (error) {
      this.errorMessage.set(connectErrorMessage(error));
    } finally {
      this.isLoading.set(false);
    }
  }

  selectCategory(categoryId: string) {
    this.selectedCategory.set(categoryId);
  }
}
