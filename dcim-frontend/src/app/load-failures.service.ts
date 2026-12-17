import { Injectable, computed, inject, signal } from '@angular/core';
import { ActivatedRouteSnapshot, GuardsCheckEnd, Router, type Route } from '@angular/router';
import { filter } from 'rxjs/operators';

/**
 * The reads that failed on the page you are on. While there is one, an empty
 * list is not a fact: "No racks found" would say the estate is empty when the
 * truth is that nobody could be asked. The shell says so above the page, and
 * the empty states ask `emptyText` what they may claim. Nor is it a fact while
 * a read is still out, which on an API that hangs is a good while.
 *
 * Filled by the transport (see connect/load-failures.ts).
 */
@Injectable({ providedIn: 'root' })
export default class LoadFailuresService {
  private readonly router = inject(Router);

  private readonly failures = signal<ReadonlyMap<string, string>>(new Map());

  private readonly pending = signal(0);

  readonly any = computed(() => this.failures().size > 0);

  /** Whether a read is still out. */
  readonly loading = computed(() => this.pending() > 0);

  /** Whether an empty list may only look empty: a read failed or is still out. */
  readonly unsure = computed(() => this.any() || this.loading());

  /** Why, in a line for the reader. The first one: when the API is down they
   *  all say the same. */
  readonly message = computed<string | null>(() => this.failures().values().next().value ?? null);

  private page: Route | null = null;

  /** Which page the reads are for. One that answers after its page was left
   *  says nothing about the page you are on, so it is not counted. */
  private generation = 0;

  constructor() {
    // Another page reads its own data again, so it starts with a clean slate. A
    // view within the same page does not, and what failed there is still missing.
    // Decided once the guards let the navigation through, before the new page is
    // made: the reads it starts from then on are its own.
    this.router.events
      .pipe(filter((event) => event instanceof GuardsCheckEnd && event.shouldActivate))
      .subscribe((event) => {
        const page = LoadFailuresService.deepest((event as GuardsCheckEnd).state.root);
        if (page === this.page) return;
        this.page = page;
        this.generation += 1;
        this.failures.set(new Map());
        this.pending.set(0);
      });
  }

  /** A read goes out. Every one of them ends in `settled`, however it went,
   *  with the number this gives back. */
  started(): number {
    this.pending.update((count) => count + 1);
    return this.generation;
  }

  settled(generation: number): void {
    if (generation !== this.generation) return;
    this.pending.update((count) => count - 1);
  }

  failed(generation: number, read: string, message: string): void {
    if (generation !== this.generation) return;
    this.failures.update((failures) => new Map(failures).set(read, message));
  }

  succeeded(generation: number, read: string): void {
    if (generation !== this.generation || !this.failures().has(read)) return;
    this.failures.update((failures) => {
      const rest = new Map(failures);
      rest.delete(read);
      return rest;
    });
  }

  /** What an empty list says: that it is empty, unless it may not be. While a
   *  read is out it may still come, also after another one failed. */
  emptyText(text: string): string {
    if (this.loading()) return 'Loading…';
    return this.any() ? 'Could not be loaded' : text;
  }

  private static deepest(route: ActivatedRouteSnapshot): Route | null {
    return route.firstChild ? LoadFailuresService.deepest(route.firstChild) : route.routeConfig;
  }
}
