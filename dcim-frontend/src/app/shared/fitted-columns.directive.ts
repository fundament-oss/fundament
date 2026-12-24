import { Directive, ElementRef, OnDestroy, OnInit, effect, inject, input } from '@angular/core';
import { tracksAt, type FittedColumn } from './fitted-columns';

/**
 * Gives an nldd-table the tracks of the columns that fit its width. The cells
 * of a column hide themselves through `hide-below`, bound to the same
 * FittedColumn, against the same width: the table's content box.
 */
@Directive({
  selector: 'nldd-table[appFittedColumns]',
})
export default class FittedColumnsDirective implements OnInit, OnDestroy {
  readonly appFittedColumns = input.required<Record<string, FittedColumn>>();

  private readonly table = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  private width = 0;

  // Set from the observer itself, before the paint, so the tracks and the
  // cells' own container queries change in the same frame.
  private readonly observer = new ResizeObserver(([entry]) => {
    this.width = entry.contentRect.width;
    this.apply(this.appFittedColumns());
  });

  constructor() {
    effect(() => this.apply(this.appFittedColumns()));
  }

  ngOnInit(): void {
    this.observer.observe(this.table);
  }

  ngOnDestroy(): void {
    this.observer.disconnect();
  }

  private apply(columns: Record<string, FittedColumn>): void {
    const tracks = tracksAt(columns, this.width);
    if (this.table.getAttribute('columns') !== tracks) this.table.setAttribute('columns', tracks);
  }
}
