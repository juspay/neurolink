/**
 * The checks of `correction.strictMeaning`: a rewrite may not write a number
 * the speaker did not say, nor put the words in another order. What survives
 * (words, negations, numbers already written) is checked in `format.ts` for
 * every answer; these see what counting words cannot. They fail closed: when
 * they cannot tell, the rewrite is refused and the input stands.
 *
 * @module voice/correction/meaningGuards
 */

import type { STTNumberItem, STTNumbersOfText } from "../../types/index.js";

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

/** A longer run of number words is compared word for word only, so counting aloud costs little. */
const MAX_NUMBER_WORDS = 20;
/** A year or a time read in pairs ("nineteen ninety nine") is no longer than this. */
const MAX_PAIR_WORDS = 6;
/** The parts of an address said aloud: "127 dot 0 dot 0 dot 1 colon 8080". */
const MAX_POINT_PARTS = 6;

/** Whether `word` is one of the table's own: "constructor" is in every object. */
const holds = (table: Record<string, number>, word: string): boolean =>
  Object.prototype.hasOwnProperty.call(table, word);

/**
 * Negating words, as `letterWords` reads them (apostrophes dropped: "don't"
 * → "dont"), in English, Hinglish and Hindi. "do not" written as "don't"
 * keeps its count.
 */
export const NEGATIONS: ReadonlySet<string> = new Set(
  (
    "not no never nor neither none nothing nobody nowhere cannot without " +
    "dont doesnt didnt cant couldnt wont wouldnt shouldnt isnt arent wasnt " +
    "werent havent hasnt hadnt mustnt neednt aint shant " +
    "nahi nahin nahii mat नहीं नही मत न"
  ).split(" "),
);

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

/** Any script's decimal digit as an ASCII one ("२", "٢" → "2"). */
function asciiDigit(digit: string): string {
  const plain = digit.normalize("NFKC");
  // A script's ten digits are consecutive, from a code point ending in 0 or 6.
  const code = plain.codePointAt(0) ?? 0;
  const place = code % 16;
  const startsAtZero = /\p{Nd}/u.test(String.fromCodePoint(code - place));
  return String(startsAtZero ? place : place - 6);
}

/**
 * A number written in digits, whole: its sign, and what follows a point or a
 * colon. A hyphen is a sign only where nothing is written before it: "10-15"
 * and "covid-19" hold none.
 */
const WRITTEN_NUMBER =
  "(?:(?<![\\p{L}\\p{M}\\p{N}).\\]%])-\\p{Sc}?)?" +
  "(?:\\d+(?:[.:]\\d+)*|(?<![\\p{L}\\p{M}\\p{N}.])\\.\\d+)";
const TEXT_ITEM = new RegExp(`(${WRITTEN_NUMBER})|[\\p{L}\\p{M}]+`, "gu");

/**
 * A written number as a value to compare, never rounded: "05" is "5", ".5"
 * is "0.5", and the time "5:30" is "5.30".
 */
function numberKey(written: string): string {
  const [, sign, digits] = /^(-?)\p{Sc}?(.*)$/u.exec(written) ?? ["", "", ""];
  const value = /^\d{1,2}:[0-5]\d$/u.test(digits)
    ? digits.replace(":", ".")
    : digits.replace(/^\./u, "0.");
  return sign + value.replace(/^0+(?=\d)/u, "");
}

function itemsOf(text: string): STTNumberItem[] {
  const plain = text
    .normalize("NFC")
    .toLowerCase()
    .replace(/['’]/gu, "")
    .replace(/\p{Nd}/gu, asciiDigit)
    .replace(/[−–](?=\p{Sc}?\d)/gu, "-")
    // Thousands separators: "5,000" → "5000", "1,00,000" → "100000".
    .replace(/(?<=\d)[,_](?=\d{2,3}\b)/gu, "");
  return [...plain.matchAll(TEXT_ITEM)].map(([word, number]) =>
    number === undefined
      ? { word }
      : { word: numberKey(number), written: true },
  );
}

/** Spoken joiners of one written number: "one point five", "one dot two", "eighty colon eighty". */
const POINTS: ReadonlyMap<string, string> = new Map([
  ["point", "."],
  ["dot", "."],
  ["decimal", "."],
  ["colon", ":"],
]);
const NEGATIVES: ReadonlySet<string> = new Set(["minus", "negative"]);
/** A hyphen said aloud, which may be written as a sign: "head dash five" → "head -5". */
const HYPHENS: ReadonlySet<string> = new Set(["dash", "hyphen"]);

const isAmount = ({ word, written }: STTNumberItem): boolean =>
  written === true ||
  holds(UNITS, word) ||
  holds(TENS, word) ||
  holds(SCALES, word);

const isSign = (word: string): boolean =>
  NEGATIVES.has(word) || HYPHENS.has(word);

/**
 * The runs of amounts in a text with the words that join them. An "and" at
 * either end is left out, and so is an exclaimed "oh".
 */
function numberRuns(items: readonly STTNumberItem[]): STTNumberItem[][] {
  const runs: STTNumberItem[][] = [];
  let run: STTNumberItem[] = [];
  for (const item of [...items, { word: "" }]) {
    const { word } = item;
    if (isAmount(item)) {
      run.push(item);
      continue;
    }
    if (isSign(word) || POINTS.has(word) || (word === "and" && run.length)) {
      // "point five" may be a list's fifth point, "ten minus five" a sum.
      const afterAmount = run.some(isAmount);
      const loose =
        word === "and" ||
        HYPHENS.has(word) ||
        (NEGATIVES.has(word) ? afterAmount : !afterAmount);
      run.push({ word, loose });
      continue;
    }
    while (run.length > 0 && !isAmount(run[run.length - 1])) {
      run.pop();
    }
    if (run.some(({ word: w }) => w !== "oh")) {
      runs.push(run);
    }
    run = [];
  }
  return runs;
}

/** The value of a run ("five thousand two hundred", "5 lakh"), or undefined when it does not parse. */
function parseAmount(run: readonly STTNumberItem[]): number | undefined {
  let total = 0;
  let current = 0;
  let last: "unit" | "tens" | "scale" | "none" = "none";
  for (const { word, written } of run) {
    if (word === "and") {
      continue;
    }
    if (written || holds(UNITS, word)) {
      const value = written ? Number(word) : UNITS[word];
      if (last === "unit" || !(value >= 0)) {
        return undefined;
      }
      current += value;
      last = "unit";
    } else if (holds(TENS, word)) {
      if (last === "unit" || last === "tens") {
        return undefined;
      }
      current += TENS[word];
      last = "tens";
    } else if (holds(SCALES, word)) {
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
  // 2.3 million is 2300000, not 2299999.9999999995.
  const value = Math.round((total + current) * 1000) / 1000;
  return last === "none" || value * 1000 > Number.MAX_SAFE_INTEGER
    ? undefined
    : value;
}

/** Digits said one by one: "nine eight seven" → "987", "oh five" → "05". */
function digitByDigit(run: readonly STTNumberItem[]): string | undefined {
  return run.length > 0 &&
    run.every(({ word }) => holds(UNITS, word) && UNITS[word] < 10)
    ? run.map(({ word }) => UNITS[word]).join("")
    : undefined;
}

/** Every number a run without a point or a sign can be written as, taken whole. */
function plainReadings(run: readonly STTNumberItem[]): string[] {
  if (run.length === 1 && run[0].written) {
    return [run[0].word];
  }
  const readings: string[] = [];
  const value = parseAmount(run);
  if (value !== undefined) {
    readings.push(String(value));
  }
  const digits = digitByDigit(run);
  if (digits !== undefined) {
    readings.push(digits);
  }
  // Read in pairs: "nineteen ninety" → 1990, "five thirty" → 5:30.
  for (let k = 1; k < run.length && run.length <= MAX_PAIR_WORDS; k++) {
    const left = parseAmount(run.slice(0, k));
    const right = parseAmount(run.slice(k));
    if (left === undefined) {
      continue;
    }
    if (right !== undefined && right < 100 && !run.some((w) => w.written)) {
      readings.push(String(left * 100 + right));
    }
    const minutes = digitByDigit(run.slice(k)) ?? String(right);
    if (/^\d\d$/u.test(minutes)) {
      readings.push(`${left}.${minutes}`);
    }
  }
  return readings;
}

/** Every number a run can be written as, taken whole, as `numberKey` values. */
function readingsOf(run: readonly STTNumberItem[]): string[] {
  if (run.length === 0 || run.length > MAX_NUMBER_WORDS) {
    return [];
  }
  const [first, ...rest] = run;
  if (first.word === "and") {
    return readingsOf(rest);
  }
  if (isSign(first.word)) {
    const amounts = readingsOf(rest).filter((r) => !r.startsWith("-"));
    return [...amounts.map((r) => `-${r}`), ...(first.loose ? amounts : [])];
  }
  if (!run.some(({ word }) => POINTS.has(word))) {
    return plainReadings(run).map(numberKey);
  }
  // "one point five million": the scale is of the whole.
  const last = run[run.length - 1];
  if (holds(SCALES, last.word)) {
    return readingsOf(run.slice(0, -1)).flatMap((reading) => {
      const value = parseAmount([{ word: reading, written: true }, last]);
      return value === undefined ? [] : [String(value)];
    });
  }
  let written = [""];
  let part: STTNumberItem[] = [];
  let parts = 0;
  for (const item of [...run, undefined]) {
    const point = item && POINTS.get(item.word);
    if (item && point === undefined) {
      part.push(item);
      continue;
    }
    const isFirst = parts++ === 0;
    if (parts > MAX_POINT_PARTS || (part.length === 0 && !isFirst)) {
      return [];
    }
    const said = part.length === 0 ? [""] : plainReadings(part);
    written = written.flatMap((head) =>
      said.slice(0, 2).map((tail) => `${head}${tail}${point ?? ""}`),
    );
    part = [];
  }
  return [...written.map(numberKey), ...(first.loose ? readingsOf(rest) : [])];
}

/** Every number a text could stand for, in digits or in words, and its words. */
function numbersOf(items: readonly STTNumberItem[]): STTNumbersOfText {
  const values = new Set<string>();
  for (const { word } of items) {
    if (holds(ORDINALS, word)) {
      values.add(String(ORDINALS[word]));
    }
  }
  for (const run of numberRuns(items)) {
    for (const [i, j] of segmentsOf(run)) {
      for (const reading of readingsOf(run.slice(i, j))) {
        values.add(reading);
      }
    }
  }
  return { values, words: ` ${items.map(({ word }) => word).join(" ")} ` };
}

/** Every part of a run up to `MAX_NUMBER_WORDS` long, by where it starts. */
function* segmentsOf(
  run: readonly STTNumberItem[],
): Generator<[number, number]> {
  for (let i = 0; i < run.length; i++) {
    const end = Math.min(run.length, i + MAX_NUMBER_WORDS);
    for (let j = i + 1; j <= end; j++) {
      yield [i, j];
    }
  }
}

/**
 * Whether a run is all there in another text: as one number, in the same
 * words, or as several numbers that leave nothing of it out ("five
 * thousand" is not there in "5").
 */
function isCovered(
  run: readonly STTNumberItem[],
  other: STTNumbersOfText,
): boolean {
  const inWords = (part: readonly STTNumberItem[]): boolean =>
    other.words.includes(` ${part.map(({ word }) => word).join(" ")} `);
  if (inWords(run)) {
    return true;
  }
  const reached = new Set([0]);
  for (const [i, j] of segmentsOf(run)) {
    if (!reached.has(i) || reached.has(j)) {
      continue;
    }
    const part = run.slice(i, j);
    if (
      (part.length === 1 && part[0].loose) ||
      readingsOf(part).some((reading) => other.values.has(reading)) ||
      inWords(part)
    ) {
      reached.add(j);
    }
  }
  return reached.has(run.length);
}

/**
 * Whether every number written in `after` (a list's own numbering aside) is
 * one `before` said, in digits or in words, and none is only a part of what
 * was said. "ten milligrams" → "100 milligrams", "five thousand rupees" →
 * "₹5" and "minus five" → "5" all fail.
 */
export function onlySaidNumbers(before: string, after: string): boolean {
  const written = itemsOf(after.replace(LIST_MARKER, " "));
  const digits = new Set(
    written.flatMap(({ word, written: w }) => (w ? [word] : [])),
  );
  if (digits.size === 0) {
    return true;
  }
  const items = itemsOf(before);
  const said = numbersOf(items);
  if (
    !numberRuns(written)
      .filter((run) => run.some((item) => item.written))
      .every((run) => isCovered(run, said))
  ) {
    return false;
  }
  // The list's own numbering counts here: "one milk, two bread" may become it.
  const kept = numbersOf(itemsOf(after));
  return numberRuns(items).every(
    (run) =>
      isCovered(run, kept) ||
      ![...segmentsOf(run)].some(([i, j]) =>
        readingsOf(run.slice(i, j)).some((r) => digits.has(r.replace("-", ""))),
      ),
  );
}

/**
 * How many words appear in another order: among words written as often as
 * they were said (the nth of one is the nth of the other), those outside the
 * longest run kept in the original order.
 */
export function reorderedWords(
  said: readonly string[],
  written: readonly string[],
  ignored: ReadonlySet<string>,
): number {
  const places = (list: readonly string[]): Map<string, number[]> => {
    const m = new Map<string, number[]>();
    list.forEach((w, i) => m.set(w, [...(m.get(w) ?? []), i]));
    return m;
  };
  const writtenAt = places(written);
  const positions = [...places(said)]
    .filter(
      ([w, at]) => !ignored.has(w) && writtenAt.get(w)?.length === at.length,
    )
    .flatMap(([w, at]) =>
      at.map((from, n) => ({ from, to: writtenAt.get(w)?.[n] ?? 0 })),
    )
    .sort((a, b) => a.from - b.from)
    .map(({ to }) => to);
  // Longest increasing subsequence, patience sorting.
  const tails: number[] = [];
  for (const p of positions) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < p) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    tails[lo] = p;
  }
  return positions.length - tails.length;
}

/** Whether every number `text` holds, in digits or in words, is one `other` holds too. */
function holdsNumbersOf(
  text: readonly STTNumberItem[],
  other: readonly STTNumberItem[],
): boolean {
  const there = numbersOf(other);
  return numberRuns(text).every((run) => isCovered(run, there));
}

/**
 * How often a text negates. A repeat ("no, no") counts once, and the Hindi
 * particle "न" not at all: in Latin letters it is "na", also a filler.
 */
function negationCount(text: string): number {
  const words = normalWords(text);
  return words.filter(
    (word, i) => NEGATIONS.has(word) && word !== "न" && words[i - 1] !== word,
  ).length;
}

/**
 * Whether a corrected line of a transcript still says the same amounts, in
 * the same order, and negates as often. For lines, whose correction may respell a name or write
 * the line in other letters, so the words themselves are not compared.
 */
export function keepsLineMeaning(before: string, after: string): boolean {
  const said = itemsOf(before);
  const written = itemsOf(after);
  const digits = (items: readonly STTNumberItem[]): string[] =>
    items.flatMap((item) => (item.written ? [item.word] : []));
  return (
    holdsNumbersOf(said, written) &&
    holdsNumbersOf(written, said) &&
    reorderedWords(digits(said), digits(written), new Set()) === 0 &&
    negationCount(before) === negationCount(after)
  );
}
