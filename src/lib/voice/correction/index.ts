/**
 * Transcript correction: dictionary candidates → decision-model guard → LLM
 * rewrite.
 *
 * Every layer fails open and none may lose words. With no decision provider,
 * on a guard timeout or error, the dictionary is applied as is; on a rewrite
 * timeout or error, or a rewrite that drops too many words, the
 * dictionary-applied text is kept. The result's `steps` say which of those
 * happened, so a silently degraded path is still visible to the caller.
 *
 * @module voice/correction
 */

import {
  applyDictionary,
  dictionaryBlock,
  dictionaryVocabulary,
  findDictionaryCandidates,
} from "./dictionary.js";
import { DEFAULT_DECIDE_TIMEOUT_MS, decideCandidates } from "./guard.js";
import {
  composeDictation,
  composeDocument,
  formatDictationText,
  formatTranscript,
  formatTranscriptSafely,
  joinFormatted,
  mergePassReports,
  NO_CREDENTIALS,
} from "./format.js";
import { hasIndicScript } from "../languages.js";
import {
  buildRewriteSystemPrompt,
  buildRewriteUserPrompt,
  isDictation,
  reconcilePairs,
  rewriteLines,
  rewriteTranscript,
  rewriteWanted,
} from "./rewrite.js";
import type {
  STTCorrectionDeps,
  STTCorrectionInput,
  STTCorrectionOptions,
  STTCorrectionOutput,
  STTDecisionRecord,
  STTDictionaryEntry,
  STTFormatInput,
  STTFormatOptions,
} from "../../types/index.js";

export {
  composeDictation,
  composeDocument,
  formatDictationText,
  formatTranscript,
  formatTranscriptSafely,
  joinFormatted,
  mergePassReports,
  NO_CREDENTIALS,
  applyDictionary,
  buildRewriteSystemPrompt,
  buildRewriteUserPrompt,
  decideCandidates,
  dictionaryBlock,
  dictionaryVocabulary,
  findDictionaryCandidates,
  rewriteLines,
  rewriteTranscript,
  rewriteWanted,
};

/** Correction is on when asked for, or by default when a dictionary or a rewrite is configured. */
export function isCorrectionEnabled(
  dictionary: readonly STTDictionaryEntry[] | undefined,
  options: STTCorrectionOptions | undefined,
): boolean {
  if (options?.enabled !== undefined) {
    return options.enabled;
  }
  // A `correction` object of any kind is a request for correction (its
  // transliterate/punctuate settings would be dead otherwise); only
  // `rewrite: false` without a dictionary leaves nothing to do.
  return (
    Boolean(dictionary?.length) ||
    (options !== undefined && options.rewrite !== false)
  );
}

/**
 * Dictation formatting runs when `format` is given and correction is not
 * switched off. It is its own pass: with `rewrite: false` and no dictionary
 * it runs alone, and the transcript's `text` goes through nothing else.
 */
export function isFormatEnabled(
  options: STTCorrectionOptions | undefined,
): boolean {
  return Boolean(options?.format) && options?.enabled !== false;
}

/**
 * Whether the rewrite is left to the formatting pass
 * (`format.replacesRewrite`), whose meaning step fixes spelling, punctuation
 * and fillers in the same call. The rewrite still runs where only it can
 * help: script to romanise, two readings to reconcile, or a caller who asked
 * for it always.
 */
export function rewriteLeftToFormat(
  text: string,
  options: STTCorrectionOptions | undefined,
  signals: { hasSecondOpinion?: boolean; language?: string } = {},
): boolean {
  if (
    !isFormatEnabled(options) ||
    options?.format?.replacesRewrite !== true ||
    options.format.smart === false
  ) {
    return false;
  }
  const { rewrite } = options;
  if (
    rewrite === false ||
    (typeof rewrite === "object" && rewrite.mode === "always")
  ) {
    return false;
  }
  if (signals.hasSecondOpinion || hasIndicScript(text)) {
    return false;
  }
  // Asked without `cleanup`, whose answer would hide a script to romanise.
  return (
    rewriteWanted(
      text,
      { ...options, cleanup: undefined },
      { language: signals.language },
    ).reason !== "romanise"
  );
}

/**
 * The formatting pass's input when it applies the spoken commands before any
 * correction (`profile: "dictation"` with `format.replacesRewrite`), so a
 * rewrite never sees "new line" as words; `undefined` when the text is
 * corrected first. The reading that leads is chosen here, as
 * `correctTranscript` would.
 */
export function commandsFirst(
  input: STTCorrectionInput,
  format: STTFormatOptions | undefined,
  correct: (
    input: STTCorrectionInput,
    deps: STTCorrectionDeps,
  ) => Promise<STTCorrectionOutput>,
  deps: STTCorrectionDeps,
): Pick<STTFormatInput, "text" | "secondOpinion" | "correctBlock"> | undefined {
  const { options } = input;
  if (
    !isDictation(options) ||
    options?.enabled === false ||
    options?.rewrite === false ||
    format?.replacesRewrite !== true
  ) {
    return undefined;
  }
  const second = input.secondOpinion?.trim() ? input.secondOpinion : undefined;
  const secondLeads =
    second !== undefined &&
    (input.languageDetected === false || !input.text.trim());
  return {
    text: secondLeads ? second : input.text,
    ...(second ? { secondOpinion: secondLeads ? input.text : second } : {}),
    correctBlock: (text, { whole, rewrite, secondOpinion }) =>
      correct(
        {
          ...input,
          // Handed over as the engines gave them, so that `correct` lets the
          // second lead again and says which reading is the unsure one.
          ...(secondLeads && secondOpinion
            ? { text: secondOpinion, secondOpinion: text }
            : { text, secondOpinion }),
          ...(rewrite ? {} : { options: { ...options, rewrite: false } }),
          // One block of several is not what was detected as a whole, and its
          // partial text is not the utterance's.
          ...(whole
            ? {}
            : { languageDetected: undefined, onPartial: undefined }),
        },
        deps,
      ),
  };
}

/** Run the guard (or skip it) and apply the dictionary to `text`. */
async function guardAndApply(
  text: string,
  dictionary: readonly STTDictionaryEntry[] | undefined,
  options: STTCorrectionOptions | undefined,
  deps: STTCorrectionDeps,
): Promise<{
  text: string;
  decisions: STTDecisionRecord[];
  step?: string;
  decideMs?: number;
}> {
  const candidates = findDictionaryCandidates(text, dictionary);
  if (candidates.length === 0) {
    return { text, decisions: [] };
  }
  const started = Date.now();
  const decisions =
    options?.guard === "none"
      ? candidates.map(
          (candidate): STTDecisionRecord => ({
            heard: candidate.heard,
            term: candidate.entry.term.trim(),
            choice: "term",
            note: "guard off",
          }),
        )
      : await decideCandidates(text, candidates, deps.decide, {
          context: options?.context,
          timeoutMs: options?.decideTimeoutMs ?? DEFAULT_DECIDE_TIMEOUT_MS,
          ...(options?.decideWith ? { decideWith: options.decideWith } : {}),
          describeTerm: isDictation(options),
        });
  const ms = Date.now() - started;
  const applied = decisions.filter((d) => d.choice === "term").length;
  return {
    text: applyDictionary(text, candidates, decisions),
    decisions,
    step: `dictionary ${applied}/${candidates.length} (${ms} ms)`,
    decideMs: options?.guard === "none" ? undefined : ms,
  };
}

/**
 * Correct one transcript (a whole short recording, or one final utterance
 * when streaming). Never throws on a layer's failure and never returns empty
 * text when either transcript had words.
 *
 * When the primary engine reported a low language score
 * (`languageDetected === false`) and a second opinion exists, the second
 * opinion leads: an Indic engine on English speech produces confident-looking
 * nonsense, and the English-oriented engine's text is the better base. The
 * engine text then goes to the rewrite as the secondary transcript, so
 * Indian-language words it did catch are not lost.
 */
export async function correctTranscript(
  input: STTCorrectionInput,
  deps: STTCorrectionDeps,
): Promise<STTCorrectionOutput> {
  const started = Date.now();
  const { dictionary, options } = input;
  const steps: string[] = [];
  const timings: STTCorrectionOutput["timings"] = {};

  const engineText = input.text ?? "";
  const second = input.secondOpinion?.trim() ? input.secondOpinion : undefined;
  let lead = engineText;
  let secondary = second;
  let secondLed = false;
  if (second && input.languageDetected === false) {
    lead = second;
    secondary = engineText.trim() ? engineText : undefined;
    secondLed = true;
    steps.push("second opinion led (primary unsure)");
  } else if (second && !engineText.trim()) {
    lead = second;
    secondary = undefined;
    secondLed = true;
    steps.push("second opinion led (primary empty)");
  }

  if (!isCorrectionEnabled(dictionary, options) || !lead.trim()) {
    return {
      text: lead,
      decisions: [],
      steps,
      timings: { correctionMs: Date.now() - started },
    };
  }

  const guarded = await guardAndApply(lead, dictionary, options, deps);
  let text = guarded.text;
  if (guarded.step) {
    steps.push(guarded.step);
  }
  if (guarded.decideMs !== undefined) {
    timings.decideMs = guarded.decideMs;
  }

  const want = rewriteWanted(text, options, {
    hasSecondOpinion: !!secondary,
    termsApplied: guarded.decisions.filter((d) => d.choice === "term").length,
    language: input.language,
  });
  if (!want.wanted) {
    if (options?.rewrite !== false) {
      steps.push(`rewrite skipped · ${want.reason}`);
    }
  } else {
    const aligned = reconcilePairs(text, secondary);
    if (aligned) {
      steps.push(
        `aligned two readings · ${Math.round(aligned.englishShare * 100)}% of words heard alike`,
      );
    }
    const outcome = await rewriteTranscript(
      {
        primary: text,
        secondOpinion: secondary,
        ...(aligned ? { pairs: aligned.pairs } : {}),
        dictionary,
        options,
        labels: secondLed
          ? {
              primary: "second engine",
              secondary: "primary engine, unsure of the language",
            }
          : undefined,
        literal: guarded.decisions
          .filter((d) => d.choice === "literal")
          .map((d) => d.heard),
        language: input.language,
        previous: input.previous,
        onPartial: input.onPartial,
      },
      deps.rewrite,
    );
    timings.rewriteMs = outcome.ms;
    switch (outcome.status) {
      case "ok":
        text = outcome.text;
        steps.push(`rewrite ${outcome.ms} ms`);
        break;
      case "timeout":
        steps.push("rewrite timed out · kept text");
        break;
      case "error":
        steps.push(`rewrite failed (${outcome.error ?? "error"}) · kept text`);
        break;
      case "empty":
        steps.push("rewrite returned nothing · kept text");
        break;
      case "dropped":
        steps.push(
          `rewrite dropped ${Math.round((outcome.dropRatio ?? 0) * 100)}% of words · kept text`,
        );
        break;
      case "added":
        steps.push("rewrite added words that were not said · kept text");
        break;
      case "replaced":
        steps.push(
          "rewrite replaced what was said with its own words · kept text",
        );
        break;
    }
  }

  timings.correctionMs = Date.now() - started;
  return {
    text: text.trim() ? text : lead,
    decisions: guarded.decisions,
    steps,
    timings,
  };
}

/**
 * Split a transcript into sentences on terminal punctuation (., !, ?, the
 * danda, an ellipsis), keeping the marks. Text without any mark is one
 * sentence; a split that would leave a fragment under three words glues it
 * to its neighbour so a stray "No." never travels alone.
 */
export function splitSentences(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) {
    return [];
  }
  const parts = trimmed
    .split(/(?<=[.!?\u0964\u0965\u2026]["'\u201D\u2019)\]]*)\s+/u)
    .map((p) => p.trim())
    .filter(Boolean);
  const out: string[] = [];
  for (const part of parts) {
    const words = part.split(/\s+/u).length;
    if (out.length > 0 && words < 3) {
      out[out.length - 1] = `${out[out.length - 1]} ${part}`;
    } else {
      out.push(part);
    }
  }
  return out;
}

/**
 * Correct one final sentence by sentence: each sentence gets its own
 * dictionary pass, its own "does this need the rewrite" decision (an
 * English sentence that is already clean costs nothing; a Devanagari one
 * is romanised) and sentences run three at a time. The joined text has the
 * same sentences in the same order; a sentence whose correction fails keeps
 * its words. `onPartial` receives the whole utterance with the sentences
 * corrected so far, so a caption can update progressively.
 *
 * Falls back to a single whole-text pass when there is one sentence or a
 * second opinion (whole-utterance by nature) to reconcile.
 */
export async function correctTranscriptSentences(
  input: STTCorrectionInput,
  deps: STTCorrectionDeps,
): Promise<STTCorrectionOutput & { sentences: number }> {
  const sentences = splitSentences(input.text ?? "");
  if (sentences.length < 2 || input.secondOpinion?.trim()) {
    const one = await correctTranscript(input, deps);
    return { ...one, sentences: Math.max(1, sentences.length) };
  }
  const started = Date.now();
  const out = [...sentences];
  const results: (STTCorrectionOutput | undefined)[] = sentences.map(
    () => undefined,
  );
  let next = 0;
  const emit = (): void => {
    input.onPartial?.(out.join(" "));
  };
  const worker = async (): Promise<void> => {
    while (next < sentences.length) {
      const index = next++;
      try {
        const res = await correctTranscript(
          {
            ...input,
            text: sentences[index],
            secondOpinion: undefined,
            onPartial: undefined,
          },
          deps,
        );
        results[index] = res;
        out[index] = res.text.trim() ? res.text : sentences[index];
      } catch {
        out[index] = sentences[index];
      }
      emit();
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(3, sentences.length) }, () => worker()),
  );
  const decisions = results.flatMap((r) => r?.decisions ?? []);
  const rewrites = results.filter((r) =>
    r?.steps.some((st) => st.startsWith("rewrite ") && st.endsWith(" ms")),
  ).length;
  const skipped = results.filter((r) =>
    r?.steps.some((st) => st.startsWith("rewrite skipped")),
  ).length;
  const kept = results.filter((r) =>
    r?.steps.some((st) => st.includes("kept text")),
  ).length;
  const steps = [
    `per sentence (${sentences.length})`,
    ...(decisions.length
      ? [
          `dictionary ${decisions.filter((d) => d.choice === "term").length}/${decisions.length}`,
        ]
      : []),
    ...(rewrites ? [`rewrite ${rewrites} sentence(s)`] : []),
    ...(skipped ? [`rewrite skipped ${skipped} sentence(s)`] : []),
    ...(kept ? [`${kept} sentence(s) kept their text`] : []),
  ];
  const sum = (key: "decideMs" | "rewriteMs"): number | undefined => {
    const values = results
      .map((r) => r?.timings[key])
      .filter((v): v is number => typeof v === "number");
    return values.length ? values.reduce((a, b) => a + b, 0) : undefined;
  };
  const decideMs = sum("decideMs");
  const rewriteMs = sum("rewriteMs");
  return {
    text: out.join(" "),
    decisions,
    steps,
    timings: {
      ...(decideMs !== undefined ? { decideMs } : {}),
      ...(rewriteMs !== undefined ? { rewriteMs } : {}),
      correctionMs: Date.now() - started,
    },
    sentences: sentences.length,
  };
}

/**
 * Correct a long transcript line by line (file transcription, diarized
 * turns). With the rewrite on, lines go to the model in numbered batches of
 * 25 and the dictionary travels in the prompt — the model sees each alias in
 * its sentence, which is the context the guard would otherwise supply. With
 * `rewrite: false`, each line with candidates gets its own guard call (up to
 * four at a time) and the dictionary is applied per line. The result always
 * has exactly as many lines as the input.
 */
export async function correctTranscriptLines(
  lines: readonly string[],
  dictionary: readonly STTDictionaryEntry[] | undefined,
  options: STTCorrectionOptions | undefined,
  deps: STTCorrectionDeps,
  language?: string,
): Promise<{
  lines: string[];
  decisions: STTDecisionRecord[];
  steps: string[];
  timings: STTCorrectionOutput["timings"];
}> {
  const started = Date.now();
  if (!isCorrectionEnabled(dictionary, options) || lines.length === 0) {
    return { lines: [...lines], decisions: [], steps: [], timings: {} };
  }

  if (options?.rewrite !== false) {
    const outcome = await rewriteLines(lines, deps.rewrite, {
      dictionary,
      correction: options,
      language,
    });
    const steps = [
      `rewrite ${outcome.batchesOk}/${outcome.batches} batches (${outcome.ms} ms)`,
    ];
    if (outcome.batchesOk < outcome.batches) {
      steps.push(
        `${outcome.batches - outcome.batchesOk} batch(es) failed · kept their lines`,
      );
    }
    if (outcome.linesKept > 0) {
      steps.push(
        `${outcome.linesKept} line(s) dropped words · kept their text`,
      );
    }
    if (outcome.linesRefused > 0) {
      steps.push(
        `${outcome.linesRefused} line(s) changed a number or a negation · kept their text`,
      );
    }
    return {
      lines: outcome.lines,
      decisions: [],
      steps,
      timings: { rewriteMs: outcome.ms, correctionMs: Date.now() - started },
    };
  }

  const out = [...lines];
  // Per line, so the flattened decisions follow line order whatever finishes first.
  const perLine: STTDecisionRecord[][] = lines.map(() => []);
  let candidatesSeen = 0;
  let applied = 0;
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < lines.length) {
      const index = next++;
      const guarded = await guardAndApply(
        lines[index],
        dictionary,
        options,
        deps,
      );
      out[index] = guarded.text;
      perLine[index] = guarded.decisions;
      candidatesSeen += guarded.decisions.length;
      applied += guarded.decisions.filter((d) => d.choice === "term").length;
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(4, lines.length) }, () => worker()),
  );
  const ms = Date.now() - started;
  return {
    lines: out,
    decisions: perLine.flat(),
    steps: candidatesSeen
      ? [`dictionary ${applied}/${candidatesSeen} (${ms} ms)`]
      : [],
    timings: { decideMs: ms, correctionMs: ms },
  };
}
