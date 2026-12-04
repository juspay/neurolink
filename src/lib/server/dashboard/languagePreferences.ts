/**
 * Per-person language preferences for transcription.
 *
 * Everyone starts from one standard order (English, Hindi, then Kannada,
 * Tamil, Telugu, Malayalam). As a person dictates, the speech seconds of each
 * language they are heard in are counted (dictation is their own voice, never
 * someone else's), and a language holding at least 10% of their counted time
 * and 3 minutes in all joins their list at the top weight. Preferences never
 * forbid a language: the engine keeps any language a second detector confirms.
 *
 * `NEUROLINK_STT_PREFERENCES` (read per request, so the dashboard's setting
 * applies at once): `off` (default) sends nothing; `shadow` sends the
 * preferences for the engine to evaluate and log while it answers as without
 * them; `on` applies them and learns. Every path fails open.
 */

import type {
  DashboardMyLanguages,
  ServerSTTLanguageObservation,
  ServerSTTLanguagePreferences,
  ServerSTTPreferenceDecision,
  ServerSTTPreferenceMode,
  ServerSTTPreferenceRequest,
} from "../../types/index.js";
import { logger } from "../../utils/logger.js";
import type { LanguageStatsRepo } from "./store/languageStatsRepo.js";

export const STT_PREFERENCES_ENV = "NEUROLINK_STT_PREFERENCES";

/** The order for anyone without enough history. */
export const STANDARD_LANGUAGE_PREFERENCES: Readonly<Record<string, number>> =
  Object.freeze({ en: 1, hi: 1, kn: 0.8, ta: 0.8, te: 0.8, ml: 0.8 });

/** Weight of a standard language a person's own list does not include. */
const SECONDARY_WEIGHT = 0.8;
const LEARN_MIN_SECONDS = 2.5;
const LEARN_MIN_WORDS = 4;
const LIST_MIN_SHARE = 0.1;
const LIST_MIN_SECONDS = 180;
const LIST_MAX = 4;
const CACHE_MS = 10 * 60 * 1000;
const CACHE_MAX = 2000;
const CODE = /^[a-z]{2,3}$/;

export function sttPreferenceMode(
  env: NodeJS.ProcessEnv = process.env,
): ServerSTTPreferenceMode {
  const value = env[STT_PREFERENCES_ENV]?.trim().toLowerCase();
  return value === "on" || value === "shadow" ? value : "off";
}

/** The learned list from counted seconds: share ≥ 10%, ≥ 3 minutes, most spoken first, at most 4. */
export function learnedLanguages(
  stats: readonly { language: string; seconds: number }[],
): string[] {
  const total = stats.reduce((sum, s) => sum + Math.max(0, s.seconds), 0);
  if (total <= 0) {
    return [];
  }
  return [...stats]
    .filter(
      (s) =>
        CODE.test(s.language) &&
        s.seconds >= LIST_MIN_SECONDS &&
        s.seconds / total >= LIST_MIN_SHARE,
    )
    .sort((a, b) => b.seconds - a.seconds)
    .slice(0, LIST_MAX)
    .map((s) => s.language);
}

/** A person's own languages at the top weight, then the rest of the standard order. */
export function preferencesFor(own: readonly string[]): Record<string, number> {
  const first = [...new Set(own.filter((code) => CODE.test(code)))].slice(0, 7);
  if (first.length === 0) {
    return { ...STANDARD_LANGUAGE_PREFERENCES };
  }
  const out: Record<string, number> = {};
  for (const code of first) {
    out[code] = 1;
  }
  for (const [code, weight] of Object.entries(STANDARD_LANGUAGE_PREFERENCES)) {
    if (!(code in out)) {
      out[code] = Math.min(weight, SECONDARY_WEIGHT);
    }
  }
  return out;
}

function wordCount(text: string): number {
  return text.split(/\s+/u).filter(Boolean).length;
}

export class SttLanguagePreferenceService implements ServerSTTLanguagePreferences {
  private readonly cache = new Map<string, { at: number; learned: string[] }>();

  constructor(
    private readonly stats: LanguageStatsRepo | undefined,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  async resolve(
    request: ServerSTTPreferenceRequest,
  ): Promise<ServerSTTPreferenceDecision | undefined> {
    const mode = sttPreferenceMode(this.env);
    if (mode === "off") {
      return undefined;
    }
    const requested = (request.languages ?? []).filter((c) => CODE.test(c));
    const learned =
      requested.length === 0 && request.userId
        ? await this.learned(request.userId)
        : [];
    return {
      preferences: preferencesFor(requested.length > 0 ? requested : learned),
      shadow: mode === "shadow",
    };
  }

  observe(
    request: ServerSTTPreferenceRequest,
    final: ServerSTTLanguageObservation,
  ): void {
    if (
      !request.ownVoice ||
      !request.userId ||
      !this.stats ||
      sttPreferenceMode(this.env) !== "on"
    ) {
      return;
    }
    const language = final.language?.trim().toLowerCase();
    const seconds = final.speechSeconds ?? final.seconds;
    if (
      !language ||
      !CODE.test(language) ||
      final.languageDetected === false ||
      !(seconds >= LEARN_MIN_SECONDS) ||
      wordCount(final.text) < LEARN_MIN_WORDS
    ) {
      return;
    }
    const userId = request.userId;
    void this.stats
      .add(userId, language, Math.min(seconds, 120), 1)
      .then(() => {
        this.cache.delete(userId);
      })
      .catch((error: unknown) => {
        logger.debug("[stt-preferences] could not count a final", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }

  /** What `GET /api/me/languages` returns. */
  async myLanguages(userId: string): Promise<DashboardMyLanguages> {
    const stats = this.stats ? await this.stats.list(userId) : [];
    const learned = learnedLanguages(stats);
    return { learned, preferences: preferencesFor(learned), stats };
  }

  private async learned(userId: string): Promise<string[]> {
    const hit = this.cache.get(userId);
    if (hit && Date.now() - hit.at < CACHE_MS) {
      return hit.learned;
    }
    if (!this.stats) {
      return [];
    }
    try {
      const learned = learnedLanguages(await this.stats.list(userId));
      if (this.cache.size >= CACHE_MAX) {
        this.cache.clear();
      }
      this.cache.set(userId, { at: Date.now(), learned });
      return learned;
    } catch (error) {
      logger.debug("[stt-preferences] could not read a person's languages", {
        error: error instanceof Error ? error.message : String(error),
      });
      return hit?.learned ?? [];
    }
  }
}
