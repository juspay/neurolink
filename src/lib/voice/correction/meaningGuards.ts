/**
 * Checks that a rewrite of a transcript (dictation formatting, meeting
 * clean-up) kept the two things a word-count check cannot see: whether the
 * speaker said "not", and which numbers they said. Both fail closed: when a
 * check cannot tell, the rewrite is refused and the input stands.
 */

/** Words that negate, in the forms `normalWords` produces (apostrophes dropped). */
const NEGATIONS = new Set([
  "not",
  "no",
  "never",
  "nor",
  "neither",
  "none",
  "nothing",
  "nobody",
  "nowhere",
  "cannot",
  "dont",
  "doesnt",
  "didnt",
  "cant",
  "couldnt",
  "wont",
  "wouldnt",
  "shouldnt",
  "isnt",
  "arent",
  "wasnt",
  "werent",
  "havent",
  "hasnt",
  "hadnt",
  "mustnt",
  "neednt",
  "aint",
  "nahi",
  "nahin",
  "nhi",
  "mat",
  "नहीं",
  "नही",
  "मत",
]);

const UNITS: Record<string, number> = {
  zero: 0,
  oh: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
};

const TENS: Record<string, number> = {
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};

const SCALES: Record<string, number> = {
  hundred: 100,
  thousand: 1_000,
  lakh: 100_000,
  lakhs: 100_000,
  million: 1_000_000,
  crore: 10_000_000,
  crores: 10_000_000,
  billion: 1_000_000_000,
};

const ORDINALS: Record<string, number> = {
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  fifth: 5,
  sixth: 6,
  seventh: 7,
  eighth: 8,
  ninth: 9,
  tenth: 10,
};

/** A number written as an ordinal ("1st", "2nd", "3rd", "4th"). */
const ORDINAL_DIGITS = /\b\d+(?:st|nd|rd|th)\b/giu;

/** A list item's marker (`- `, `1. `, `2) `) at the start of a line. */
const LIST_MARKER = /^\s*(?:[-*•]|\d+[.)])\s+/gmu;

function normalWords(text: string): string[] {
  return (
    text
      .normalize("NFC")
      .toLowerCase()
      .replace(/['’]/gu, "")
      .match(/[\p{L}\p{M}]+/gu) ?? []
  );
}

function negationCount(text: string): number {
  return normalWords(text).filter((w) => NEGATIONS.has(w)).length;
}

/** Whether `after` keeps at least as many negations as `before` had. */
export function keepsNegations(before: string, after: string): boolean {
  return negationCount(after) >= negationCount(before);
}

/** Digit runs in `text`, thousands separators removed ("5,000" → "5000"). */
function digitRuns(text: string): string[] {
  return (
    text.replace(/(?<=\d)[,_](?=\d{2,3}\b)/gu, "").match(/\p{Nd}+/gu) ?? []
  ).map((run) => String(Number(run)));
}

function isNumberWord(word: string): boolean {
  return word in UNITS || word in TENS || word in SCALES || word === "and";
}

/** The value of a run of number words ("five thousand two hundred"), or undefined when it does not parse. */
function parseNumberWords(words: readonly string[]): number | undefined {
  let total = 0;
  let current = 0;
  let last: "unit" | "tens" | "scale" | "none" = "none";
  for (const word of words) {
    if (word === "and") {
      continue;
    }
    if (word in UNITS) {
      if (last === "unit") {
        return undefined;
      }
      current += UNITS[word];
      last = "unit";
    } else if (word in TENS) {
      if (last === "unit" || last === "tens") {
        return undefined;
      }
      current += TENS[word];
      last = "tens";
    } else if (word in SCALES) {
      const scale = SCALES[word];
      if (scale === 100) {
        current = (current || 1) * 100;
      } else {
        total += (current || 1) * scale;
        current = 0;
      }
      last = "scale";
    } else {
      return undefined;
    }
  }
  return last === "none" ? undefined : total + current;
}

/**
 * Every number `text` could stand for: its digit runs, each number word,
 * each run of number words read as one number ("five thousand" → 5000), and
 * digits read one by one ("nine eight seven" → 987).
 */
function spokenNumbers(text: string): Set<string> {
  const values = new Set(
    digitRuns(text.replace(/(\d)(?:st|nd|rd|th)\b/giu, "$1")),
  );
  const words = normalWords(text);
  for (const word of words) {
    if (word in ORDINALS) {
      values.add(String(ORDINALS[word]));
    }
  }
  let start = 0;
  while (start < words.length) {
    if (!isNumberWord(words[start]) || words[start] === "and") {
      start++;
      continue;
    }
    let end = start;
    while (end < words.length && isNumberWord(words[end])) {
      end++;
    }
    const run = words.slice(start, end);
    for (let i = 0; i < run.length; i++) {
      for (let j = i + 1; j <= run.length; j++) {
        const part = run.slice(i, j);
        const value = parseNumberWords(part);
        if (value !== undefined) {
          values.add(String(value));
        }
        if (part.every((w) => w in UNITS && UNITS[w] < 10)) {
          values.add(String(Number(part.map((w) => UNITS[w]).join(""))));
        }
        // A year or a time read in pairs: "nineteen ninety" → 1990, "twenty twenty six" → 2026.
        for (let k = 1; k < part.length; k++) {
          const left = parseNumberWords(part.slice(0, k));
          const right = parseNumberWords(part.slice(k));
          if (left !== undefined && right !== undefined && right < 100) {
            values.add(String(left * 100 + right));
          }
        }
      }
    }
    start = end;
  }
  return values;
}

/**
 * Whether the numbers survive: every number written in `before` is still
 * written in `after`, and every number in `after` (a list's own numbering
 * aside) is one `before` said, in digits or in words. "ten milligrams" →
 * "100 milligrams" and "five thousand rupees" → "₹50000" both fail.
 */
export function keepsNumbers(before: string, after: string): boolean {
  const written = digitRuns(after.replace(LIST_MARKER, " "));
  const writtenSet = new Set(written);
  // "2nd", "3rd": counting, which a list's numbering may replace.
  for (const run of digitRuns(before.replace(ORDINAL_DIGITS, " "))) {
    if (!writtenSet.has(run)) {
      return false;
    }
  }
  if (written.length === 0) {
    return true;
  }
  const said = spokenNumbers(before);
  return written.every((run) => said.has(run));
}
