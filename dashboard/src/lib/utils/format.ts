const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const usdFine = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const plain = new Intl.NumberFormat("en-US");

export function formatUsd(value: number, fine = false): string {
  return (fine && value > 0 && value < 0.01 ? usdFine : usd).format(value);
}

/** Intl prints "182.4K"; the dashboard writes thousands as a lowercase k. */
const lowerK = (s: string): string => s.replace(/K$/, "k");

export function formatCount(value: number): string {
  return value >= 10_000 ? lowerK(compact.format(value)) : plain.format(value);
}

export function formatTokens(value: number): string {
  return value === 0 ? "—" : lowerK(compact.format(value));
}

export function formatDuration(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return s ? `${m}m ${s}s` : `${m}m`;
}

export function formatRelative(iso: string | undefined, now = Date.now()): string {
  if (!iso) return "";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "";
  const diff = Math.max(0, now - then);
  const min = Math.round(diff / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  return d === 1 ? "Yesterday" : `${d} days ago`;
}

export function percent(part: number, whole: number): number {
  if (whole <= 0) return 0;
  return Math.min(100, Math.round((part / whole) * 100));
}

export function initials(name: string | undefined, email?: string): string {
  const source = name?.trim() || email || "";
  const parts = source.split(/[\s._@-]+/).filter(Boolean);
  return (
    parts
      .slice(0, 2)
      .map((p) => p[0]?.toUpperCase() ?? "")
      .join("") || "?"
  );
}

export function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

const dateMedium = new Intl.DateTimeFormat("en-US", { dateStyle: "medium" });
const dateTimeShort = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });

/** "Nov 3, 2026"; empty for a missing or unparseable timestamp. */
export function formatDate(iso: string | undefined): string {
  if (!iso) return "";
  const then = new Date(iso);
  return Number.isNaN(then.getTime()) ? "" : dateMedium.format(then);
}

/** "Nov 3, 2026, 2:05 PM"; accepts an ISO string or unix seconds. */
export function formatDateTime(value: string | number | undefined): string {
  if (value === undefined || value === "") return "";
  const then = typeof value === "number" ? new Date(value * 1000) : new Date(value);
  return Number.isNaN(then.getTime()) ? "" : dateTimeShort.format(then);
}

/** "512 B", "3.4 kB", "12 kB", "1.2 MB". */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} kB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
