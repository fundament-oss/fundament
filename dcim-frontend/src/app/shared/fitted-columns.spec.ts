import { fitColumns, tracksAt } from './fitted-columns';

const columns = fitColumns({
  name: { min: 100, grow: 1 },
  region: { min: 80, rank: 2 },
  nodes: { min: 60, rank: 1 },
});

describe('fitColumns', () => {
  it('hides a column up to the width it needs beside the ones that stay longer', () => {
    expect(columns.name.hideBelow).toBeNull();
    // 100 + 60, one gap of 8 and the row's padding of 24.
    expect(columns.nodes.hideBelow).toBe('191px');
    // 100 + 80 + 60, two gaps and the padding.
    expect(columns.region.hideBelow).toBe('279px');
  });

  it('drops columns of equal rank together', () => {
    const bounds = fitColumns({
      name: { min: 100 },
      min: { min: 50, rank: 1 },
      max: { min: 50, rank: 1 },
    });
    expect(bounds.min.hideBelow).toBe(bounds.max.hideBelow);
  });
});

describe('tracksAt', () => {
  it('keeps the shown columns in their own order', () => {
    expect(tracksAt(columns, 280)).toBe('minmax(100px, 1fr) 80px 60px');
    expect(tracksAt(columns, 279)).toBe('minmax(100px, 1fr) 60px');
    expect(tracksAt(columns, 192)).toBe('minmax(100px, 1fr) 60px');
    expect(tracksAt(columns, 191)).toBe('minmax(100px, 1fr)');
  });
});
