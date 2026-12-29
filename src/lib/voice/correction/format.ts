/**
 * Dictation formatting: the text arrives ready to type into the place it is
 * going. A pass of its own, run on the transcript the ordinary correction
 * produced; it never changes that transcript (`text`), only adds `formatted`.
 *
 * In order:
 *
 * 1. Spoken commands, by rule. "new line", "new paragraph", "bullet point",
 *    "full stop" become formatting in every target; "dot slash", "dash dash",
 *    "pipe", "tilde" become symbols in `code` and `terminal`. This pass is
 *    deterministic, so formatting still happens when no model answers. A
 *    command that is also an ordinary phrase ("the next point is…", "a trial
 *    period") is ambiguous: the decision model is asked, command or literal,
 *    in one request with every ambiguous occurrence; without an answer, one at
 *    the start of a sentence is a command and one mid-sentence stays words.
 * 2. The target's finish, by rule: no line break and no closing full stop in
 *    a terminal, no closing full stop in chat, capitalised blocks elsewhere.
 * 3. Meaning (`format.smart`, on by default): one model call reads what was
 *    said and writes it as it should appear in the destination: numbers,
 *    money, dates, versions, addresses, file names and technical terms in
 *    written form, and the destination's layout (lists for named items,
 *    numbered steps, paragraphs by topic, greeting and sign-off lines in an
 *    email). It is kept only when `composedKeepsMeaning` holds: every word
 *    said survives (alone or merged into a written form) except words a
 *    written form absorbs, few words are new, and spoken symbols survive.
 *    `composeDictation` also serves the whole-dictation `document` pass at
 *    the end of a stream.
 *
 * Command words are consumed on purpose; every other word survives, exactly
 * as in the rest of the correction layer. Every model call goes through the
 * injected `rewrite` and `decide`; nothing here reads the environment or
 * logs transcript text.
 *
 * @module voice/correction/format
 */

import { decisionKey } from "../../utils/decisionAnswers.js";
import { TimeoutError, withTimeout } from "../../utils/async/withTimeout.js";
import { isMissingCredentialError } from "../../utils/credentialPolicy.js";
import type {
  DecisionQuestion,
  STTComposeOutcome,
  STTCorrectionDeps,
  STTCorrectionOptions,
  STTCorrectionOutput,
  STTDictionaryEntry,
  STTDocumentOptions,
  STTFormatAttach,
  STTFormatBlock,
  STTFormatCommand,
  STTFormatCommandSpec,
  STTFormatComposeStyle,
  STTFormatContent,
  STTFormatDecisions,
  STTFormatFinishedBlock,
  STTFormatInput,
  STTFormatLead,
  STTFormatMatch,
  STTFormatOptions,
  STTFormatOutput,
  STTFormatPiece,
  STTFormatToken,
  STTFormatStreamState,
  STTFormatTarget,
  STTFormattedText,
  STTModelCallUsage,
  STTPassReport,
} from "../../types/index.js";
import { dictionaryBlock } from "./dictionary.js";
import { hasIndicScript } from "../languages.js";
import { countWords, isDictation, rewriteMaxTokens } from "./rewrite.js";
import { DEFAULT_DECIDE_TIMEOUT_MS } from "./guard.js";
import { NEGATIONS, onlySaidNumbers, reorderedWords } from "./meaningGuards.js";

const BREAKS: readonly STTFormatCommandSpec[] = [
  ...[
    ["new", "line"],
    ["newline"],
    ["nayi", "line"],
    ["nai", "line"],
    ["नई", "लाइन"],
    ["न्यू", "लाइन"],
  ].map((words) => ({ words, kind: "break" as const, write: "line" })),
  { words: ["next", "line"], kind: "break", write: "line", ambiguous: true },
  ...[
    ["new", "paragraph"],
    ["next", "paragraph"],
    ["naya", "paragraph"],
    ["न्यू", "पैराग्राफ"],
    ["नया", "पैराग्राफ"],
  ].map((words) => ({ words, kind: "break" as const, write: "paragraph" })),
  ...[
    ["bullet", "point"],
    ["new", "bullet"],
    ["next", "bullet"],
    ["बुलेट", "पॉइंट"],
  ].map((words) => ({ words, kind: "break" as const, write: "item" })),
  ...[
    ["bullet"],
    ["next", "point"],
    ["new", "point"],
    ["agla", "point"],
    ["बुलेट"],
    ["नेक्स्ट", "पॉइंट"],
  ].map((words) => ({
    words,
    kind: "break" as const,
    write: "item",
    ambiguous: true,
  })),
];

const PUNCTUATION: readonly STTFormatCommandSpec[] = (
  [
    { words: ["full", "stop"], kind: "punct", write: "." },
    { words: ["फुल", "स्टॉप"], kind: "punct", write: "." },
    { words: ["question", "mark"], kind: "punct", write: "?" },
    { words: ["exclamation", "mark"], kind: "punct", write: "!" },
    { words: ["exclamation", "point"], kind: "punct", write: "!" },
    { words: ["comma"], kind: "punct", write: "," },
    { words: ["कॉमा"], kind: "punct", write: "," },
    { words: ["semicolon"], kind: "punct", write: ";" },
    { words: ["semi", "colon"], kind: "punct", write: ";" },
    { words: ["period"], kind: "punct", write: ".", ambiguous: true },
    { words: ["colon"], kind: "punct", write: ":", ambiguous: true },
  ] satisfies STTFormatCommandSpec[]
).map((spec): STTFormatCommandSpec => ({ ...spec, attach: "left" }));

const symbol = (
  write: string,
  attach: STTFormatAttach,
  ...phrases: string[]
): STTFormatCommandSpec[] =>
  phrases.map((phrase) => ({
    words: phrase.split(" "),
    kind: "symbol" as const,
    write,
    attach,
  }));

/** Spoken symbols for `code` and `terminal`, where nobody says "pipe" meaning plumbing. */
const SYMBOLS: readonly STTFormatCommandSpec[] = [
  ...symbol("../", "right", "dot dot slash"),
  ...symbol("./", "right", "dot slash"),
  ...symbol("..", "none", "dot dot"),
  ...symbol("--", "right", "dash dash", "double dash", "minus minus"),
  ...symbol("-", "right", "dash", "hyphen", "minus"),
  ...symbol("/", "dot", "slash", "forward slash"),
  ...symbol("\\", "dot", "backslash", "back slash"),
  ...symbol("_", "both", "underscore"),
  ...symbol(".", "dot", "dot"),
  ...symbol("~", "right", "tilde"),
  ...symbol("|", "none", "pipe"),
  ...symbol("&&", "none", "double ampersand"),
  ...symbol("&", "none", "ampersand"),
  ...symbol(">", "none", "greater than"),
  ...symbol("<", "none", "less than"),
  ...symbol("=", "none", "equals", "equal sign", "equals sign"),
  // Spaced ("price * quantity"); a following "dot" still binds it ("*.txt").
  ...symbol("*", "none", "star", "asterisk"),
  ...symbol("@", "both", "at sign"),
  ...symbol("#", "right", "hash", "hashtag", "pound sign"),
  ...symbol("$", "right", "dollar sign"),
  ...symbol(":", "left", "colon"),
  ...symbol(";", "left", "semicolon", "semi colon"),
  ...symbol("(", "right", "open paren", "open parenthesis", "left paren"),
  ...symbol(")", "left", "close paren", "close parenthesis", "right paren"),
  ...symbol("[", "right", "open bracket"),
  ...symbol("]", "left", "close bracket"),
  ...symbol("{", "right", "open brace", "open curly"),
  ...symbol("}", "left", "close brace", "close curly"),
  ...symbol("`", "none", "backtick", "back tick"),
];

const SYMBOL_TARGETS: ReadonlySet<STTFormatTarget> = new Set([
  "code",
  "terminal",
]);

/**
 * Spoken symbols that only ever mean the symbol, so they are written even in
 * a message: a prompt to an AI assistant names `user_id`, `./build.sh` and
 * `--force` inside ordinary sentences.
 */
const IDENTIFIER_SYMBOLS: readonly STTFormatCommandSpec[] = SYMBOLS.filter(
  (s) => ["../", "./", "--", "_"].includes(s.write),
);

/**
 * Commands in force, longest phrase first so "dot dot slash" beats "dot".
 * A command gets every spoken symbol in any target; a message gets only the
 * unmistakable ones, and only where code is written.
 */
function commandsFor(
  target: STTFormatTarget,
  content: STTFormatContent,
): STTFormatCommandSpec[] {
  const specs =
    content === "command"
      ? [
          ...BREAKS,
          ...PUNCTUATION.filter((p) => p.write !== ":" && p.write !== ";"),
          ...SYMBOLS,
        ]
      : SYMBOL_TARGETS.has(target)
        ? [...BREAKS, ...PUNCTUATION, ...IDENTIFIER_SYMBOLS]
        : [...BREAKS, ...PUNCTUATION];
  return specs.sort((a, b) => b.words.length - a.words.length);
}

/** Every spoken symbol, longest phrase first, for reading a text's content. */
const SYMBOLS_LONGEST_FIRST: STTFormatCommandSpec[] = [...SYMBOLS].sort(
  (a, b) => b.words.length - a.words.length,
);

/** Every word of a spoken command: with `commands: false` they are only words. */
const COMMAND_WORDS: ReadonlySet<string> = new Set(
  [...BREAKS, ...PUNCTUATION, ...SYMBOLS].flatMap((spec) => spec.words),
);

/** What the app implies when the words do not say: code is written where code goes. */
function defaultContent(target: STTFormatTarget): STTFormatContent {
  return SYMBOL_TARGETS.has(target) ? "command" : "message";
}

/**
 * Programs that, said first, make a line a command. Ordinary English verbs
 * that are also programs ("make", "find", "open", "cat") are left out: "make
 * sure the tests pass" is a sentence.
 */
const SHELL_PROGRAMS = new Set(
  (
    "git gh npm npx pnpm yarn bun deno node nvm python python3 pip pip3 uv poetry cargo rustc go " +
    "cd ls ll pwd mkdir rmdir rm cp mv ln chmod chown sudo su ssh scp rsync curl wget " +
    "docker kubectl k9s helm terraform brew apt yum dnf systemctl journalctl ps htop df du " +
    "tar unzip ping dig nslookup psql mysql sqlite3 aws gcloud az grep rg sed awk jq " +
    "vim nvim nano tmux tsc eslint prettier pytest ollama xargs chown"
  ).split(" "),
);

/** English words that are a whole command when said alone ("clear", "exit"). */
const BARE_COMMANDS = new Set(
  "clear exit history top logout reset whoami uptime make".split(" "),
);

/** Words a sentence is made of and a command line almost never holds, English and Hinglish. */
const FUNCTION_WORDS = new Set(
  (
    "the a an is are was were be been am to of in on at for with from by about and or but so if then " +
    "that this these those it its i we you they he she my our your their me us them can could would " +
    "should will please what why how when where which who not don't do does did have has had just also " +
    "there here hai hain ka ki ke ko mein se kya nahi aur bhi toh ye wo yeh woh karo karna kar ho tha"
  ).split(" "),
);

/** A first word that opens a sentence, a question or a request. */
const MESSAGE_OPENERS = new Set(
  (
    "can could would will should please hey hi hello what why how when where who is are do does did " +
    "let's lets i i'm we you it this that so okay ok also and but thanks thank yes no haan bhai yaar " +
    "kya tell explain help fix check look"
  ).split(" "),
);

/** A word written as code: a flag ("-la", "--force"), a path or a file name ("src/lib", "index.ts"). */
const CODE_TOKEN =
  /^--?\p{L}|\p{L}[./\\]\p{L}|\p{L}[./\\]\p{N}|\p{N}[./\\]\p{L}/u;

/**
 * The content read from the words alone: command signs (a program said
 * first, spoken symbols, flags and paths) against message signs (a question,
 * several sentences, Hindi, a sentence opener, function words). `undefined`
 * when the two are too close to call.
 */
function contentByRule(text: string): {
  content?: STTFormatContent;
  reason: string;
} {
  const tokens = tokenize(text).filter((t) => t.norm);
  if (tokens.length === 0) {
    return { reason: "empty" };
  }
  // An underscore names an identifier, which a prompt mentions as often as
  // a command line does: it is no sign either way.
  const symbols = findCommands(tokens, SYMBOLS_LONGEST_FIRST).filter(
    (m) => m.spec.write !== "_",
  );
  const strongSymbols = symbols.filter((m) => m.spec.words.length > 1).length;
  const codeTokens = tokens.filter((t) => CODE_TOKEN.test(t.raw)).length;
  const programFirst =
    SHELL_PROGRAMS.has(tokens[0].norm) ||
    (tokens.length <= 2 && BARE_COMMANDS.has(tokens[0].norm));
  const commandSigns =
    (programFirst ? 4 : 0) +
    strongSymbols * 2 +
    (symbols.length - strongSymbols) +
    codeTokens * 2;
  if (commandSigns === 0) {
    return { content: "message", reason: "no command signs" };
  }
  const asks = /[?!]/u.test(text);
  const sentences = (text.match(/\p{L}{2,}[.?!]\s+\p{L}/gu) ?? []).length + 1;
  const functionWords = tokens.filter((t) => FUNCTION_WORDS.has(t.norm)).length;
  const messageSigns =
    (asks ? 4 : 0) +
    (sentences >= 2 ? 2 : 0) +
    (hasIndicScript(text) ? 4 : 0) +
    (!programFirst && MESSAGE_OPENERS.has(tokens[0].norm) ? 3 : 0) +
    Math.min(functionWords, 5) +
    (tokens.length >= 15 ? 2 : 0);
  if (messageSigns - commandSigns >= 3) {
    return {
      content: "message",
      reason: asks ? "a question" : "reads as sentences",
    };
  }
  if (commandSigns - messageSigns >= 2) {
    return {
      content: "command",
      reason: programFirst ? `starts with ${tokens[0].norm}` : "spoken symbols",
    };
  }
  return { reason: "unclear" };
}

/** The content a caller fixed, or the words' own, or the app's default. */
function contentFor(
  text: string,
  format: STTFormatOptions,
): { content: STTFormatContent; reason: string; unclear: boolean } {
  if (format.content === "message" || format.content === "command") {
    return { content: format.content, reason: "set by caller", unclear: false };
  }
  const byRule = contentByRule(text);
  return byRule.content
    ? { content: byRule.content, reason: byRule.reason, unclear: false }
    : {
        content: defaultContent(format.target),
        reason: `${byRule.reason} · ${format.target} default`,
        unclear: byRule.reason === "unclear",
      };
}

/**
 * How sure the decision model must be before its answer replaces the app's
 * default: the app is evidence too, so going against it takes more. A
 * mis-heard command ("cube controlled at pods") reads like words.
 */
const CONTENT_DECISION_MIN = 0.7;
const CONTENT_OVERRIDE_MIN = 0.9;

/** The content of a text the rules could not read, asked of the decision model; fails open to the rule's answer. */
async function decideContent(
  text: string,
  byRule: { content: STTFormatContent; reason: string; unclear: boolean },
  format: STTFormatOptions,
  options: STTCorrectionOptions | undefined,
  deps: Pick<STTCorrectionDeps, "decide">,
): Promise<{ content: STTFormatContent; reason: string; asked: boolean }> {
  if (
    !byRule.unclear ||
    options?.guard === "none" ||
    typeof deps.decide !== "function"
  ) {
    return { content: byRule.content, reason: byRule.reason, asked: false };
  }
  const into = format.app ?? `a ${format.target} app`;
  const answers = await decideOnce(
    text,
    {
      [CONTENT_KEY]: {
        type: "choice",
        instructions: `Dictation typed into ${into} (${format.target}). Is it a command to type exactly, or a message written for someone to read?`,
        criteria: {
          command:
            'a shell command, code or a path, typed exactly as it runs ("git push dash dash force", "cd src slash lib", "npm run build")',
          message: `words written for ${(isDictation(options) ? DICTATION_WORDING : STANDARD_WORDING).reader} to read: a request, a question, a note or a prompt ("fix the failing test in the login page", "why is the build so slow"), even when it names a command or a file`,
        },
      },
    },
    format,
    options,
    deps,
  );
  const answer = readChoice(answers?.[CONTENT_KEY]);
  const needed =
    answer?.choice === defaultContent(format.target)
      ? CONTENT_DECISION_MIN
      : CONTENT_OVERRIDE_MIN;
  if (
    answer &&
    (answer.choice === "message" || answer.choice === "command") &&
    (answer.p === undefined || answer.p >= needed)
  ) {
    return {
      content: answer.choice,
      reason: `decision${answer.p !== undefined ? ` ${answer.p.toFixed(2)}` : ""}`,
      asked: true,
    };
  }
  return {
    content: byRule.content,
    reason: answer
      ? `decision unsure${answer.p !== undefined ? ` ${answer.p.toFixed(2)}` : ""} · ${format.target} default`
      : byRule.reason,
    asked: true,
  };
}

/** Key of the question that asks whether an unclear text is a command or a message. */
const CONTENT_KEY = "content_kind";

/** The bullet a target's list items start with. */
export function listMarker(target: STTFormatTarget): string {
  return target === "notes" || target === "code" ? "- " : "• ";
}

const EDGE_PUNCT = /^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu;

/**
 * Two spoken words that, hyphenated, are still a command ("new-line",
 * "dot-slash"). Only these are split: "well-known" keeps its hyphen.
 */
const HYPHENATED_COMMANDS: ReadonlySet<string> = new Set(
  [...BREAKS, ...PUNCTUATION, ...SYMBOLS].flatMap((spec) =>
    spec.words.slice(1).map((word, i) => `${spec.words[i]}-${word}`),
  ),
);

function tokenize(text: string): STTFormatToken[] {
  const tokens: STTFormatToken[] = [];
  for (const raw of text.split(/\s+/u).filter(Boolean)) {
    const hyphenated = /^[\p{L}]+-[\p{L}]+[\p{P}]*$/u.test(raw)
      ? raw.toLowerCase().replace(EDGE_PUNCT, "")
      : undefined;
    const parts =
      hyphenated && HYPHENATED_COMMANDS.has(hyphenated)
        ? raw.split("-")
        : [raw];
    for (const part of parts) {
      tokens.push({
        raw: part,
        norm: part.normalize("NFC").toLowerCase().replace(EDGE_PUNCT, ""),
      });
    }
  }
  return tokens;
}

function findCommands(
  tokens: readonly STTFormatToken[],
  specs: STTFormatCommandSpec[],
): STTFormatMatch[] {
  const matches: STTFormatMatch[] = [];
  let i = 0;
  while (i < tokens.length) {
    const spec = specs.find(
      (s) =>
        i + s.words.length <= tokens.length &&
        s.words.every((w, k) => tokens[i + k].norm === w),
    );
    if (spec) {
      matches.push({
        start: i,
        end: i + spec.words.length,
        spec,
        heard: tokens
          .slice(i, i + spec.words.length)
          .map((t) => t.raw.replace(EDGE_PUNCT, ""))
          .join(" "),
      });
      i += spec.words.length;
    } else {
      i++;
    }
  }
  return matches;
}

/** Position rule for an ambiguous command when no decision is available. */
function positionSaysCommand(
  match: STTFormatMatch,
  matches: readonly STTFormatMatch[],
  tokens: readonly STTFormatToken[],
): { command: boolean; reason: string } {
  if (match.spec.kind === "punct") {
    return { command: false, reason: "no decision · kept words" };
  }
  if (match.start === 0) {
    return { command: true, reason: "at start" };
  }
  if (/[.!?:]$/u.test(tokens[match.start - 1]?.raw ?? "")) {
    return { command: true, reason: "at sentence start" };
  }
  const tokenCount = tokens.length;
  const touching = matches.some(
    (m) =>
      m !== match &&
      !m.spec.ambiguous &&
      (m.end === match.start || m.start === match.end),
  );
  if (touching) {
    return { command: true, reason: "next to another command" };
  }
  return {
    command: false,
    reason: match.end === tokenCount ? "at end · kept words" : "mid-sentence",
  };
}

const COMMAND_NAMESPACE = "command";

function commandQuestion(
  match: STTFormatMatch,
  target: STTFormatTarget,
): DecisionQuestion {
  const heard = match.heard;
  // The two readings told apart by what the words do in the sentence; a bare
  // "command or literal?" was measured to lean literal at 0.56–0.63 on clear
  // spoken list markers (Jev, 2026-10-30).
  const criteria =
    match.spec.kind === "break"
      ? match.spec.write === "item"
        ? {
            command: `"${heard}" is a spoken list marker: it introduces the next item of a list ("next point: the budget", "the roadmap review, next point, the hiring plan", "bullet: milk")`,
            literal: `"${heard}" is part of the sentence's grammar, not a marker ("the next point is that we ship", "my next point was about pricing", "a bullet hit the wall")`,
          }
        : {
            command: `"${heard}" asks for a ${match.spec.write === "paragraph" ? "new paragraph" : "line break"} in the text`,
            literal: `"${heard}" is part of what is being said ("the next line of the poem", "read the next line")`,
          }
      : {
          command: `"${heard}" is spoken punctuation: the speaker wants "${match.spec.write}" typed`,
          literal: `"${heard}" is an ordinary word in the sentence ("a trial period", "colon cancer")`,
        };
  return {
    type: "choice",
    instructions: `Dictation typed into a ${target} app. The speech recognizer wrote "${heard}". What does it do here?`,
    criteria,
  };
}

/** A decision below this probability is a coin flip; the position rule decides instead. */
const COMMAND_DECISION_MIN = 0.7;

/** Key of the question that asks whether the text needs the meaning pass at all. */
const GATE_KEY = "format_needed";

/** A gate answer below this probability does not skip the meaning pass. */
const GATE_READY_MIN = 0.7;

/**
 * The gate: does this text need the meaning pass, or is it ready as typed?
 * Asked in the same decision request as the ambiguous commands. For the
 * whole dictation (`scope: "document"`) only layout across utterances counts,
 * since every utterance was already written on its own.
 */
function gateQuestion(
  format: Pick<STTFormatOptions, "target" | "app">,
  clean: boolean,
  scope: "utterance" | "document",
): DecisionQuestion {
  const into = format.app ?? `a ${format.target} app`;
  if (scope === "document") {
    return {
      type: "choice",
      instructions: `A dictation typed into ${into} (${format.target}), utterance by utterance. Does it need laying out as a whole?`,
      criteria: {
        ready:
          "it reads right as typed: no list, steps or counted points spread over several sentences, no paragraphs to split",
        rewrite:
          "several sentences together name items, steps or counted points that belong in one list, or the text needs paragraphs",
      },
    };
  }
  return {
    type: "choice",
    instructions: `Dictation typed into ${into} (${format.target}). Does the transcript need rewriting before it is typed?`,
    criteria: {
      ready:
        "it reads right as typed: spelling and punctuation are correct, there is no list of items or counted points, and no spoken numbers, money, dates, times, web or email addresses, file names or technical terms that need their written form" +
        (clean ? ", and no fillers (um, uh) or repeated words" : ""),
      rewrite:
        "it needs work: it names several items or counts points (a list), has spoken numbers, money, dates, times, web or email addresses, file names or technical terms to write in written form, mis-heard or misspelled words, or missing punctuation" +
        (clean ? ", or fillers and repeated words to remove" : ""),
    },
  };
}

/**
 * One decision request for everything the decision model judges about a
 * text: every ambiguous command (command or literal), and, when `gate` is
 * set, whether the text needs the meaning pass. The position rule settles any
 * command the decision could not answer; an unanswered gate runs the pass.
 */
async function askDecisionModel(
  text: string,
  found: {
    matches: readonly STTFormatMatch[];
    tokens: readonly STTFormatToken[];
  },
  format: STTFormatOptions,
  options: STTCorrectionOptions | undefined,
  deps: Pick<STTCorrectionDeps, "decide">,
  gate: boolean,
): Promise<STTFormatDecisions> {
  const { matches, tokens } = found;
  const verdicts = new Map<
    STTFormatMatch,
    { command: boolean; reason: string }
  >();
  const ambiguous = matches.filter((m) => m.spec.ambiguous);
  if (ambiguous.length === 0 && !gate) {
    return { verdicts };
  }
  let answers: Record<string, unknown> | undefined;
  let asked = false;
  if (options?.guard !== "none" && typeof deps.decide === "function") {
    asked = true;
    const questions: Record<string, DecisionQuestion> = {};
    ambiguous.forEach((m, k) => {
      questions[decisionKey(COMMAND_NAMESPACE, k)] = commandQuestion(
        m,
        format.target,
      );
    });
    if (gate) {
      questions[GATE_KEY] = gateQuestion(
        format,
        options?.cleanup === "clean",
        "utterance",
      );
    }
    answers = await decideOnce(text, questions, format, options, deps);
  }
  ambiguous.forEach((m, k) => {
    const choice = readChoice(answers?.[decisionKey(COMMAND_NAMESPACE, k)]);
    if (
      choice &&
      (choice.choice === "command" || choice.choice === "literal")
    ) {
      const p = choice.p;
      if (p !== undefined && p < COMMAND_DECISION_MIN) {
        const byPosition = positionSaysCommand(m, matches, tokens);
        verdicts.set(m, {
          command: byPosition.command,
          reason: `decision unsure ${p.toFixed(2)} · ${byPosition.reason}`,
        });
      } else {
        verdicts.set(m, {
          command: choice.choice === "command",
          reason: `decision${p !== undefined ? ` ${p.toFixed(2)}` : ""}`,
        });
      }
    } else {
      verdicts.set(m, positionSaysCommand(m, matches, tokens));
    }
  });
  const gateAnswer = gate ? readChoice(answers?.[GATE_KEY]) : undefined;
  if (!gateAnswer) {
    return { verdicts, asked };
  }
  const ready =
    gateAnswer.choice === "ready" &&
    (gateAnswer.p === undefined || gateAnswer.p >= GATE_READY_MIN);
  return {
    verdicts,
    asked,
    ready,
    readyReason: `${gateAnswer.choice}${gateAnswer.p !== undefined ? ` ${gateAnswer.p.toFixed(2)}` : ""}`,
  };
}

/** One decision request, bounded by the guard's timeout; `undefined` on any failure (fail open). */
async function decideOnce(
  text: string,
  questions: Record<string, DecisionQuestion>,
  format: Pick<STTFormatOptions, "target" | "app">,
  options: STTCorrectionOptions | undefined,
  deps: Pick<STTCorrectionDeps, "decide">,
): Promise<Record<string, unknown> | undefined> {
  const timeoutMs =
    options?.decideTimeoutMs && options.decideTimeoutMs > 0
      ? options.decideTimeoutMs
      : DEFAULT_DECIDE_TIMEOUT_MS;
  try {
    const result = await withTimeout(
      deps.decide({
        state: {
          transcript: text.slice(0, 4000),
          context:
            [
              `Dictation typed into ${format.app ?? `a ${format.target} app`}.`,
              options?.context?.trim(),
            ]
              .filter(Boolean)
              .join(" ") || "Dictation.",
        },
        questions,
        timeoutMs,
        ...options?.decideWith,
      }),
      timeoutMs,
    );
    return result?.answers;
  } catch {
    // Fails open, like the dictionary guard.
    return undefined;
  }
}

/** A choice answer's pick and its probability, without trusting the answer's shape. */
function readChoice(
  answer: unknown,
): { choice: string; p?: number } | undefined {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) {
    return undefined;
  }
  const a = answer as { choice?: unknown; probabilities?: unknown };
  if (typeof a.choice !== "string") {
    return undefined;
  }
  const probabilities =
    a.probabilities && typeof a.probabilities === "object"
      ? (a.probabilities as Record<string, unknown>)
      : {};
  const p = probabilities[a.choice];
  return { choice: a.choice, ...(typeof p === "number" ? { p } : {}) };
}

/**
 * Whether a whole dictation needs the document pass, by the decision model;
 * `undefined` when it could not say (the pass then runs).
 */
export async function documentNeedsCompose(
  text: string,
  format: Pick<STTFormatOptions, "target" | "app">,
  options: STTCorrectionOptions | undefined,
  decide: STTCorrectionDeps["decide"] | undefined,
): Promise<{ asked: boolean; needed: boolean; reason?: string }> {
  if (options?.guard === "none" || typeof decide !== "function") {
    return { asked: false, needed: true };
  }
  const answers = await decideOnce(
    text,
    { [GATE_KEY]: gateQuestion(format, false, "document") },
    format,
    options,
    { decide },
  );
  const answer = readChoice(answers?.[GATE_KEY]);
  // Asked even when no answer came (a timeout, an error): the request was
  // made and counts, and without a verdict the pass runs.
  if (!answer) {
    return { asked: true, needed: true };
  }
  const ready =
    answer.choice === "ready" &&
    (answer.p === undefined || answer.p >= GATE_READY_MIN);
  return {
    asked: true,
    needed: !ready,
    reason: `${answer.choice}${answer.p !== undefined ? ` ${answer.p.toFixed(2)}` : ""}`,
  };
}

/**
 * Join pieces with spaces, except where a symbol or a mark attaches. A `dot`
 * symbol (".", "/", "\") always binds the word after it, and binds the word
 * before it only when that word is not the command itself and something
 * follows: "open file dot txt" → "open file.txt", "cat dot env" →
 * "cat .env", "git add dot" → "git add .", "cd slash etc" → "cd /etc".
 */
function joinPieces(pieces: readonly STTFormatPiece[]): string {
  let out = "";
  pieces.forEach((piece, k) => {
    if (k > 0) {
      const prev = pieces[k - 1];
      const glueLeft =
        piece.attach === "left" ||
        piece.attach === "both" ||
        (piece.attach === "dot" &&
          k >= 2 &&
          prev.attach === "none" &&
          pieces[k + 1] !== undefined);
      const glueRight =
        prev.attach === "right" ||
        prev.attach === "both" ||
        prev.attach === "dot";
      if (!glueLeft && !glueRight) {
        out += " ";
      }
      // A spoken mark replaces the one the engine already wrote there
      // ("think? question mark" → "think?", not "think??").
      if (MARK.test(piece.text) && piece.attach === "left") {
        out = out.replace(/[.,!?;:]+$/u, "");
      }
    }
    out += piece.text;
  });
  return out;
}

/** A single punctuation mark, as spoken punctuation writes one. */
const MARK = /^[.,!?;:]$/u;

/** Two breaks in a row ("new paragraph, bullet point") are one: the stronger one. */
function mergeLead(a: STTFormatLead, b: STTFormatLead): STTFormatLead {
  if (a === "item" || b === "item") {
    return "item";
  }
  if (a === "paragraph" || b === "paragraph") {
    return "paragraph";
  }
  return a === "line" || b === "line" ? "line" : "none";
}

/** Spoken commands applied: blocks of text between breaks, and what was done. */
function buildBlocks(
  tokens: readonly STTFormatToken[],
  matches: readonly STTFormatMatch[],
  verdicts: Map<STTFormatMatch, { command: boolean; reason: string }>,
): {
  blocks: STTFormatBlock[];
  commands: STTFormatCommand[];
  trailing?: STTFormatLead;
  /** The trailing item came after a paragraph break. */
  trailingGap?: boolean;
} {
  const blocks: STTFormatBlock[] = [
    { lead: "none", blankBefore: false, pieces: [] },
  ];
  const commands: STTFormatCommand[] = [];
  const at = new Map(matches.map((m) => [m.start, m]));
  let trailing: STTFormatLead | undefined;
  let trailingGap = false;
  let i = 0;
  while (i < tokens.length) {
    const match = at.get(i);
    const verdict = match
      ? match.spec.ambiguous
        ? verdicts.get(match)
        : { command: true, reason: undefined }
      : undefined;
    if (!match || !verdict?.command) {
      if (match) {
        commands.push({
          heard: match.heard,
          wrote: match.heard,
          applied: false,
          ...(verdict?.reason ? { reason: verdict.reason } : {}),
        });
      }
      const end = match ? match.end : i + 1;
      for (let k = i; k < end; k++) {
        blocks[blocks.length - 1].pieces.push({
          text: tokens[k].raw,
          attach: "none",
        });
      }
      i = end;
      continue;
    }
    const { spec } = match;
    if (spec.kind === "break") {
      const lead = spec.write as STTFormatLead;
      const current = blocks[blocks.length - 1];
      if (current.pieces.length === 0) {
        current.blankBefore =
          current.blankBefore ||
          (mergeLead(current.lead, lead) === "item" &&
            (current.lead === "paragraph" || lead === "paragraph"));
        current.lead = mergeLead(current.lead, lead);
      } else {
        blocks.push({ lead, blankBefore: false, pieces: [] });
      }
      commands.push({
        heard: match.heard,
        wrote: lead === "item" ? "list item" : `${lead} break`,
        applied: true,
        ...(verdict.reason ? { reason: verdict.reason } : {}),
      });
    } else {
      blocks[blocks.length - 1].pieces.push({
        text: spec.write,
        attach: spec.attach ?? "none",
        spoken: true,
      });
      commands.push({
        heard: match.heard,
        wrote: spec.write,
        applied: true,
        ...(verdict.reason ? { reason: verdict.reason } : {}),
      });
    }
    i = match.end;
  }
  const last = blocks[blocks.length - 1];
  if (last.pieces.length === 0 && (blocks.length > 1 || last.lead !== "none")) {
    // A break at the very end belongs to whatever is said next, with the
    // paragraph gap before it when there was one.
    trailing = last.lead;
    if (trailing === "item" && last.blankBefore) {
      trailingGap = true;
    }
    if (blocks.length > 1) {
      blocks.pop();
    }
  }
  return {
    blocks,
    commands,
    ...(trailing ? { trailing } : {}),
    ...(trailingGap ? { trailingGap } : {}),
  };
}

/** Characters of the spoken symbols in a text, sorted: the rewrite must keep exactly these. */
function symbolSignature(text: string): string {
  // A dot standing alone is an argument ("git add ."), not punctuation: it
  // counts as a symbol of its own, while sentence full stops do not.
  const standalone = (text.match(/(?:^|\s)\.+(?=\s|$)/gu) ?? []).map((m) =>
    "\u2219".repeat(m.trim().length),
  );
  // \p{M}: an Indic vowel sign or virama is part of a letter, not a symbol.
  return [
    ...text.replace(/[\p{L}\p{M}\p{N}\s.,!?'"’“”]/gu, ""),
    ...standalone.join(""),
  ]
    .sort()
    .join("");
}

/** Whether `after` still holds every spoken symbol of `before` (it may add punctuation of its own). */
function keepsSymbols(before: string, after: string): boolean {
  const have = [...symbolSignature(after)];
  for (const ch of symbolSignature(before)) {
    const at = have.indexOf(ch);
    if (at < 0) {
      return false;
    }
    have.splice(at, 1);
  }
  return true;
}

/** The first letter, when nothing but punctuation and spaces come before it ("2nd" stays "2nd"). */
const UPPER_FIRST = /^([^\p{L}\p{N}]*)(\p{Ll})/u;

/** A question by its first two words: an auxiliary verb, then who it asks about. */
const ASKS =
  /^(?:can|could|would|will|should|shall|is|are|was|were|do|does|did|have|has)\s+(?:you|i|we|it|they|he|she|this|that|there|someone|anyone)\b/iu;

/** A trailing full stop on a word, not a standalone "." argument and not "..". */
const CLOSING_STOP = /([\p{L}\p{N})\]'"])\.$/u;

function finishBlock(
  text: string,
  target: STTFormatTarget,
  content: STTFormatContent,
  /** The block ends in a mark the speaker dictated: it is kept. */
  spokenEnd = false,
): string {
  let out = text.replace(/\s+/gu, " ").trim();
  if (SYMBOL_TARGETS.has(target)) {
    // Shells and editors want straight quotes, in a message too.
    out = out.replace(/[“”]/gu, '"').replace(/[‘’]/gu, "'");
  }
  if (content === "command") {
    if (!out.endsWith("..")) {
      out = out.replace(CLOSING_STOP, "$1");
    }
    {
      // Commands and code start lower case; the engine capitalised the
      // utterance, not the speaker. "README" and "I" stay.
      out = out.replace(
        /^([A-Z])([a-z]+)\b/u,
        (_m, a: string, b: string) => `${a.toLowerCase()}${b}`,
      );
    }
    return out;
  }
  // A comma before a break is a pause the engine wrote down, not text; one
  // the speaker dictated ("comma") stays.
  if (!spokenEnd) {
    out = out.replace(/[,;]+$/u, "");
  }
  // "can you…", "is it…", "do we…" with no closing mark is a question.
  if (ASKS.test(out) && !/[.?!:…)"'`]$/u.test(out)) {
    out = `${out}?`;
  }
  if (target === "chat" && !out.endsWith("..")) {
    out = out.replace(CLOSING_STOP, "$1");
  }
  return out;
}

/**
 * In a command, punctuation an engine attaches to the end of a
 * word ("cd. dot. slash src.") is its sentence guesswork, never something
 * said: the speaker says "dot" or "comma". Marks inside a token ("file.txt",
 * "-la") stay.
 */
function withoutEnginePunctuation(
  text: string,
  content: STTFormatContent,
): string {
  return content === "command"
    ? text.replace(/(?<=[\p{L}\p{N}])[.,!?;:]+(?=\s|$)/gu, "")
    : text;
}

/** A short list item loses its closing full stop; one that holds sentences keeps it. */
function itemText(text: string): string {
  const body = text.replace(/\.$/u, "");
  return /[.!?]/u.test(body) || body.endsWith(".") ? text : body;
}

/** Upper-case the first letter of a block that starts a line, a paragraph, an item or the text. */
function capitalized(text: string, content: STTFormatContent): string {
  return content === "command"
    ? text
    : text.replace(
        UPPER_FIRST,
        (_m, pre: string, c: string) => `${pre}${c.toUpperCase()}`,
      );
}

/**
 * Spoken words a written form legitimately absorbs: number words become
 * digits, "dot" and "at" become an address, counting words become list
 * markers, fillers go. The meaning guard does not count these as lost.
 */
const ABSORBED_WORDS = new Set(
  (
    "zero oh one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen " +
    "sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety hundred " +
    "thousand million billion lakh lakhs crore crores point percent per cent dollar dollars rupee rupees " +
    "euro euros pound pounds dot at slash backslash dash hyphen underscore colon am pm a.m p.m o'clock " +
    "first firstly second secondly third thirdly fourth fifth lastly finally next number numbers " +
    "and or also then plus um uh hmm er erm ah like comma period space double triple a an the " +
    "w www http https com org net io in co version v"
  ).split(" "),
);

/**
 * Spoken counting in its usual wordings: "first thing is", "2nd thing",
 * "point number two", "number three", "the last one is", "secondly", "next
 * point". The list's numbering replaces them, so the meaning guard lets them go.
 */
const ORDINAL =
  "(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last|final|next|another|other|\\d+(?:st|nd|rd|th))";
const CARDINAL = "(?:one|two|three|four|five|six|seven|eight|nine|ten|\\d+)";
const HINDI_ORDINAL =
  "(?:pehla|pehli|pehle|pahla|pahle|doosra|doosri|dusra|dusri|teesra|teesri|tisra|tisri|chautha|chauthi|paanchva|paanchvi|aakhri|akhri)";
const COUNTING_PHRASE = new RegExp(
  "\\b(?:and\\s+|then\\s+|also\\s+)?(?:" +
    `(?:the\\s+)?${ORDINAL}\\s+(?:thing|point|item|step|one|reason|option)s?(?:[,:]?\\s+(?:is(?:\\s+that)?|was|which\\s+is|would\\s+be|will\\s+be))?` +
    `|(?:point|item|step|number|option)\\s+(?:number\\s+)?${CARDINAL}(?:[,:]?\\s+(?:is(?:\\s+that)?|which\\s+is|was))?` +
    "|firstly|secondly|thirdly|fourthly|lastly|finally" +
    // Hinglish: "pehla point ye hai ki", "doosra", "phir", "aur last mein".
    `|(?:aur\\s+)?(?:sabse\\s+)?${HINDI_ORDINAL}(?:\\s+(?:point|cheez|baat|kaam|step|wala|wali))?(?:\\s+(?:ye\\s+hai\\s+ki|hai\\s+ki|ye\\s+hai|hai|ki))?` +
    "|(?:aur\\s+)?(?:last|aakhir|akhir)\\s+mein|uske\\s+baad|phir|fir" +
    ")\\b[,:]?",
  "giu",
);

/**
 * A word's sound, roughly: lower-case consonant skeleton with the usual
 * spelling variants merged ("cube" and "kube" → "kb", "phone" → "fn").
 */
function soundKey(word: string): string {
  const w = word
    .toLowerCase()
    .replace(/ph/gu, "f")
    .replace(/ck|q|c/gu, "k")
    .replace(/z/gu, "s")
    .replace(/w/gu, "v")
    .replace(/x/gu, "ks");
  return w
    .replace(/(?!^)[aeiouyh]/gu, "")
    .replace(/^[aeiouyh]+/u, (m) => m.charAt(0))
    .replace(/(.)\1+/gu, "$1");
}

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const keep = row[j];
      row[j] = Math.min(
        row[j] + 1,
        row[j - 1] + 1,
        prev + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      prev = keep;
    }
  }
  return row[b.length];
}

/** Whether two spellings could be one spoken word (or run of words) heard two ways. */
function soundsAlike(heard: string, written: string): boolean {
  const a = soundKey(heard);
  const b = soundKey(written);
  if (!a || !b) {
    return false;
  }
  if (
    a === b ||
    (a.length >= 2 && b.includes(a)) ||
    (b.length >= 2 && a.includes(b))
  ) {
    return true;
  }
  return (
    editDistance(a, b) <=
    Math.max(1, Math.floor(Math.max(a.length, b.length) * 0.4))
  );
}

/**
 * How many lost words are repairs: a new word sounds like one lost word, or
 * like a run of up to three consecutive ones ("cube controlled" → "kubectl").
 */
function countRepairs(
  said: readonly string[],
  lost: readonly string[],
  added: readonly string[],
): number {
  const open = new Set(lost);
  let repaired = 0;
  for (const word of added) {
    for (let start = 0; start < said.length; start++) {
      let matched = false;
      for (let len = 3; len >= 1; len--) {
        const run = said.slice(start, start + len);
        if (run.length < len || !run.some((w) => open.has(w))) {
          continue;
        }
        if (soundsAlike(run.join(""), word)) {
          for (const w of run) {
            if (open.delete(w)) {
              repaired++;
            }
          }
          matched = true;
          break;
        }
      }
      if (matched) {
        break;
      }
    }
  }
  return repaired;
}

/**
 * Lower-case letter runs of a text: "sam@example.com" → sam, example, com.
 * Combining marks belong to their word (Devanagari vowel signs: "लानी" is one
 * word, not three), and an apostrophe joins ("Sachin's" → "sachins").
 */
/** Words between a negation and what it negates ("do not EVER call"). */
const NEGATION_FILLER: ReadonlySet<string> = new Set(
  "do does did be to a an the ever even really just please you we i".split(" "),
);

/**
 * Each negation with the word it governs: the first word after it that is
 * neither a negation nor filler ("do not call Alex" → call). `undefined`
 * when nothing follows.
 */
function negatedWords(words: readonly string[]): Array<string | undefined> {
  const out: Array<string | undefined> = [];
  words.forEach((w, i) => {
    if (!NEGATIONS.has(w)) {
      return;
    }
    let governed: string | undefined;
    for (let j = i + 1; j < words.length && j <= i + 4; j++) {
      if (!NEGATIONS.has(words[j]) && !NEGATION_FILLER.has(words[j])) {
        governed = words[j];
        break;
      }
    }
    out.push(governed);
  });
  return out;
}

/**
 * Whether every negation said is still there, still in front of the word it
 * negated: "do not call Alex; email Sam" is not kept by "call Alex; do not
 * email Sam". "do not" written as "don't" governs the same word.
 */
function keepsNegations(
  said: readonly string[],
  written: readonly string[],
): boolean {
  const left = negatedWords(written);
  for (const governed of negatedWords(said)) {
    const at = left.findIndex((g) => governed === undefined || g === governed);
    if (at < 0) {
      return false;
    }
    left.splice(at, 1);
  }
  return true;
}

/**
 * The numbers written in a text, as values: "1,000" and "1000" are the same
 * value, "10000" is another.
 */
function numberValues(text: string): string[] {
  return (text.match(/\p{Nd}+(?:[,_]\p{Nd}{3})*(?:\.\p{Nd}+)?/gu) ?? []).map(
    (n) => n.replace(/[,_]/gu, ""),
  );
}

function writtenNumbers(text: string): number {
  return numberValues(text).length;
}

/**
 * Whether every number already written survives as the same value. A long
 * one may be regrouped ("9876543210" → "98765 43210"): consecutive numbers
 * of the reply that join into it count.
 */
function keepsNumbers(before: string, after: string): boolean {
  const left = numberValues(after);
  for (const value of numberValues(before)) {
    const at = left.indexOf(value);
    if (at >= 0) {
      left.splice(at, 1);
      continue;
    }
    let found = false;
    for (let start = 0; start < left.length && !found; start++) {
      let joined = "";
      for (let end = start; end < left.length && end < start + 4; end++) {
        joined += left[end];
        if (end > start && joined === value) {
          left.splice(start, end - start + 1);
          found = true;
          break;
        }
        if (!value.startsWith(joined)) {
          break;
        }
      }
    }
    if (!found) {
      return false;
    }
  }
  return true;
}

/** Spoken number words: an amount said in words. */
const NUMBER_WORDS: ReadonlySet<string> = new Set(
  (
    "zero one two three four five six seven eight nine ten eleven twelve thirteen " +
    "fourteen fifteen sixteen seventeen eighteen nineteen twenty thirty forty fifty " +
    "sixty seventy eighty ninety hundred thousand million billion lakh lakhs crore crores"
  ).split(" "),
);

/** How many amounts are said in words: runs of number words. */
function spokenAmounts(text: string): number {
  let runs = 0;
  let inRun = false;
  for (const w of letterWords(text)) {
    const isNumber = NUMBER_WORDS.has(w);
    if (isNumber && !inRun) {
      runs++;
    }
    inRun = isNumber || (inRun && w === "and");
  }
  return runs;
}

function letterWords(text: string): string[] {
  return (
    text
      .toLowerCase()
      .replace(/['’]/gu, "")
      .match(/[\p{L}\p{M}]+/gu) ?? []
  ).filter(Boolean);
}

/** A phrase pattern bounded by non-letters (`\b` is ASCII-only, so it misses Devanagari). */
function phrase(body: string): RegExp {
  return new RegExp(
    `(?<![\\p{L}\\p{M}\\p{N}])(?:${body})(?![\\p{L}\\p{M}\\p{N}])[,:]?`,
    "giu",
  );
}

/** What a list counts, in the wordings people use: "three things", "teen cheezein", "तीन चीज़ें". */
const LIST_NOUN =
  "(?:things|items|points|tasks|steps|topics|reasons|options|questions|changes|issues|ideas|bits|stuff|" +
  "cheezein|cheezen|cheeze|cheezon|chizein|chizen|baatein|baaten|baatien|kaam|sawal|sawaal|" +
  "चीज़ें|चीजें|चीज़|बातें|काम|सवाल|पॉइंट्स|पॉइंट)";
const COUNT_WORD =
  "(?:two|three|four|five|six|seven|eight|nine|ten|\\d+|do|teen|chaar|char|paanch|panch|chhe|cheh|" +
  "दो|तीन|चार|पांच|पाँच|छह|छः)";

/**
 * List scaffolding: words that only carry a list's shape, which the list's
 * own layout replaces once the text is written as one. They are let go only
 * when the composed text really is a list (two or more item lines); in any
 * other text they are ordinary words that must survive. Content words,
 * names, numbers outside a count and negations are never in this table.
 */
const LIST_SCAFFOLDING: ReadonlyArray<{ kind: string; pattern: RegExp }> = [
  // "three things", "a couple of things", "a few questions", "teen cheezein".
  { kind: "count", pattern: phrase(`${COUNT_WORD}\\s+${LIST_NOUN}`) },
  {
    kind: "count",
    pattern: phrase(
      `(?:a\\s+)?(?:couple|few|bunch|number|list|handful)\\s+(?:of\\s+)?${LIST_NOUN}`,
    ),
  },
  // "the steps are", "the main changes are", "here are", "as follows".
  {
    kind: "intro",
    pattern: phrase(
      `the\\s+(?:main\\s+|key\\s+)?${LIST_NOUN}\\s+(?:are|were|is|will\\s+be)`,
    ),
  },
  {
    kind: "intro",
    pattern: phrase("here\\s+(?:are|is)|as\\s+follows|the\\s+following"),
  },
  // Ordinals that become the numbering, Hindi in Devanagari included.
  {
    kind: "ordinal",
    pattern: phrase(
      "(?:sabse\\s+)?(?:पहला|पहली|पहले|दूसरा|दूसरी|तीसरा|तीसरी|चौथा|चौथी|पांचवां|पाँचवाँ|आखिरी|आख़िरी|अंत\\s+में|फिर|उसके\\s+बाद)",
    ),
  },
];

/**
 * Conjunctions a list absorbs when they lead an item ("milk, eggs and bread"
 * → "- Bread"): let go only where the word after them starts an item.
 */
const LIST_CONJUNCTIONS: ReadonlySet<string> = new Set([
  "and",
  "or",
  "then",
  "aur",
  "ya",
  "phir",
  "fir",
  "और",
  "या",
  "फिर",
]);

/** A list item line: "- ", "* ", "• ", "1. " or "1) ". */
const ITEM_LINE = /^\s*(?:[-*•]|\d+[.)])\s+(.*)$/u;

/** The first word of each item line, when the text holds a list of two or more items. */
function listItemStarts(text: string): Set<string> | undefined {
  const starts = text
    .split(/\r?\n/u)
    .map((line) => ITEM_LINE.exec(line)?.[1])
    .filter((item): item is string => item !== undefined)
    .map((item) => letterWords(item)[0] ?? "");
  return starts.length >= 2 ? new Set(starts.filter(Boolean)) : undefined;
}

/** What was said without the words a list's layout carries, when `after` is a list. */
function withoutListScaffolding(
  before: string,
  after: string,
): string[] | undefined {
  const starts = listItemStarts(after);
  if (!starts) {
    return undefined;
  }
  let text = before;
  for (const { pattern } of LIST_SCAFFOLDING) {
    text = text.replace(pattern, " ");
  }
  const words = letterWords(text);
  return words.filter(
    (w, k) =>
      !(
        LIST_CONJUNCTIONS.has(w) &&
        k + 1 < words.length &&
        starts.has(words[k + 1])
      ),
  );
}

/**
 * Whether `word` is `base` with a short ending added ("email" → "emails",
 * "test" → "tested"). A negation or a number word never is: "can" → "can't"
 * and "six" → "sixty" say something else.
 */
function isInflectionOf(word: string, base: string): boolean {
  return (
    base.length >= 3 &&
    word.length > base.length &&
    word.length - base.length <= 2 &&
    word.startsWith(base) &&
    ![word, base].some((w) => NEGATIONS.has(w) || NUMBER_WORDS.has(w))
  );
}

/**
 * Whether `merged` is two to four consecutive spoken words written as one
 * ("git hub" → "github"), and, when `part` is given, one of them is `part`.
 * Exact pieces only: "not" is never found inside "nothing".
 */
function isMergeOf(
  merged: string,
  part: string | undefined,
  words: readonly string[],
): boolean {
  for (let start = 0; start < words.length; start++) {
    let joined = "";
    for (let len = 1; len <= 4 && start + len <= words.length; len++) {
      joined += words[start + len - 1];
      if (joined.length > merged.length) {
        break;
      }
      if (
        len >= 2 &&
        joined === merged &&
        (part === undefined || words.slice(start, start + len).includes(part))
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Whether a composed text keeps what was said. Every word the speaker said
 * must still be there (alone, or merged into a written form: "git hub" →
 * "GitHub"), except words a written form absorbs; at most a few words may be
 * new (a jargon repair: "cube control" → "kubectl"); in code and terminal,
 * every spoken symbol survives.
 */
export function composedKeepsMeaning(
  before: string,
  after: string,
  target: STTFormatTarget,
  content: STTFormatContent = defaultContent(target),
  rules: {
    /** Every spoken occurrence must survive, a repeat included (not `cleanup: "clean"`). */
    verbatim?: boolean;
    /** `commands: false`: spoken command words are words, never absorbed. */
    literalCommands?: boolean;
    /** Every number written was said, and the words keep their order. */
    strictMeaning?: boolean;
    /** A word may gain an ending, and a repeated one be written once (`profile: "dictation"`). */
    wordForms?: boolean;
  } = {},
): { ok: true } | { ok: false; reason: string } {
  // Spoken counting becomes the list's numbering, not text: its words may go.
  // So may a list's other scaffolding, when the composed text is a list.
  // With commands off nothing is scaffolding: every word is the speaker's.
  const counted = rules.literalCommands
    ? before
    : before.replace(COUNTING_PHRASE, " ");
  // A negation is never noise: losing one, or moving it to another action,
  // reverses what was said, so no tolerance applies to it.
  if (!keepsNegations(letterWords(counted), letterWords(after))) {
    return { ok: false, reason: "lost a negation" };
  }
  // Numbers already written are values: each survives as the same value.
  // Spoken numbers that become digits only add to them, and a spoken amount
  // may go only when the reply writes one in its place.
  if (!keepsNumbers(counted, after)) {
    return { ok: false, reason: "changed a number" };
  }
  if (rules.strictMeaning && !onlySaidNumbers(before, after)) {
    return { ok: false, reason: "wrote a number that was not said" };
  }
  if (spokenAmounts(counted) > writtenNumbers(after) - writtenNumbers(before)) {
    const kept = new Set(letterWords(after));
    if (letterWords(counted).some((w) => NUMBER_WORDS.has(w) && !kept.has(w))) {
      return { ok: false, reason: "lost a number" };
    }
  }
  const said = rules.literalCommands
    ? letterWords(counted)
    : (withoutListScaffolding(counted, after) ?? letterWords(counted));
  const written = letterWords(after);
  if (said.length === 0) {
    return written.length === 0
      ? { ok: true }
      : { ok: false, reason: "added words" };
  }
  const absorbed = (w: string): boolean =>
    ABSORBED_WORDS.has(w) && !(rules.literalCommands && COMMAND_WORDS.has(w));
  // A word survives whole, or merged with its neighbours into one written
  // word ("git hub" → "github", "read me" → "readme"). Being part of some
  // other word does not count: "not" is not kept by "notes". Verbatim, each
  // written word accounts for one spoken occurrence only: "wait wait here"
  // is not kept by "wait here".
  const left = new Map<string, number>();
  for (const w of written) {
    left.set(w, (left.get(w) ?? 0) + 1);
  }
  const take = (w: string): boolean => {
    const n = left.get(w) ?? 0;
    if (n === 0) {
      return false;
    }
    if (rules.verbatim) {
      left.set(w, n - 1);
    }
    return true;
  };
  let lost: string[] = [];
  for (let i = 0; !rules.wordForms && i < said.length; ) {
    let step = 0;
    for (let len = Math.min(4, said.length - i); len >= 2; len--) {
      if (take(said.slice(i, i + len).join(""))) {
        step = len;
        break;
      }
    }
    if (step === 0) {
      const w = said[i];
      if (!absorbed(w) && !take(w)) {
        lost.push(w);
      }
      step = 1;
    }
    i += step;
  }
  // New words are judged against everything said, scaffolding included: a
  // list that keeps "three things" adds nothing.
  const everything = letterWords(before);
  const saidSet = new Set(everything);
  const saidJoined = everything.join("");
  let added: string[];
  if (rules.wordForms) {
    // Negations and numbers were settled above, by what they govern and by
    // value; `isInflectionOf` never takes one for a form of another word.
    const writtenSet = new Set(written);
    lost = said.filter(
      (w) =>
        !absorbed(w) &&
        !writtenSet.has(w) &&
        !written.some((x) => isInflectionOf(x, w) || isMergeOf(x, w, said)),
    );
    // A piece of what was said ("port" for "report") is a new word.
    added = written.filter(
      (w) =>
        !saidSet.has(w) &&
        !everything.some((x) => isInflectionOf(w, x) || isInflectionOf(x, w)) &&
        !isMergeOf(w, undefined, everything),
    );
  } else {
    added = written.filter((w) => !saidSet.has(w) && !saidJoined.includes(w));
  }
  // A mis-heard word repaired ("cube controlled" → "kubectl") is a word lost
  // and a word added in its place that SOUNDS LIKE it: allowed for up to a
  // quarter of what was said. A translation ("kal" → "tomorrow") adds a word
  // that does not sound like the one it replaces, so it counts as content
  // lost, and so does a word dropped with nothing in its place.
  const repaired = countRepairs(said, lost, added);
  const repairBudget = Math.max(2, Math.floor(said.length * 0.25));
  // A word gone with nothing in its place is content lost; a long text may
  // shed one in twenty (a recognizer's stray word), a short list none.
  if (
    lost.length - repaired > Math.floor(said.length * 0.05) ||
    repaired > repairBudget
  ) {
    return { ok: false, reason: "lost words" };
  }
  if (
    added.length - repaired >
    Math.max(2, Math.floor(written.length * 0.15))
  ) {
    return { ok: false, reason: "added words" };
  }
  if (written.length > everything.length * 1.3 + 3) {
    return { ok: false, reason: "added words" };
  }
  if (
    (content === "command" || SYMBOL_TARGETS.has(target)) &&
    !keepsSymbols(before, after)
  ) {
    return { ok: false, reason: "lost a spoken symbol" };
  }
  // The same words in another order: "to Alice from Bob" → "to Bob from Alice".
  if (
    rules.strictMeaning &&
    reorderedWords(said, written, ABSORBED_WORDS) >
      Math.floor(said.length * 0.02)
  ) {
    return { ok: false, reason: "reordered words" };
  }
  return { ok: true };
}

function styleFor(
  target: STTFormatTarget,
  content: STTFormatContent,
): STTFormatComposeStyle {
  if (SYMBOL_TARGETS.has(target)) {
    return content === "message"
      ? (`${target}-message` as STTFormatComposeStyle)
      : target;
  }
  return content === "command" ? "code" : target;
}

const DESTINATION_STYLE: Record<STTFormatComposeStyle, string> = {
  notes:
    'a notes app. Steps, instructions or anything done in order (even without "first", "then") become a ' +
    'numbered list ("1. "); several parallel items, options or points become a bulleted list ("- "). The ' +
    "sentence that leads into a list stays as said, on its own line, ending with a colon. Two short sentences " +
    "that do not name items stay sentences. Other text stays in short paragraphs.",
  email:
    "an email. A greeting that was said goes on its own line, the body is split into paragraphs by topic, " +
    "an enumeration (three or more parallel items, questions or changes, or counted points) becomes a list " +
    '("- " items, "1. " for steps) under the sentence that leads into it, and a sign-off that was said goes ' +
    "on its own line with the name under it. Never add a greeting or sign-off that was not said.",
  chat:
    "a chat message. Keep it casual and short. Three or more parallel items (things, tasks, names, updates) " +
    'become short bullets ("- ") under the sentence that leads into them; counted points ("first…, second…") ' +
    "become a numbered list; anything else, two items included, stays one or two sentences. No full stop at " +
    "the very end, but keep a closing question mark or exclamation mark. A command, code, a file path or an " +
    "identifier inside the message goes in backticks (`npm install`, `src/index.ts`).",
  prose:
    "a document. Split into paragraphs by topic; make a list when the speaker counts points or names three or " +
    "more parallel items or steps.",
  code:
    "a code editor. Write code, identifiers, paths and commands exactly as dictated (camelCase, snake_case, " +
    "symbols, brackets); never add code that was not said. Prose (a comment) stays prose.",
  terminal:
    "a terminal. Write one shell command line exactly as dictated: never add flags, arguments or quotes that " +
    "were not said, no line break, no capital first letter, no closing full stop.",
  "terminal-message":
    "Write it as normal sentences with their punctuation, question marks included; commands, flags, file names, " +
    "paths and identifiers inside it in their exact written form (`--force`, `src/index.ts`, `user_id`), " +
    "without backticks; one line, no line breaks, no list.",
  "code-message":
    "a message or comment typed in a code editor, usually a prompt to an AI assistant. Write it as normal " +
    "sentences with their punctuation; code, identifiers and paths inside it in their exact written form.",
};

/** A few dictations and how they are written, per destination (none for code and terminal). */
const COMPOSE_EXAMPLES: Partial<
  Record<STTFormatComposeStyle, ReadonlyArray<readonly [string, string]>>
> = {
  "terminal-message": [
    [
      "can you check why the login test is failing and fix it",
      "Can you check why the login test is failing and fix it?",
    ],
    [
      "rename user underscore id to account underscore id in src slash db dot ts",
      "Rename user_id to account_id in src/db.ts.",
    ],
  ],
  chat: [
    [
      "hey can you grab three things from the store coffee sugar and bananas",
      "Hey, can you grab three things from the store:\n- Coffee\n- Sugar\n- Bananas",
    ],
    [
      "can you send me the slides and the notes after the call",
      "Can you send me the slides and the notes after the call?",
    ],
    [
      "bhai kal ke liye teen kaam hain report bhejna client ko call karna aur invoice banana",
      "Bhai, kal ke liye teen kaam hain:\n- Report bhejna\n- Client ko call karna\n- Invoice banana",
    ],
  ],
  notes: [
    [
      "to set up the laptop install the updates create your account and then connect to the vpn",
      "To set up the laptop:\n1. Install the updates\n2. Create your account\n3. Connect to the VPN",
    ],
    [
      "ideas for the party balloons a cake and some music",
      "Ideas for the party:\n- Balloons\n- A cake\n- Some music",
    ],
    [
      "is hafte do kaam hain pehla slides banana doosra demo record karna",
      "Is hafte do kaam hain:\n1. Slides banana\n2. Demo record karna",
    ],
    [
      "the client liked the demo and wants a proposal by friday",
      "The client liked the demo and wants a proposal by Friday.",
    ],
  ],
  email: [
    [
      "hi amit next week we will cover the pricing page the new onboarding and the partner calls let me know your thoughts thanks neha",
      "Hi Amit,\n\nNext week we will cover:\n- The pricing page\n- The new onboarding\n- The partner calls\n\nLet me know your thoughts.\n\nThanks,\nNeha",
    ],
    [
      "hi ravi thanks for the update i will review it tomorrow regards sara",
      "Hi Ravi,\n\nThanks for the update. I will review it tomorrow.\n\nRegards,\nSara",
    ],
  ],
  prose: [
    [
      "we picked go for three reasons it is fast it is simple and the team knows it",
      "We picked Go for three reasons:\n- It is fast\n- It is simple\n- The team knows it",
    ],
  ],
};

/** The destination's examples as prompt lines. */
function composeExamples(style: STTFormatComposeStyle): string[] {
  const examples = COMPOSE_EXAMPLES[style];
  if (!examples?.length) {
    return [];
  }
  return [
    "Examples (said → typed):",
    ...examples.map(([said, typed]) => `"${said}" → ${JSON.stringify(typed)}`),
  ];
}

/** The parts of the prompts that `correction.profile` words differently. */
const STANDARD_WORDING = {
  money: '"five hundred dollars" → $500',
  email: '"sam at example dot com" → sam@example.com',
  handle: '"at sam" → @sam',
  terminalMessage:
    "a message typed in a terminal, usually a request to an assistant that runs there. ",
  reader: "someone",
};
const DICTATION_WORDING: typeof STANDARD_WORDING = {
  money: '"five hundred rupees" → ₹500',
  email: '"priya at gmail dot com" → priya@gmail.com',
  handle: '"at priya" → @priya',
  terminalMessage:
    "a message typed in a terminal, usually a prompt to an AI coding assistant (Claude Code, Codex). ",
  reader: "a person or an AI assistant",
};

function composeSystemPrompt(
  format: STTFormatOptions,
  context: string | undefined,
  dictionary: string | undefined,
  cleanup: "verbatim" | "clean" | undefined,
  content: STTFormatContent,
  dictation: boolean,
): string {
  const style = styleFor(format.target, content);
  const words = dictation ? DICTATION_WORDING : STANDARD_WORDING;
  const layout =
    style === "terminal-message"
      ? words.terminalMessage + DESTINATION_STYLE[style]
      : DESTINATION_STYLE[style];
  const into = format.app?.trim()
    ? `${format.app.trim()} (${format.target})`
    : `a ${format.target} app`;
  return [
    `You turn a dictated transcript into the exact text the speaker meant to type into ${into}.`,
    "Understand what is being said, then write it the way it should appear on the page:",
    `- numbers, money, percentages, dates, times, phone numbers, units and versions in written form: "twenty five percent" → 25%, "three thirty pm" → 3:30 PM, "version two point one" → version 2.1, ${words.money}, "nine eight seven six…" → the digits;`,
    `- web addresses, email addresses, file names, paths and handles in written form: "google dot com" → google.com, ${words.email}, "read me dot md" → README.md, ${words.handle};`,
    "- technical terms, product names and acronyms in their standard spelling and casing (JSON, API, Kubernetes, kubectl, GitHub, iOS, PostgreSQL, React Native), and words the recognizer clearly mis-heard as the term the speaker meant;",
    `- the layout of ${layout}`,
    "- keep line breaks and list items already in the text;",
    '- spoken list cues that introduce an item ("next point", "next item", "another thing", "bullet") become list items; never drop such a cue without making the item;',
    '- when the speaker counts points, in any wording ("first thing…, second thing…", "point number one…", "firstly…, secondly…", "number two is…", "1st…, 2nd…", "the first one…, the last one…", "one, … two, …"), write a numbered list ("1. ", "2. " …) and remove the counting words from each item, including the words that only serve the counting ("thing", "point", "number", "one", "is", "is that", a leading "and" or "then"). "First thing, it should be faster" → "1. It should be faster"; "point number two, having a new feature" → "2. Having a new feature"; "and the last one is speed" → "3. Speed". A sentence that announces the list ("let\'s go through the points") stays as its own line, ending with a colon;',
    '- never translate. Hindi and every other Indian language, and Hinglish (Hindi written in Latin letters: "kal meeting hai", "humein teen cheezein karni hain"), stay exactly as spoken, in the same language and the same script, inside lists as anywhere else. Only the formatting around those words may change;',
    "- fix spelling, punctuation and capitalization, and English words the recognizer clearly mis-heard; Hinglish words keep their usual Latin spelling;",
    ...(cleanup === "clean"
      ? [
          '- remove fillers (um, uh, hmm, a "like" or "you know" that carries no meaning) and immediate repeats ("they they" → "they");',
        ]
      : []),
    '- keep the speaker\'s words, meaning, order and language: never add content, never answer, summarize, shorten or translate. Keep greetings ("hey", "hi"), names and every word of the sentence that leads into a list. Drop only words a written form replaces (spoken numbers, "dot", "at", counting words that become list markers, in any language: pehla, doosra, phir, last mein, a leading "and"/"aur" on the last item) and fillers.',
    ...composeExamples(style),
    ...(context?.trim()
      ? [
          `About this dictation (context only, never copy it): ${context.trim()}`,
        ]
      : []),
    "If nothing needs to change, return the text unchanged. Output only the text.",
    ...(dictionary ? ["", dictionary] : []),
  ].join("\n");
}

/** A composed text's list items, in the target's marker, capitalised, without a closing stop on a short item. */
function normalizeComposed(
  text: string,
  target: STTFormatTarget,
  content: STTFormatContent,
): string {
  const marker = listMarker(target);
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trimEnd())
    .map((line) => {
      const item = /^\s*(?:([-*•])|(\d+[.)]))\s+(.*)$/u.exec(line);
      if (!item) {
        // Code keeps its indentation; prose lines are trimmed.
        return target === "code" || content === "command" ? line : line.trim();
      }
      const lead = item[1] ? marker : `${item[2]} `;
      return `${lead}${capitalized(itemText(item[3]), content)}`;
    });
  // At most one blank line between paragraphs, none at the ends, and none
  // between a list's lead line and its first item.
  const out = lines
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .replace(/:\n\n(?=(?:[-•]|\d+[.)])\s)/gu, ":\n")
    .trim();
  return target === "terminal" ? out.replace(/\s*\n+\s*/gu, " ") : out;
}

/** Default time allowed for the meaning pass of one text. */
const DEFAULT_COMPOSE_TIMEOUT_MS = 12000;
/** Default time allowed for the document pass: it reads the whole dictation. */
export const DEFAULT_DOCUMENT_TIMEOUT_MS = 20000;
/** Output budget floor: reading for meaning is where a reasoning model spends most. */
const COMPOSE_MIN_TOKENS = 2048;

/**
 * One model call that writes a dictated text the way it is meant to appear
 * in its destination: written forms for numbers, addresses and terms, and the
 * destination's layout (lists, paragraphs, greeting lines). Kept only when
 * `composedKeepsMeaning` holds; otherwise the input stands. Never throws: a
 * failed call, a missing credential or a refused answer is a status.
 */
export async function composeDictation(
  text: string,
  format: STTFormatOptions,
  settings: {
    pass: STTPassReport["pass"];
    context?: string;
    cleanup?: STTCorrectionOptions["cleanup"];
    strictMeaning?: boolean;
    /** `correction.profile: "dictation"`: its wording, token room and answer check. */
    dictation?: boolean;
    dictionary?: readonly STTDictionaryEntry[];
    provider?: string;
    model?: string;
    timeoutMs?: number;
    /** Replaces the built-in system prompt. */
    prompt?: string;
  },
  rewrite: STTCorrectionDeps["rewrite"],
  content: STTFormatContent = contentFor(text, format).content,
): Promise<STTComposeOutcome> {
  const started = Date.now();
  const timeoutMs =
    settings.timeoutMs && settings.timeoutMs > 0
      ? settings.timeoutMs
      : settings.pass === "document"
        ? DEFAULT_DOCUMENT_TIMEOUT_MS
        : DEFAULT_COMPOSE_TIMEOUT_MS;
  const dictionary = dictionaryBlock(settings.dictionary);
  // Added to any prompt, a caller's own included: the setting is the
  // caller's, and the guard holds the answer to it as well.
  const literal =
    format.commands === false
      ? [
          "",
          'Spoken words such as "comma", "period", "new line", "dot" and "slash" are words the speaker said, not formatting commands: keep them as words.',
        ]
      : [];
  const system = settings.prompt?.trim()
    ? [
        settings.prompt.trim(),
        ...literal,
        ...(dictionary ? ["", dictionary] : []),
      ].join("\n")
    : [
        composeSystemPrompt(
          format,
          settings.context,
          dictionary,
          settings.cleanup,
          content,
          settings.dictation === true,
        ),
        ...literal,
      ].join("\n");
  let written: string;
  let call: STTModelCallUsage | undefined;
  try {
    written = await withTimeout(
      rewrite({
        system,
        user: text,
        ...(settings.provider ? { provider: settings.provider } : {}),
        ...(settings.model ? { model: settings.model } : {}),
        maxTokens: Math.max(
          COMPOSE_MIN_TOKENS,
          rewriteMaxTokens(
            text.length + 80,
            settings.dictation ? COMPOSE_MIN_TOKENS : 0,
          ),
        ),
        timeoutMs,
        pass: settings.pass,
        onUsage: (used) => {
          call = used;
        },
      }),
      timeoutMs,
    );
  } catch (error) {
    const ms = Date.now() - started;
    if (isMissingCredentialError(error)) {
      return { status: "no-credentials", text, ms, reason: NO_CREDENTIALS };
    }
    return error instanceof TimeoutError
      ? { status: "timeout", text, ms, reason: "timeout" }
      : { status: "error", text, ms, reason: "model call failed" };
  }
  const ms = Date.now() - started;
  const used = call ? { call } : {};
  const out = normalizeComposed(String(written ?? ""), format.target, content);
  if (!out) {
    return { status: "rejected", text, ms, reason: "empty", ...used };
  }
  if (out === text.trim()) {
    return { status: "unchanged", text, ms, ...used };
  }
  const kept = composedKeepsMeaning(text, out, format.target, content, {
    verbatim: settings.cleanup !== "clean",
    literalCommands: format.commands === false,
    strictMeaning: settings.strictMeaning ?? settings.dictation,
    wordForms: settings.dictation,
  });
  if (!kept.ok) {
    return { status: "rejected", text, ms, reason: kept.reason, ...used };
  }
  return { status: "ok", text: out, ms, ...used };
}

/** The reason of a pass skipped for want of credentials. */
export const NO_CREDENTIALS = "no credentials";

/** A pass report from what its model call did. */
export function passReport(
  pass: STTPassReport["pass"],
  outcome: STTComposeOutcome | undefined,
  rest: { decisions: number; ms: number; skipped?: string },
): STTPassReport {
  const status: STTPassReport["status"] = !outcome
    ? "skipped"
    : outcome.status === "ok" || outcome.status === "unchanged"
      ? "ok"
      : outcome.status === "no-credentials"
        ? "skipped"
        : "error";
  const reason = outcome
    ? status === "ok"
      ? undefined
      : (outcome.reason ?? outcome.status)
    : rest.skipped;
  const called = outcome !== undefined && outcome.status !== "no-credentials";
  return {
    pass,
    status,
    ...(reason ? { reason } : {}),
    calls: called ? 1 : 0,
    decisions: rest.decisions,
    ...(outcome?.call?.provider ? { provider: outcome.call.provider } : {}),
    ...(outcome?.call?.model ? { model: outcome.call.model } : {}),
    ...(outcome?.call?.usage ? { usage: outcome.call.usage } : {}),
    ms: rest.ms,
  };
}

/** A line that is a list item: "- ", "• ", "1. " or "1) ". */
const LIST_LINE_START = /^(?:[-•]\s|\d+[.)]\s)/u;
const LAST_LINE_IS_ITEM = /(?:^|\n)(?:[-•]\s|\d+[.)]\s)[^\n]*$/u;

function prefixOf(join: STTFormattedText["join"]): string {
  switch (join) {
    case "space":
      return " ";
    case "line":
    case "item":
      return "\n";
    case "paragraph":
      return "\n\n";
    default:
      return "";
  }
}

/**
 * The deterministic passes alone (commands by position, no decision, no
 * model): what a caller shows when the full correction did not arrive in time.
 */
export function formatDictationText(
  text: string,
  format: STTFormatOptions,
  state?: STTFormatStreamState,
): STTFormattedText {
  const { content } = contentFor(text, format);
  const tokens = tokenize(withoutEnginePunctuation(text, content));
  const matches =
    format.commands === false
      ? []
      : findCommands(tokens, commandsFor(format.target, content));
  const verdicts = new Map(
    matches
      .filter((m) => m.spec.ambiguous)
      .map((m) => [m, positionSaysCommand(m, matches, tokens)] as const),
  );
  const built = buildBlocks(tokens, matches, verdicts);
  return assemble(
    built.blocks.map((b) => ({
      ...b,
      text: finishBlock(
        joinPieces(b.pieces),
        format.target,
        content,
        b.pieces.at(-1)?.spoken === true,
      ),
    })),
    format,
    built.commands,
    state,
    built,
    content,
  );
}

function assemble(
  blocks: readonly STTFormatFinishedBlock[],
  format: STTFormatOptions,
  commands: STTFormatCommand[],
  state: STTFormatStreamState | undefined,
  /** A break spoken at the very end, owed to the next text, and whether a paragraph gap came before it. */
  end: { trailing?: STTFormatLead; trailingGap?: boolean },
  content: STTFormatContent,
): STTFormattedText {
  const { trailing, trailingGap = false } = end;
  const target = format.target;
  const marker = listMarker(target);
  const atStart = state?.atStart ?? true;
  const pending = state?.pending;
  const pendingGap = pending === "item" && state?.pendingGap === true;
  const visible = blocks.filter((b) => b.text.trim());
  if (target === "terminal") {
    // Never a line break: a newline typed into a shell runs the command.
    const text = visible
      .map((b, k) =>
        k === 0 && atStart ? capitalized(b.text, content) : b.text,
      )
      .join(" ");
    const join: STTFormattedText["join"] = atStart || !text ? "none" : "space";
    return finished(
      {
        target,
        text,
        join,
        insert: text ? prefixOf(join) + text : "",
        endsInList: false,
        commands,
        content,
      },
      state,
      undefined,
    );
  }
  let text = "";
  let join: STTFormattedText["join"] = "none";
  let firstLead: STTFormatLead = "none";
  visible.forEach((block, k) => {
    const lead: STTFormatLead =
      k === 0 && pending ? mergeLead(pending, block.lead) : block.lead;
    // Speech that continues the text before ("… and also oat milk") keeps its case.
    const own =
      k > 0 || lead !== "none" || atStart
        ? capitalized(block.text, content)
        : block.text;
    const body =
      lead === "item" && !LIST_LINE_START.test(own)
        ? `${marker}${capitalized(itemText(own), content)}`
        : own;
    if (k === 0) {
      firstLead = lead;
      join = atStart ? "none" : lead === "none" ? "space" : lead;
      // A paragraph break owed from the utterance before is a gap before
      // the item, as it would be had both been said in one utterance.
      if (
        !atStart &&
        lead === "item" &&
        (block.blankBefore || pending === "paragraph" || pendingGap)
      ) {
        join = "paragraph";
      }
      text = body;
    } else {
      text +=
        (lead === "paragraph" || (lead === "item" && block.blankBefore)
          ? "\n\n"
          : "\n") + body;
    }
  });
  // A command in a chat message is code: backticks keep it from being reformatted.
  if (
    target === "chat" &&
    content === "command" &&
    text &&
    !text.includes("`") &&
    !text.includes("\n")
  ) {
    text = `\`${text}\``;
  }
  // Plain speech after a list item continues that item.
  const endsInList =
    LAST_LINE_IS_ITEM.test(text) ||
    (visible.length === 1 &&
      firstLead === "none" &&
      !atStart &&
      state?.endsInList === true);
  const insert = text ? prefixOf(join) + text : "";
  return finished(
    { target, text, join, insert, endsInList, commands, content },
    state,
    trailing,
    trailingGap,
  );
}

/** Record the result in the stream's state (what the next utterance joins to) and return it. */
function finished(
  formatted: STTFormattedText,
  state: STTFormatStreamState | undefined,
  trailing: STTFormatLead | undefined,
  trailingGap = false,
): STTFormattedText {
  if (state) {
    if (formatted.text) {
      state.atStart = false;
      state.endsInList = formatted.endsInList;
      state.pending = trailing === "none" ? undefined : trailing;
      state.pendingGap = trailing === "item" && trailingGap;
    } else if (trailing && trailing !== "none") {
      state.pending = trailing;
      state.pendingGap = trailing === "item" && trailingGap;
    }
  }
  return formatted;
}

/**
 * The assembled result with the composed text in place of the rule-formatted
 * one. The join still comes from the spoken breaks; text that continues the
 * text before keeps a lower-case start.
 */
function withComposedText(
  assembled: STTFormattedText,
  composed: string,
  state: STTFormatStreamState | undefined,
): STTFormattedText {
  let text = composed;
  // A list item owed from the utterance before (a "bullet point" said at its
  // end) was never shown to the model: its marker is kept when the reply
  // does not open an item of its own.
  const owedMarker = /^(?:[-•]|\d+[.)])\s/u.exec(assembled.text)?.[0];
  if (owedMarker && !/^(?:[-*•]|\d+[.)])\s/u.test(text)) {
    text = owedMarker + text;
  }
  if (
    assembled.join === "space" &&
    /^\p{Ll}/u.test(assembled.text) &&
    /^\p{Lu}\p{Ll}/u.test(text)
  ) {
    text = text.charAt(0).toLowerCase() + text.slice(1);
  }
  const endsInList = LAST_LINE_IS_ITEM.test(text) || assembled.endsInList;
  if (state && text) {
    state.endsInList = endsInList;
  }
  // A list the model made starts on its own line, even where the spoken
  // text would have continued the line before.
  const join: STTFormattedText["join"] =
    assembled.join === "space" && /^(?:[-*•]|\d+[.)])\s/u.test(text)
      ? "item"
      : assembled.join;
  const prefix =
    join === assembled.join
      ? assembled.insert.slice(
          0,
          assembled.insert.length - assembled.text.length,
        )
      : prefixOf(join);
  return {
    ...assembled,
    text,
    join,
    insert: text ? prefix + text : "",
    endsInList,
  };
}

/**
 * One recording's formatted text from its utterances, in utterance order:
 * each utterance after the first is typed with its own join ("\n- " before
 * a list item, a space within a paragraph).
 */
export function joinFormatted(
  target: STTFormatTarget,
  parts: ReadonlyArray<STTFormattedText | undefined>,
): STTFormattedText {
  let text = "";
  let endsInList = false;
  const commands: STTFormattedText["commands"] = [];
  for (const part of parts) {
    if (!part) {
      continue;
    }
    commands.push(...part.commands);
    if (!part.text) {
      continue;
    }
    const prefix = part.insert.slice(0, part.insert.length - part.text.length);
    text += text ? (prefix || " ") + part.text : part.text;
    endsInList = part.endsInList;
  }
  return { target, text, join: "none", insert: text, endsInList, commands };
}

/** A second reading with its clear commands applied and breaks flattened, so it lines up with the lead. */
function withoutCommands(text: string, specs: STTFormatCommandSpec[]): string {
  const tokens = tokenize(text);
  return buildBlocks(tokens, findCommands(tokens, specs), new Map())
    .blocks.map((b) => joinPieces(b.pieces))
    .join(" ");
}

/** Blocks rewritten at once. */
const BLOCK_REWRITE_CONCURRENCY = 3;

/**
 * The ordinary correction of each block: before the meaning pass
 * (`correctBlock`), or its rewrite for a text whose meaning pass was not
 * kept. The spoken commands are applied already, so a rewrite may not undo
 * them: one that changes a command's symbols, or loses a symbol of a message
 * in code or a terminal, is not used, and a block that ended in "?" or "!"
 * still does. A rewrite that fails keeps its block.
 */
async function rewriteBlocks(
  built: ReturnType<typeof buildBlocks>["blocks"],
  target: STTFormatTarget,
  content: STTFormatContent,
  rewrite: (
    text: string,
    whole: boolean,
    index: number,
  ) => Promise<STTCorrectionOutput | undefined>,
): Promise<{
  /** Each block's correction; `undefined` for an empty block or a failed one. */
  results: Array<STTCorrectionOutput | undefined>;
  blocks: STTFormatFinishedBlock[];
  steps: string[];
  decisions: STTCorrectionOutput["decisions"];
  timings: STTCorrectionOutput["timings"];
}> {
  const before = built.map((block) => joinPieces(block.pieces));
  const results: Array<STTCorrectionOutput | undefined> = before.map(
    () => undefined,
  );
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < before.length) {
      const k = next++;
      if (before[k].trim()) {
        results[k] = await rewrite(before[k], before.length === 1, k).catch(
          () => undefined,
        );
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(BLOCK_REWRITE_CONCURRENCY, before.length) },
      worker,
    ),
  );
  let symbolsKept = 0;
  const blocks = built.map((block, k) => {
    const said = before[k];
    let text = results[k]?.text.trim() || said;
    const asked = /[?!]$/u.exec(said.trim())?.[0];
    if (asked && !/[?!]$/u.test(text)) {
      text = `${text.replace(/[.,;:]+$/u, "")}${asked}`;
    }
    if (
      content === "command"
        ? symbolSignature(text) !== symbolSignature(said)
        : SYMBOL_TARGETS.has(target) && !keepsSymbols(said, text)
    ) {
      text = said;
      symbolsKept++;
    }
    return {
      ...block,
      text: finishBlock(
        text,
        target,
        content,
        block.pieces.at(-1)?.spoken === true,
      ),
    };
  });
  const timings: STTCorrectionOutput["timings"] = {};
  for (const key of ["decideMs", "rewriteMs"] as const) {
    const spent = results.flatMap((r) => r?.timings[key] ?? []);
    if (spent.length > 0) {
      timings[key] = spent.reduce((a, b) => a + b, 0);
    }
  }
  return {
    results,
    blocks,
    steps: [
      ...results.flatMap((r) => r?.steps ?? []),
      ...(symbolsKept > 0
        ? [
            `rewrite changed spoken symbols in ${symbolsKept} block(s) · kept text`,
          ]
        : []),
    ],
    decisions: results.flatMap((r) => r?.decisions ?? []),
    timings,
  };
}

/**
 * Format one corrected transcript (a recording, or one final utterance when
 * streaming) for `input.format`. Never throws on a layer's failure:
 * `formatted` is the rule-based text whenever the decision model or the
 * meaning pass did not answer, and `report` says which it was.
 */
export async function formatTranscript(
  input: STTFormatInput,
  deps: Pick<STTCorrectionDeps, "decide" | "rewrite">,
): Promise<STTFormatOutput> {
  const started = Date.now();
  const { format, options } = input;
  const target = format.target;
  const steps: string[] = [];
  let decisions = 0;

  // What the text is decides everything after: a question in a terminal keeps
  // its question mark, a command in a chat keeps its symbols.
  const read = await decideContent(
    input.text,
    contentFor(input.text, format),
    format,
    options,
    deps,
  );
  if (read.asked) {
    decisions++;
  }
  const content = read.content;
  const specs = format.commands === false ? [] : commandsFor(target, content);
  const tokens = tokenize(withoutEnginePunctuation(input.text, content));
  const matches = specs.length ? findCommands(tokens, specs) : [];
  // Standing in for the rewrite, the meaning pass is off when it is.
  const rewriteOff =
    format.replacesRewrite === true && options?.rewrite === false;
  const smart = format.smart !== false && !rewriteOff;
  const judged = await askDecisionModel(
    input.text,
    { matches, tokens },
    format,
    options,
    deps,
    smart,
  );
  if (judged.asked) {
    decisions++;
  }
  const built = buildBlocks(tokens, matches, judged.verdicts);
  let blocks: STTFormatFinishedBlock[] = built.blocks.map((block) => ({
    ...block,
    text: finishBlock(
      joinPieces(block.pieces),
      target,
      content,
      block.pieces.at(-1)?.spoken === true,
    ),
  }));

  // A text not corrected yet is corrected here, block by block, now that the
  // commands are applied. The rewrite is left to the meaning pass, which does
  // its work in the same call, except where only a rewrite helps: script to
  // romanise, two readings to reconcile, or a caller who asked for it always.
  const { correctBlock } = input;
  let corrected: Awaited<ReturnType<typeof rewriteBlocks>> | undefined;
  let correctingMs = 0;
  const deferred = new Set<number>();
  const second =
    built.blocks.length === 1 && input.secondOpinion?.trim()
      ? withoutCommands(
          withoutEnginePunctuation(input.secondOpinion, content),
          specs,
        )
      : undefined;
  if (correctBlock) {
    const correctionStarted = Date.now();
    const rewriteAlways =
      typeof options?.rewrite === "object" && options.rewrite.mode === "always";
    corrected = await rewriteBlocks(
      built.blocks,
      target,
      content,
      (text, whole, k) => {
        const rewrite =
          !smart || rewriteAlways || !!second || hasIndicScript(text);
        if (!rewrite) {
          deferred.add(k);
        }
        return correctBlock(text, {
          whole,
          rewrite,
          ...(second ? { secondOpinion: second } : {}),
        });
      },
    );
    correctingMs += Date.now() - correctionStarted;
    blocks = corrected.blocks;
  }

  // Written forms and layout by meaning, from one model call. It runs on
  // the rule-formatted text before this utterance waits for its turn, so
  // utterances still compose in parallel.
  let outcome: STTComposeOutcome | undefined;
  let skipped: string | undefined;
  if (!smart) {
    skipped = rewriteOff ? "rewrite off" : "smart off";
  } else if (judged.ready === true) {
    skipped = `decision: ${judged.readyReason ?? "ready"}`;
  } else {
    const draft = assemble(blocks, format, [], { atStart: true }, {}, content);
    if (countWords(draft.text) < 2) {
      skipped = "too short";
    } else {
      outcome = await composeDictation(
        draft.text,
        format,
        {
          pass: "format",
          context: options?.context,
          cleanup: options?.cleanup,
          strictMeaning: options?.strictMeaning,
          dictation: isDictation(options),
          dictionary: input.dictionary,
          provider: format.provider,
          model: format.model,
          timeoutMs: format.timeoutMs,
          prompt: format.prompt,
        },
        deps.rewrite,
        content,
      );
    }
  }

  // The rewrite was left to this pass and the pass was not kept: never the
  // raw engine text, so each block gets the ordinary rewrite after all, with
  // the spoken commands already applied.
  let instead: Awaited<ReturnType<typeof rewriteBlocks>> | undefined;
  if (
    outcome &&
    outcome.status !== "ok" &&
    outcome.status !== "unchanged" &&
    (input.rewriteInstead || deferred.size > 0)
  ) {
    const { rewriteInstead } = input;
    const again = Date.now();
    instead = await rewriteBlocks(
      built.blocks,
      target,
      content,
      async (text, whole, k) => {
        if (!correctBlock) {
          return rewriteInstead?.(text, whole);
        }
        // A block that had its rewrite keeps it; its steps are told already.
        const done = corrected?.results[k];
        return deferred.has(k)
          ? correctBlock(text, { whole, rewrite: true })
          : done && { ...done, steps: [] };
      },
    );
    correctingMs += correctBlock ? Date.now() - again : 0;
    blocks = instead.blocks;
  }
  const own = instead ?? corrected;

  // Passes overlap; the join to the text before is settled in order.
  await input.turn?.catch(() => undefined);
  const assembled = assemble(
    blocks,
    format,
    built.commands,
    input.state,
    built,
    content,
  );
  const formatted =
    outcome?.status === "ok"
      ? withComposedText(assembled, outcome.text, input.state)
      : assembled;
  const report = passReport("format", outcome, {
    decisions,
    ms: Date.now() - started - correctingMs,
    skipped,
  });
  const applied = built.commands.filter((c) => c.applied).length;
  steps.push(
    `format ${target} · ${content} (${read.reason})${applied ? ` · ${applied} command(s)` : ""}${
      built.commands.length > applied
        ? ` · ${built.commands.length - applied} kept as words`
        : ""
    }`,
    ...(corrected?.steps ?? []),
  );
  if (outcome?.status === "ok") {
    steps.push(`format by meaning ${outcome.ms} ms`);
  } else if (outcome?.status === "unchanged") {
    steps.push(`format by meaning ${outcome.ms} ms · nothing to change`);
  } else if (outcome) {
    steps.push(
      `format by meaning ${report.status === "skipped" ? "skipped" : "failed"} (${report.reason ?? outcome.status}) · ${instead ? "rewriting instead" : "kept the rule-based text"}`,
      ...(instead?.steps ?? []),
    );
  } else if (skipped && skipped !== "smart off") {
    steps.push(`format by meaning skipped (${skipped})`);
  }
  return {
    formatted,
    steps,
    report,
    ...(own
      ? {
          rewritten: {
            text: formatted.text,
            decisions: own.decisions,
            steps: own.steps,
            timings: {
              ...own.timings,
              ...(correctBlock ? { correctionMs: correctingMs } : {}),
            },
          },
        }
      : {}),
  };
}

/**
 * The whole-document pass: one dictation, re-read as one text. `typed` is
 * the utterances joined as they were sent. Never throws.
 */
export async function composeDocument(
  typed: string,
  settings: {
    format?: STTFormatOptions;
    document: STTDocumentOptions;
    options?: STTCorrectionOptions;
    dictionary?: readonly STTDictionaryEntry[];
  },
  deps: Pick<STTCorrectionDeps, "decide" | "rewrite">,
): Promise<{
  text: string;
  changed: boolean;
  steps: string[];
  report: STTPassReport;
}> {
  const started = Date.now();
  const { document, options } = settings;
  // Without a formatting target the dictation is running text.
  const format: STTFormatOptions = settings.format ?? { target: "prose" };
  let decisions = 0;
  const done = (
    outcome: STTComposeOutcome | undefined,
    skipped?: string,
  ): {
    text: string;
    changed: boolean;
    steps: string[];
    report: STTPassReport;
  } => {
    const report = passReport("document", outcome, {
      decisions,
      ms: Date.now() - started,
      skipped,
    });
    const changed = outcome?.status === "ok";
    return {
      text: changed && outcome ? outcome.text : typed,
      changed,
      steps: [
        report.status === "ok"
          ? `document ${report.ms} ms${changed ? "" : " · nothing to change"}`
          : `document ${report.status === "skipped" ? "skipped" : "failed"} (${report.reason ?? report.status}) · utterances as sent`,
      ],
      report,
    };
  };
  if (!typed.trim()) {
    return done(undefined, "nothing to re-read");
  }
  if (document.gate !== false) {
    const gate = await documentNeedsCompose(
      typed,
      format,
      options,
      deps.decide,
    );
    if (gate.asked) {
      decisions++;
    }
    if (!gate.needed) {
      return done(undefined, `decision: ${gate.reason ?? "ready"}`);
    }
  }
  return done(
    await composeDictation(
      typed,
      format,
      {
        pass: "document",
        context: options?.context,
        cleanup: options?.cleanup,
        strictMeaning: options?.strictMeaning,
        dictation: isDictation(options),
        dictionary: settings.dictionary,
        provider: document.provider,
        model: document.model,
        timeoutMs: document.timeoutMs,
        prompt: document.prompt,
      },
      deps.rewrite,
    ),
  );
}

/**
 * `formatTranscript`, with the last guard a caller needs: a bug in the pass
 * costs the meaning pass, never the formatting or the transcript.
 */
export async function formatTranscriptSafely(
  input: STTFormatInput,
  deps: Pick<STTCorrectionDeps, "decide" | "rewrite">,
): Promise<STTFormatOutput> {
  const started = Date.now();
  try {
    return await formatTranscript(input, deps);
  } catch {
    const again = await (
      input.correctBlock?.(input.text, {
        whole: true,
        rewrite: true,
        ...(input.secondOpinion ? { secondOpinion: input.secondOpinion } : {}),
      }) ?? input.rewriteInstead?.(input.text, true)
    )?.catch(() => undefined);
    await input.turn?.catch(() => undefined);
    const formatted = formatDictationText(
      again?.text.trim() ? again.text : input.text,
      input.format,
      input.state,
    );
    return {
      ...(again ? { rewritten: { ...again, text: formatted.text } } : {}),
      formatted,
      steps: ["format failed · kept the rule-based text"],
      report: {
        pass: "format",
        status: "error",
        reason: "format failed",
        calls: 0,
        decisions: 0,
        ms: Date.now() - started,
      },
    };
  }
}

/** Several reports of one pass (one per utterance) as one: counts and tokens summed, the worst status kept. */
export function mergePassReports(
  reports: readonly STTPassReport[],
): STTPassReport | undefined {
  const [first] = reports;
  if (!first) {
    return undefined;
  }
  const failed = reports.find((r) => r.status === "error");
  const ran = reports.some((r) => r.status === "ok");
  const status: STTPassReport["status"] = failed
    ? "error"
    : ran
      ? "ok"
      : "skipped";
  const reason = failed?.reason ?? (ran ? undefined : first.reason);
  const used = reports.filter((r) => r.usage);
  const named = reports.find((r) => r.provider || r.model);
  return {
    pass: first.pass,
    status,
    ...(reason ? { reason } : {}),
    calls: reports.reduce((n, r) => n + r.calls, 0),
    decisions: reports.reduce((n, r) => n + r.decisions, 0),
    ...(named?.provider ? { provider: named.provider } : {}),
    ...(named?.model ? { model: named.model } : {}),
    ...(used.length
      ? {
          usage: {
            input: used.reduce((n, r) => n + (r.usage?.input ?? 0), 0),
            output: used.reduce((n, r) => n + (r.usage?.output ?? 0), 0),
            total: used.reduce((n, r) => n + (r.usage?.total ?? 0), 0),
          },
        }
      : {}),
    ms: reports.reduce((n, r) => n + r.ms, 0),
  };
}
