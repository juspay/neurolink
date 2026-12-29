/**
 * The speaker's likely languages (`languagePreferences`): a map of language
 * code → weight in (0, 1]. Preferences raise a language's odds and never
 * forbid one. This module holds the three things the SDK does with them:
 * choose among an engine's language scores, name the prior for an engine
 * that takes one, and write the map for an engine that takes all of it.
 *
 * @module voice/languagePreferences
 */

import type { STTLanguageScore } from "../types/index.js";
import { normalizeLanguageCode } from "./languages.js";

/** Most languages one request carries. */
const MAX_PREFERENCES = 12;
/**
 * The weight of a language the map does not list, as a share of the lightest
 * listed weight: it stays possible, behind every language that was named.
 */
const UNLISTED_SHARE = 0.5;

/** The valid entries, by normalized code, weights clamped to (0, 1], heaviest first (ties in the order given). */
export function normalizeLanguagePreferences(
  preferences: Readonly<Record<string, number>> | undefined,
): Array<{ language: string; weight: number }> {
  const out: Array<{ language: string; weight: number }> = [];
  const seen = new Set<string>();
  for (const [code, weight] of Object.entries(preferences ?? {})) {
    const language = normalizeLanguageCode(code) ?? code.trim().toLowerCase();
    if (
      out.length >= MAX_PREFERENCES ||
      !/^[a-z]{2,3}$/u.test(language) ||
      seen.has(language) ||
      typeof weight !== "number" ||
      !Number.isFinite(weight) ||
      weight <= 0
    ) {
      continue;
    }
    seen.add(language);
    out.push({ language, weight: Math.min(weight, 1) });
  }
  // A stable sort: equal weights keep the caller's order.
  return out.sort((a, b) => b.weight - a.weight);
}

/** The heaviest language, for an engine that takes one language as a prior; `undefined` without a valid entry. */
export function topLanguagePreference(
  preferences: Readonly<Record<string, number>> | undefined,
): string | undefined {
  return normalizeLanguagePreferences(preferences)[0]?.language;
}

/** The valid codes of `languageCandidates` as `en,hi`; `undefined` when none is left. */
export function languageCandidatesField(
  candidates: readonly string[] | undefined,
): string | undefined {
  const codes = (candidates ?? [])
    .map((code) => normalizeLanguageCode(code) ?? code.trim().toLowerCase())
    .filter((code) => /^[a-z]{2,3}$/u.test(code));
  return codes.length > 0 ? [...new Set(codes)].join(",") : undefined;
}

/** `en:1,hi:1,kn:0.8`, for an endpoint that declares `languagePreferences`; `undefined` when nothing valid is left. */
export function languagePreferencesField(
  preferences: Readonly<Record<string, number>> | undefined,
): string | undefined {
  const parts = normalizeLanguagePreferences(preferences).map(
    // Three significant digits: never 0 (a preference never forbids a
    // language), and small weights keep their ratio to one another.
    ({ language, weight }) => `${language}:${Number(weight.toPrecision(3))}`,
  );
  return parts.length > 0 ? parts.join(",") : undefined;
}

/**
 * The language an engine's scores point to once the speaker's preferences
 * are weighed in: each score times its language's weight, highest first.
 * Returns `undefined` (the engine's own verdict stands) when there are no
 * preferences, fewer than two scores, or scores that are not all in [0, 1]:
 * a scale that is not a probability (log-likelihoods, say) cannot be
 * weighted this way.
 */
export function preferredLanguageOf(
  scores: readonly STTLanguageScore[] | undefined,
  preferences: Readonly<Record<string, number>> | undefined,
): { language: string; scores: STTLanguageScore[] } | undefined {
  const listed = normalizeLanguagePreferences(preferences);
  if (listed.length === 0 || !scores || scores.length < 2) {
    return undefined;
  }
  if (
    scores.some((s) => !Number.isFinite(s.score) || s.score < 0 || s.score > 1)
  ) {
    return undefined;
  }
  const weights = new Map(listed.map((p) => [p.language, p.weight]));
  const unlisted = listed[listed.length - 1].weight * UNLISTED_SHARE;
  const weighted = scores
    .map((s, order) => ({
      language: s.language,
      score:
        s.score *
        (weights.get(normalizeLanguageCode(s.language) ?? s.language) ??
          unlisted),
      order,
    }))
    .sort((a, b) => b.score - a.score || a.order - b.order);
  if (weighted[0].score <= 0) {
    return undefined;
  }
  return {
    language: weighted[0].language,
    scores: weighted.map(({ language, score }) => ({ language, score })),
  };
}

/**
 * An engine's result with its language chosen under the call's
 * `languagePreferences`. The same object when there is nothing to weigh, a
 * language is pinned, the engine was sent the preferences and weighed them
 * itself, or the weighted choice is the engine's own. The
 * engine's `languageDetected` verdict is left as it was: preferences settle
 * which language, never how sure the engine was, and its `languageScores`
 * stay on the engine's own scale (later checks compare them against fixed
 * thresholds): only the chosen language changes.
 */
export function applyLanguagePreferences<
  T extends { language?: string; metadata?: Record<string, unknown> },
>(
  result: T,
  options: {
    language?: string;
    languagePreferences?: Readonly<Record<string, number>>;
  },
): T {
  const pinned = options.language?.trim().toLowerCase();
  if (!options.languagePreferences || (pinned && pinned !== "auto")) {
    return result;
  }
  // The server was sent the list and chose with it: weighing its raw scores
  // a second time here could only overturn that choice.
  if (result.metadata?.languagePreferencesApplied === true) {
    return result;
  }
  const raw = result.metadata?.languageScores;
  const scores: STTLanguageScore[] = [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (entry && typeof entry === "object") {
      const { language, score } = entry as Record<string, unknown>;
      if (typeof language === "string" && typeof score === "number") {
        scores.push({ language, score });
      }
    }
  }
  const preferred = preferredLanguageOf(scores, options.languagePreferences);
  if (!preferred || preferred.language === result.language) {
    return result;
  }
  return { ...result, language: preferred.language };
}
