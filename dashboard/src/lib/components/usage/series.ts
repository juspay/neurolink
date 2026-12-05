/**
 * The ordered chart palette, `--nl-series-1 … 6` in tokens.css, as `var()` references. The component
 * library resolves a series' `color` into SVG `stroke` / `fill` attributes and inline `background:` styles,
 * all of which accept a custom property, so routing the token through the prop keeps every colour in
 * tokens.css. Grey (6) is last by design: it is the "everything else" series.
 */
export const SERIES_COUNT = 6;

export function seriesVar(index: number): string {
  return `var(--nl-series-${(((index % SERIES_COUNT) + SERIES_COUNT) % SERIES_COUNT) + 1})`;
}

/** A stable series index per provider, in first-seen order, so the chart and the table share one legend. */
export function seriesIndexByProvider(providers: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  let next = 0;
  for (const p of providers) {
    if (!(p in out)) {
      out[p] = next++;
    }
  }
  return out;
}
