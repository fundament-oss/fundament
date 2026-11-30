import { TestBed } from '@angular/core/testing';
import ContainerDefaultsSummaryComponent from './container-defaults-summary.component';
import { clusterSummary, NO_DEFAULTS } from './container-defaults';

function render(readOnly: boolean) {
  const fixture = TestBed.createComponent(ContainerDefaultsSummaryComponent);
  fixture.componentRef.setInput('sections', clusterSummary(NO_DEFAULTS));
  fixture.componentRef.setInput('readOnly', readOnly);
  const edits: void[] = [];
  fixture.componentInstance.edit.subscribe(() => edits.push(undefined));
  fixture.detectChanges();
  const host: HTMLElement = fixture.nativeElement;
  const rows = Array.from(host.querySelectorAll<HTMLElement>('nldd-list-item'));
  return { host, rows, edits };
}

describe('ContainerDefaultsSummaryComponent', () => {
  it('opens the editor from a row', () => {
    const { host, rows, edits } = render(false);

    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0].hasAttribute('button')).toBe(true);
    expect(host.querySelector('nldd-icon-cell[icon="edit"]')).not.toBeNull();

    rows[0].click();
    expect(edits.length).toBe(1);
  });

  it('shows plain rows when read-only', () => {
    const { host, rows, edits } = render(true);

    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0].hasAttribute('button')).toBe(false);
    expect(host.querySelector('nldd-icon-cell[icon="edit"]')).toBeNull();

    rows[0].click();
    expect(edits.length).toBe(0);
  });
});
