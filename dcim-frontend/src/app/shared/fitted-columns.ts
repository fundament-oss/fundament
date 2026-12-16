// Table columns that show whenever they fit. nldd-table switches its track list
// at three fixed breakpoints, so beside DCIM's two menus a table of 926px was
// given the columns of a 641px one. Here each column's threshold follows from
// what the columns before it need.

/** nldd-table's own spacing: --semantics-tables-column-gap and, on both sides
 *  of a row, --semantics-tables-row-padding-inline. */
const COLUMN_GAP = 8;
const ROW_PADDING = 2 * 12;

export interface ColumnSpec {
  /** The narrowest this column can be, in pixels. */
  min: number;
  /** Its share of the space left over; without one it stays at `min`. */
  grow?: number;
  /** When it goes as the table narrows: the highest rank first, equal ranks
   *  together. Without a rank it always shows, and the table scrolls. */
  rank?: number;
}

export interface FittedColumn {
  track: string;
  /** The widest table that does not have room for it; null: always shown. */
  hiddenUpTo: number | null;
  /** The same, for `hide-below` on the column's cells. */
  hideBelow: string | null;
}

/** Columns in the order they are shown, each with the width it needs. */
export function fitColumns<K extends string>(
  specs: Record<K, ColumnSpec>,
): Record<K, FittedColumn> {
  const all = Object.values<ColumnSpec>(specs);
  const fit = (spec: ColumnSpec): FittedColumn => {
    const track = spec.grow ? `minmax(${spec.min}px, ${spec.grow}fr)` : `${spec.min}px`;
    const { rank } = spec;
    if (rank === undefined) return { track, hiddenUpTo: null, hideBelow: null };
    const beside = all.filter((other) => (other.rank ?? 0) <= rank);
    const needed =
      beside.reduce((sum, other) => sum + other.min, 0) +
      COLUMN_GAP * (beside.length - 1) +
      ROW_PADDING;
    // hide-below is a max-width query: it hides at the given width too.
    return { track, hiddenUpTo: needed - 1, hideBelow: `${needed - 1}px` };
  };
  return Object.fromEntries(
    Object.entries<ColumnSpec>(specs).map(([name, spec]) => [name, fit(spec)]),
  ) as Record<K, FittedColumn>;
}

/** The track list of a table this wide: one track per column that shows. */
export function tracksAt(columns: Record<string, FittedColumn>, width: number): string {
  return Object.values(columns)
    .filter((column) => column.hiddenUpTo === null || width > column.hiddenUpTo)
    .map((column) => column.track)
    .join(' ');
}
