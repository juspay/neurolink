/**
 * A table's sort order: which column, which way. Clicking a column header
 * sorts by it (numbers biggest first, text A to Z); clicking it again flips
 * the direction. Paged tables send it to the server; short tables sort in
 * place with `sortRows`.
 */
export class TableSort {
  key = $state("");
  order = $state<"asc" | "desc">("desc");

  constructor(key: string, order: "asc" | "desc") {
    this.key = key;
    this.order = order;
  }

  /** Sort by `key`; the same column again flips the direction. */
  toggle(key: string, firstOrder: "asc" | "desc"): void {
    if (this.key === key) {
      this.order = this.order === "asc" ? "desc" : "asc";
    } else {
      this.key = key;
      this.order = firstOrder;
    }
  }
}

/**
 * `rows` ordered by `sort`, using `columns[sort.key]` to read each row's
 * value. Missing values go last whichever the direction; ties keep their
 * original order.
 */
export function sortRows<T>(
  rows: readonly T[],
  sort: TableSort,
  columns: Record<string, (row: T) => string | number | null | undefined>,
): T[] {
  const value = columns[sort.key];
  if (!value) return [...rows];
  const sign = sort.order === "asc" ? 1 : -1;
  return rows
    .map((row, index) => ({ row, index, v: value(row) }))
    .sort((a, b) => {
      const missingA = a.v === null || a.v === undefined || a.v === "";
      const missingB = b.v === null || b.v === undefined || b.v === "";
      if (missingA || missingB)
        return missingA === missingB ? a.index - b.index : missingA ? 1 : -1;
      const order =
        typeof a.v === "number" && typeof b.v === "number"
          ? a.v - b.v
          : String(a.v).localeCompare(String(b.v), undefined, { numeric: true });
      return order === 0 ? a.index - b.index : sign * order;
    })
    .map((entry) => entry.row);
}
