/**
 * Helpers for the sentence pass of a chunked dictation (see
 * `STTSentencePassOptions`): where a sentence ends, the audio of a sentence,
 * and whether a sentence's re-transcription can be trusted over its pieces.
 *
 * The engine's punctuation at a piece's end is never read as a sentence end:
 * a piece ends at a pause, and the full stop the engine writes there is the
 * cut, not the speaker. The decision model reads the text instead.
 */

import type {
  STTCorrectionDeps,
  STTCorrectionOptions,
  STTFormatOptions,
} from "../../types/index.js";
import { withTimeout } from "../../utils/async/withTimeout.js";

const SENTENCE_KEY = "sentence";
const DEFAULT_DECIDE_TIMEOUT_MS = 1500;
const COMPLETE_MIN = 0.6;
/** Silence put between pieces when their audio is joined, in seconds. */
const JOIN_GAP_S = 0.15;
/** A re-transcription with fewer words than this share of the pieces' lost speech. */
const MIN_WORD_SHARE = 0.7;
/** A re-transcription with more words than this multiple of the pieces' looped. */
const MAX_WORD_SHARE = 1.6;

function words(text: string): number {
  return text.split(/\s+/u).filter(Boolean).length;
}

/** The pieces' audio as one clip, a short silence between each two. */
export function joinPieceAudio(
  pieces: readonly Float32Array[],
  sampleRate: number,
): Float32Array {
  const gap = Math.round(JOIN_GAP_S * sampleRate);
  const total =
    pieces.reduce((n, p) => n + p.length, 0) +
    gap * Math.max(0, pieces.length - 1);
  const out = new Float32Array(total);
  let at = 0;
  pieces.forEach((p, i) => {
    if (i > 0) {
      at += gap;
    }
    out.set(p, at);
    at += p.length;
  });
  return out;
}

/**
 * Whether the speaker finished a sentence at the end of `text` (the pieces so
 * far, as the engine heard them); `undefined` when the decision model could
 * not say, which keeps the sentence open.
 */
export async function sentenceEnded(
  text: string,
  format: STTFormatOptions,
  options: Pick<STTCorrectionOptions, "context" | "decideWith"> | undefined,
  decide: STTCorrectionDeps["decide"] | undefined,
  timeoutMs: number = DEFAULT_DECIDE_TIMEOUT_MS,
): Promise<boolean | undefined> {
  if (typeof decide !== "function" || !text.trim()) {
    return undefined;
  }
  const into = format.app ?? `a ${format.target} app`;
  try {
    const result = await withTimeout(
      decide({
        state: {
          transcript: text.slice(-2000),
          context:
            [
              `Live dictation into ${into}, cut at each pause. Punctuation at the end is where the audio was cut, not necessarily the speaker's.`,
              options?.context?.trim(),
            ]
              .filter(Boolean)
              .join(" ") || "Dictation.",
        },
        questions: {
          [SENTENCE_KEY]: {
            type: "choice",
            instructions:
              "The speaker paused here. Is the last sentence finished, or does it go on after the pause?",
            criteria: {
              complete:
                "the last sentence or question is whole: it says everything it set out to say",
              continues:
                "the last sentence stops mid-way: a clause, object, name or question is still to come",
            },
          },
        },
        timeoutMs,
        ...options?.decideWith,
      }),
      timeoutMs,
    );
    const answer = result?.answers?.[SENTENCE_KEY];
    if (!answer || typeof answer !== "object" || Array.isArray(answer)) {
      return undefined;
    }
    const a = answer as { choice?: unknown; probabilities?: unknown };
    if (a.choice !== "complete" && a.choice !== "continues") {
      return undefined;
    }
    const probabilities =
      a.probabilities && typeof a.probabilities === "object"
        ? (a.probabilities as Record<string, unknown>)
        : {};
    const p = probabilities.complete;
    if (typeof p === "number") {
      return p >= COMPLETE_MIN;
    }
    return a.choice === "complete";
  } catch {
    return undefined;
  }
}

/** Whether a sentence's re-transcription keeps the speech its pieces heard. */
export function repassKeepsWords(repass: string, pieces: string): boolean {
  const have = words(pieces);
  const got = words(repass);
  if (got === 0) {
    return false;
  }
  if (have === 0) {
    return true;
  }
  return got >= have * MIN_WORD_SHARE && got <= have * MAX_WORD_SHARE;
}
