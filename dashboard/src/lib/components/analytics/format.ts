import type { DashboardAnalyticsMetric, DashboardAnalyticsRange } from "@nl-types";
import { formatCount, formatUsd } from "$lib/utils/format";

/** "+12%" / "−8%" against the previous period, or "" when there is nothing to compare. */
export function formatChange(metric: DashboardAnalyticsMetric | undefined): string {
  if (!metric || metric.change === null) return "";
  const pct = Math.round(metric.change * 100);
  if (pct === 0) return "±0%";
  return pct > 0 ? `+${pct}%` : `−${Math.abs(pct)}%`;
}

/** Whether the change is good news: more is good, except for errors and cost where `lowerIsBetter`. */
export function changeIsGood(
  metric: DashboardAnalyticsMetric | undefined,
  lowerIsBetter = false,
): boolean {
  if (!metric || metric.change === null) return true;
  return lowerIsBetter ? metric.change <= 0 : metric.change >= 0;
}

export function formatMetricCount(metric: DashboardAnalyticsMetric | undefined): string {
  return metric && metric.value !== null ? formatCount(metric.value) : "—";
}

export function formatMetricUsd(metric: DashboardAnalyticsMetric | undefined): string {
  return metric && metric.value !== null ? formatUsd(metric.value, true) : "—";
}

/** A 0..1 share as a percentage with one decimal under 10%. */
export function formatRate(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  const pct = value * 100;
  return `${pct < 10 && pct > 0 ? pct.toFixed(1) : Math.round(pct)}%`;
}

export function formatLatency(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  return ms >= 1000 ? `${(ms / 1000).toFixed(ms >= 10_000 ? 0 : 2)} s` : `${Math.round(ms)} ms`;
}

export function formatMinutes(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined) return "—";
  if (minutes >= 120) return `${(minutes / 60).toFixed(1)} h`;
  return minutes >= 10 ? `${Math.round(minutes)} min` : `${minutes.toFixed(1)} min`;
}

export function previousLabel(range: DashboardAnalyticsRange): string {
  return range === "24h"
    ? "vs previous 24 h"
    : range === "7d"
      ? "vs previous 7 days"
      : "vs previous 30 days";
}

const hourFmt = new Intl.DateTimeFormat("en-US", { hour: "numeric", timeZone: "UTC" });
const dayFmt = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

/** An axis label for a bucket start: "3 PM" for hourly buckets, "Nov 3" for daily ones (UTC). */
export function bucketLabel(iso: string, bucket: "hour" | "day"): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return bucket === "hour" ? hourFmt.format(d) : dayFmt.format(d);
}

/** The first link whose label matches, for a tile that points at one source. */
export function linkMatching<L extends { label: string }>(
  links: readonly L[] | undefined,
  pattern: RegExp,
): L | undefined {
  return links?.find((link) => pattern.test(link.label));
}
