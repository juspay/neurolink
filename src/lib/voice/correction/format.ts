/**
 * Dictation formatting: the text arrives ready to type into the app in focus.
 *
 * Four passes, in order, around the ordinary correction:
 *
 * 1. Spoken commands, by rule. "new line", "new paragraph", "bullet point",
 *    "full stop" become formatting in every target; "dot slash", "dash dash",
 *    "pipe", "tilde" become symbols in `code` and `terminal`. This pass is
 *    deterministic, so formatting still happens when no model answers. A
 *    command that is also an ordinary phrase ("the next point is…", "a trial
 *    period") is ambiguous: the decision model is asked, command or literal,
 *    in one request with every ambiguous occurrence; without an answer, one at
 *    the start of a sentence is a command and one mid-sentence stays words.
 * 2. The correction (dictionary, guard, rewrite) on each block of text
 *    between breaks, with the target's style rules in the rewrite prompt. A
 *    rewrite that loses or adds a spoken symbol is not kept.
 * 3. The target's finish, by rule: no line break and no closing full stop in
 *    a terminal, no closing full stop in chat, capitalised blocks elsewhere.
 * 4. Meaning (`format.smart`, on by default): one model call reads what was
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
 * as in the rest of the correction layer.
 *
 * @module voice/correction/format
 */

import { decisionKey } from "../../utils/decisionAnswers.js";
import { TimeoutError, withTimeout } from "../../utils/async/withTimeout.js";
import type {
  DecisionQuestion,
  STTCorrectionDeps,
  STTCorrectionInput,
  STTCorrectionOutput,
  STTDecisionRecord,
  STTFormatAttach,
  STTFormatBlock,
  STTFormatCommand,
  STTFormatCommandSpec,
  STTFormatComposeStyle,
  STTFormatContent,
  STTFormatDecisions,
  STTFormatFinishedBlock,
  STTFormatLead,
  STTFormatMatch,
  STTFormatOptions,
  STTFormatPiece,
  STTFormatToken,
  STTFormatStreamState,
  STTFormatTarget,
  STTFormattedText,
} from "../../types/index.js";
import { dictionaryBlock } from "./dictionary.js";
import { keepsNegations, keepsNumbers } from "./meaningGuards.js";
import { hasIndicScript } from "../languages.js";
import { countWords, rewriteMaxTokens } from "./rewrite.js";
import { DEFAULT_DECIDE_TIMEOUT_MS } from "./guard.js";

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
    "vim nvim nano tmux tsc eslint prettier pytest ollama xargs"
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
  input: STTCorrectionInput,
  deps: STTCorrectionDeps,
): Promise<{ content: STTFormatContent; reason: string; asked: boolean }> {
  if (
    !byRule.unclear ||
    input.options?.guard === "none" ||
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
          message:
            'words written for a person or an AI assistant to read: a request, a question, a note or a prompt ("fix the failing test in the login page", "why is the build so slow"), even when it names a command or a file',
        },
      },
    },
    format,
    input,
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

function tokenize(text: string): STTFormatToken[] {
  const tokens: STTFormatToken[] = [];
  for (const raw of text.split(/\s+/u).filter(Boolean)) {
    // "new-line", "dot-slash": a hyphenated command is two words.
    const parts = /^[\p{L}]+-[\p{L}]+[\p{P}]*$/u.test(raw)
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
  // The two readings told apart by what the words do in the sentence: a bare
  // "command or literal?" leans literal (about 0.6) even on clear spoken list
  // markers.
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
  format: STTFormatOptions,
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
  input: STTCorrectionInput,
  deps: STTCorrectionDeps,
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
  if (input.options?.guard !== "none" && typeof deps.decide === "function") {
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
        input.options?.cleanup === "clean",
        "utterance",
      );
    }
    answers = await decideOnce(text, questions, format, input, deps);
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
    return { verdicts };
  }
  const ready =
    gateAnswer.choice === "ready" &&
    (gateAnswer.p === undefined || gateAnswer.p >= GATE_READY_MIN);
  return {
    verdicts,
    ready,
    readyReason: `${gateAnswer.choice}${gateAnswer.p !== undefined ? ` ${gateAnswer.p.toFixed(2)}` : ""}`,
  };
}

/** One decision request, bounded by the guard's timeout; `undefined` on any failure (fail open). */
async function decideOnce(
  text: string,
  questions: Record<string, DecisionQuestion>,
  format: STTFormatOptions,
  input: Pick<STTCorrectionInput, "options">,
  deps: Pick<STTCorrectionDeps, "decide">,
): Promise<Record<string, unknown> | undefined> {
  const timeoutMs =
    input.options?.decideTimeoutMs && input.options.decideTimeoutMs > 0
      ? input.options.decideTimeoutMs
      : DEFAULT_DECIDE_TIMEOUT_MS;
  try {
    const result = await withTimeout(
      deps.decide({
        state: {
          transcript: text.slice(0, 4000),
          context:
            [
              `Dictation typed into ${format.app ?? `a ${format.target} app`}.`,
              input.options?.context?.trim(),
            ]
              .filter(Boolean)
              .join(" ") || "Dictation.",
        },
        questions,
        timeoutMs,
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
  format: STTFormatOptions,
  options: STTCorrectionInput["options"],
  decide: STTCorrectionDeps["decide"] | undefined,
): Promise<{ needed: boolean; reason: string } | undefined> {
  if (options?.guard === "none" || typeof decide !== "function") {
    return undefined;
  }
  const answers = await decideOnce(
    text,
    { [GATE_KEY]: gateQuestion(format, false, "document") },
    format,
    { options },
    { decide },
  );
  const answer = readChoice(answers?.[GATE_KEY]);
  if (!answer) {
    return undefined;
  }
  const ready =
    answer.choice === "ready" &&
    (answer.p === undefined || answer.p >= GATE_READY_MIN);
  return {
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
} {
  const blocks: STTFormatBlock[] = [
    { lead: "none", blankBefore: false, pieces: [] },
  ];
  const commands: STTFormatCommand[] = [];
  const at = new Map(matches.map((m) => [m.start, m]));
  let trailing: STTFormatLead | undefined;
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
    // A break at the very end belongs to whatever is said next.
    trailing = last.lead;
    if (blocks.length > 1) {
      blocks.pop();
    }
  }
  return { blocks, commands, ...(trailing ? { trailing } : {}) };
}

/** Characters of the spoken symbols in a text, sorted: the rewrite must keep exactly these. */
function symbolSignature(text: string): string {
  // \p{M}: an Indic vowel sign or virama is part of a letter, not a symbol.
  return [...text.replace(/[\p{L}\p{M}\p{N}\s.,!?'"’“”]/gu, "")]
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
    // Commands and code start lower case; the engine capitalised the
    // utterance, not the speaker. "README" and "I" stay.
    out = out.replace(
      /^([A-Z])([a-z]+)\b/u,
      (_m, a: string, b: string) => `${a.toLowerCase()}${b}`,
    );
    return out;
  }
  // A comma before a break is a pause the engine wrote down, not text.
  out = out.replace(/[,;]+$/u, "");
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
 * Lower-case letter runs of a text: "priya@example.com" → priya, example, com.
 * Combining marks belong to their word (Devanagari vowel signs: "लानी" is one
 * word, not three), and an apostrophe joins ("Rohan's" → "rohans").
 */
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

/** Whether `word` is `base` with a short ending added ("email" → "emails", "test" → "tested"). */
function isInflectionOf(word: string, base: string): boolean {
  return (
    base.length >= 3 &&
    word.length > base.length &&
    word.length - base.length <= 2 &&
    word.startsWith(base)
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
 * How many words appear in another order: among words said exactly once and
 * written exactly once (so "the" and "and" never count), those outside the
 * longest run kept in the original order.
 */
function reorderedWords(
  said: readonly string[],
  written: readonly string[],
): number {
  const count = (list: readonly string[]): Map<string, number> => {
    const m = new Map<string, number>();
    for (const w of list) {
      m.set(w, (m.get(w) ?? 0) + 1);
    }
    return m;
  };
  const saidCount = count(said);
  const writtenCount = count(written);
  const positions = said
    .filter(
      (w) =>
        !ABSORBED_WORDS.has(w) &&
        saidCount.get(w) === 1 &&
        writtenCount.get(w) === 1,
    )
    .map((w) => written.indexOf(w));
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
): { ok: true } | { ok: false; reason: string } {
  // Meaning first, which word counts cannot see: a "not" dropped or a
  // number changed. Order is checked after the counts, below.
  if (!keepsNegations(before, after)) {
    return { ok: false, reason: "lost a negation" };
  }
  if (!keepsNumbers(before, after)) {
    return { ok: false, reason: "changed a number" };
  }
  // Spoken counting becomes the list's numbering, not text: its words may go.
  // So may a list's other scaffolding, when the composed text is a list.
  const counted = before.replace(COUNTING_PHRASE, " ");
  const said = withoutListScaffolding(counted, after) ?? letterWords(counted);
  const written = letterWords(after);
  if (said.length === 0) {
    return written.length === 0
      ? { ok: true }
      : { ok: false, reason: "added words" };
  }
  const writtenSet = new Set(written);
  const lost = said.filter(
    (w) =>
      !ABSORBED_WORDS.has(w) &&
      !writtenSet.has(w) &&
      !written.some((x) => isInflectionOf(x, w)) &&
      !written.some((x) => isMergeOf(x, w, said)),
  );
  // New words are judged against everything said, scaffolding included: a
  // list that keeps "three things" adds nothing.
  const everything = letterWords(before);
  const saidSet = new Set(everything);
  const added = written.filter(
    (w) =>
      !saidSet.has(w) &&
      !everything.some((x) => isInflectionOf(w, x) || isInflectionOf(x, w)) &&
      !isMergeOf(w, undefined, everything),
  );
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
  // The same words in another order: "to Alice from Bob" → "to Bob from Alice".
  if (reorderedWords(said, written) > Math.floor(said.length * 0.02)) {
    return { ok: false, reason: "reordered words" };
  }
  if (
    (content === "command" || SYMBOL_TARGETS.has(target)) &&
    !keepsSymbols(before, after)
  ) {
    return { ok: false, reason: "lost a spoken symbol" };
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
    "a message typed in a terminal, usually a prompt to an AI coding assistant (Claude Code, Codex). Write " +
    "it as normal sentences with their punctuation, question marks included; commands, flags, file names, " +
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

function composeSystemPrompt(
  format: STTFormatOptions,
  context: string | undefined,
  dictionary: string | undefined,
  cleanup: "verbatim" | "clean" | "meeting" | undefined,
  content: STTFormatContent,
): string {
  const style = styleFor(format.target, content);
  const into = format.app?.trim()
    ? `${format.app.trim()} (${format.target})`
    : `a ${format.target} app`;
  return [
    `You turn a dictated transcript into the exact text the speaker meant to type into ${into}.`,
    "Understand what is being said, then write it the way it should appear on the page:",
    '- numbers, money, percentages, dates, times, phone numbers, units and versions in written form: "twenty five percent" → 25%, "three thirty pm" → 3:30 PM, "version two point one" → version 2.1, "five hundred rupees" → ₹500, "nine eight seven six…" → the digits;',
    '- web addresses, email addresses, file names, paths and handles in written form: "google dot com" → google.com, "priya at gmail dot com" → priya@gmail.com, "read me dot md" → README.md, "at priya" → @priya;',
    "- technical terms, product names and acronyms in their standard spelling and casing (JSON, API, Kubernetes, kubectl, GitHub, iOS, PostgreSQL, React Native), and words the recognizer clearly mis-heard as the term the speaker meant;",
    `- the layout of ${DESTINATION_STYLE[style]}`,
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
        return line.trim();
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

/**
 * One model call that writes a dictated text the way it is meant to appear
 * in its destination: written forms for numbers, addresses and terms, and the
 * destination's layout (lists, paragraphs, greeting lines). Kept only when
 * `composedKeepsMeaning` holds; otherwise the input stands.
 */
export async function composeDictation(
  text: string,
  format: STTFormatOptions,
  correction: STTCorrectionInput["options"],
  dictionary: STTCorrectionInput["dictionary"],
  rewrite: STTCorrectionDeps["rewrite"],
  content: STTFormatContent = contentFor(text, format).content,
): Promise<
  | { status: "ok"; text: string; ms: number }
  | {
      status: "unchanged" | "rejected" | "timeout" | "error";
      text: string;
      ms: number;
      reason?: string;
    }
> {
  const started = Date.now();
  const settings =
    typeof correction?.rewrite === "object" ? correction.rewrite : undefined;
  const timeoutMs =
    settings?.timeoutMs && settings.timeoutMs > 0 ? settings.timeoutMs : 12000;
  let written: string;
  try {
    written = await withTimeout(
      rewrite({
        system: composeSystemPrompt(
          format,
          correction?.context,
          dictionaryBlock(dictionary),
          correction?.cleanup,
          content,
        ),
        user: text,
        provider: settings?.provider,
        model: settings?.model,
        // Reading for meaning is where a thinking model thinks hardest.
        maxTokens: rewriteMaxTokens(text.length + 80, 2048),
        timeoutMs,
      }),
      timeoutMs,
    );
  } catch (error) {
    return {
      status: error instanceof TimeoutError ? "timeout" : "error",
      text,
      ms: Date.now() - started,
    };
  }
  const ms = Date.now() - started;
  const out = normalizeComposed(String(written ?? ""), format.target, content);
  if (!out) {
    return { status: "rejected", text, ms, reason: "empty" };
  }
  if (out === text.trim()) {
    return { status: "unchanged", text, ms };
  }
  const kept = composedKeepsMeaning(text, out, format.target, content);
  if (!kept.ok) {
    return { status: "rejected", text, ms, reason: kept.reason };
  }
  return { status: "ok", text: out, ms };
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
      text: finishBlock(joinPieces(b.pieces), format.target, content),
    })),
    format,
    built.commands,
    state,
    built.trailing,
    content,
  );
}

function assemble(
  blocks: readonly STTFormatFinishedBlock[],
  format: STTFormatOptions,
  commands: STTFormatCommand[],
  state: STTFormatStreamState | undefined,
  trailing: STTFormatLead | undefined,
  content: STTFormatContent,
): STTFormattedText {
  const target = format.target;
  const marker = listMarker(target);
  const atStart = state?.atStart ?? true;
  const pending = state?.pending;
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
      if (!atStart && lead === "item" && block.blankBefore) {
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
  );
}

/** Record the result in the stream's state (what the next utterance joins to) and return it. */
function finished(
  formatted: STTFormattedText,
  state: STTFormatStreamState | undefined,
  trailing: STTFormatLead | undefined,
): STTFormattedText {
  if (state) {
    if (formatted.text) {
      state.atStart = false;
      state.endsInList = formatted.endsInList;
      state.pending = trailing === "none" ? undefined : trailing;
    } else if (trailing && trailing !== "none") {
      state.pending = trailing;
    }
  }
  return formatted;
}

/** Whether the meaning pass runs: on unless `format.smart` or the rewrite is off. */
function smartOn(
  format: STTFormatOptions,
  rewrite: NonNullable<STTCorrectionInput["options"]>["rewrite"] | undefined,
): boolean {
  return format.smart !== false && rewrite !== false;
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
  const prefix = assembled.insert.slice(
    0,
    assembled.insert.length - assembled.text.length,
  );
  return { ...assembled, text, insert: text ? prefix + text : "", endsInList };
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

const CORRECTION_CONCURRENCY = 3;

/** A second reading with its clear commands applied and breaks flattened, so it lines up with the lead. */
function withoutCommands(text: string, specs: STTFormatCommandSpec[]): string {
  const tokens = tokenize(text);
  return buildBlocks(tokens, findCommands(tokens, specs), new Map())
    .blocks.map((b) => joinPieces(b.pieces))
    .join(" ");
}

/**
 * Correct and format one transcript (a recording, or one final utterance
 * when streaming) for `input.options.format`. `correct` is the ordinary
 * correction (`correctTranscript` or its per-sentence form). Never throws on a
 * layer's failure; `formatted.text` is also the result's `text`.
 */
export async function correctFormatted(
  input: STTCorrectionInput,
  deps: STTCorrectionDeps,
  correct: (
    input: STTCorrectionInput,
    deps: STTCorrectionDeps,
  ) => Promise<STTCorrectionOutput>,
): Promise<STTCorrectionOutput> {
  const started = Date.now();
  const format = input.options?.format;
  if (!format) {
    return correct(input, deps);
  }
  const target = format.target;
  const steps: string[] = [];
  const second = input.secondOpinion?.trim() ? input.secondOpinion : undefined;
  const lead =
    second && (input.languageDetected === false || !input.text.trim())
      ? second
      : input.text;

  // What the text is decides everything after: a question in a terminal keeps
  // its question mark, a command in a chat keeps its symbols.
  const contentStarted = Date.now();
  const read = await decideContent(
    lead,
    contentFor(lead, format),
    format,
    input,
    deps,
  );
  const content = read.content;
  const contentMs = read.asked ? Date.now() - contentStarted : undefined;
  steps.push(`content ${content} (${read.reason})`);
  const specs = format.commands === false ? [] : commandsFor(target, content);
  const tokens = tokenize(withoutEnginePunctuation(lead, content));
  const matches = specs.length ? findCommands(tokens, specs) : [];
  const decideStarted = Date.now();
  const smart = smartOn(format, input.options?.rewrite);
  const judged = await askDecisionModel(
    lead,
    { matches, tokens },
    format,
    input,
    deps,
    smart,
  );
  const verdicts = judged.verdicts;
  const askedMs =
    matches.some((m) => m.spec.ambiguous) || smart
      ? Date.now() - decideStarted
      : undefined;
  // The meaning pass runs unless the decision model is sure the text is ready.
  const composeNeeded = smart && judged.ready !== true;
  if (smart && judged.readyReason) {
    steps.push(
      `decision: ${judged.readyReason}${composeNeeded ? "" : " · compose skipped"}`,
    );
  }
  const built = buildBlocks(tokens, matches, verdicts);

  // One block (no spoken break): the whole input, second opinion included,
  // goes through the correction as usual. Several: each block on its own.
  const single = built.blocks.length === 1;
  const secondText =
    single && second && lead === input.text
      ? withoutCommands(withoutEnginePunctuation(second, content), specs)
      : undefined;
  // Blocks whose ordinary rewrite is left to the meaning pass; if that pass
  // is not kept, they are rewritten after all (see below).
  const deferred = new Set<number>();
  const inputs: STTCorrectionInput[] = built.blocks.map((block, k) => {
    const text = joinPieces(block.pieces);
    // The meaning pass fixes spelling, punctuation and fillers in the same
    // call, so the ordinary rewrite is not paid for twice. It still runs where
    // only it can help: Indic script to romanise, or two readings to reconcile.
    const ownRewrite = !smart || !!secondText || hasIndicScript(text);
    if (!ownRewrite && input.options?.rewrite !== false) {
      deferred.add(k);
    }
    return {
      ...input,
      text,
      secondOpinion: secondText,
      ...(ownRewrite
        ? {}
        : { options: { ...input.options, rewrite: false as const } }),
      ...(single ? {} : { languageDetected: undefined, onPartial: undefined }),
    };
  });

  const results: (STTCorrectionOutput | undefined)[] = inputs.map(
    () => undefined,
  );
  /** Correct the blocks at `ks` (with `options`), a few at a time, into `results`. */
  const runCorrections = async (
    ks: readonly number[],
    options: (k: number) => STTCorrectionInput,
  ): Promise<void> => {
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < ks.length) {
        const k = ks[next++];
        const one = options(k);
        if (!one.text.trim()) {
          continue;
        }
        try {
          results[k] = await correct(one, deps);
        } catch {
          results[k] = undefined;
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(CORRECTION_CONCURRENCY, ks.length) }, () =>
        worker(),
      ),
    );
  };
  await runCorrections(
    inputs.map((_, k) => k),
    (k) => inputs[k],
  );

  let symbolsKept = 0;
  const finishBlocks = (): STTFormatFinishedBlock[] =>
    built.blocks.map((block, k) => {
      const before = inputs[k].text;
      let text = results[k]?.text?.trim()
        ? (results[k]?.text ?? before)
        : before;
      // A question or an exclamation the speaker made stays one.
      const asked = /[?!]$/u.exec(before.trim())?.[0];
      if (asked && !/[?!]$/u.test(text.trim())) {
        text = `${text.trim().replace(/[.,;:]+$/u, "")}${asked}`;
      }
      // A command keeps exactly the symbols said; a message may gain
      // punctuation but never lose a symbol.
      if (
        (content === "command" &&
          symbolSignature(text) !== symbolSignature(before)) ||
        (content === "message" &&
          SYMBOL_TARGETS.has(target) &&
          !keepsSymbols(before, text))
      ) {
        text = before;
        symbolsKept++;
      }
      return { ...block, text: finishBlock(text, target, content) };
    });
  let blocks = finishBlocks();

  for (const res of results) {
    steps.push(...(res?.steps ?? []));
  }

  // Written forms and layout by meaning, from one model call. It runs on
  // the rule-formatted text before this utterance waits for its turn, so
  // utterances still compose in parallel.
  let composeMs: number | undefined;
  let composed: string | undefined;
  if (composeNeeded) {
    const draft = assemble(
      blocks,
      format,
      [],
      { atStart: true },
      undefined,
      content,
    );
    if (countWords(draft.text) >= 2) {
      const result = await composeDictation(
        draft.text,
        format,
        input.options,
        input.dictionary,
        deps.rewrite,
        content,
      );
      composeMs = result.ms;
      if (result.status === "ok") {
        composed = result.text;
        steps.push(`compose ${result.ms} ms`);
      } else if (result.status === "unchanged") {
        steps.push(`compose ${result.ms} ms · nothing to change`);
      } else {
        const why = `compose ${result.status}${result.reason ? ` (${result.reason})` : ""}`;
        if (deferred.size === 0) {
          steps.push(`${why} · kept text`);
        } else {
          // Never the raw engine text: the blocks whose rewrite was left to
          // the meaning pass get the ordinary rewrite (punctuation, spelling,
          // fillers) after all, under its own rules and guards.
          steps.push(`${why} · rewriting instead`);
          const ks = [...deferred];
          for (const k of ks) {
            results[k] = undefined;
          }
          await runCorrections(ks, (k) => ({
            ...inputs[k],
            options: input.options,
          }));
          for (const k of ks) {
            steps.push(...(results[k]?.steps ?? []));
          }
          symbolsKept = 0;
          blocks = finishBlocks();
        }
      }
    }
  }
  if (symbolsKept) {
    steps.push(
      `rewrite changed spoken symbols in ${symbolsKept} block(s) · kept text`,
    );
  }

  // Corrections overlap; the join to the text before is settled in order.
  await input.formatTurn?.catch(() => undefined);
  const assembled = assemble(
    blocks,
    format,
    built.commands,
    input.formatState,
    built.trailing,
    content,
  );
  const formatted = composed
    ? withComposedText(assembled, composed, input.formatState)
    : assembled;
  const applied = built.commands.filter((c) => c.applied).length;
  steps.unshift(
    `format ${target}${applied ? ` · ${applied} command(s)` : ""}${
      built.commands.length > applied
        ? ` · ${built.commands.length - applied} kept as words`
        : ""
    }`,
  );

  const decisions: STTDecisionRecord[] = results.flatMap(
    (r) => r?.decisions ?? [],
  );
  const sum = (key: "decideMs" | "rewriteMs"): number | undefined => {
    const values = results
      .map((r) => r?.timings[key])
      .filter((v): v is number => typeof v === "number");
    if (key === "decideMs" && askedMs !== undefined) {
      values.push(askedMs);
    }
    if (key === "decideMs" && contentMs !== undefined) {
      values.push(contentMs);
    }
    if (key === "rewriteMs" && composeMs !== undefined) {
      values.push(composeMs);
    }
    return values.length ? values.reduce((a, b) => a + b, 0) : undefined;
  };
  const decideMs = sum("decideMs");
  const rewriteMs = sum("rewriteMs");
  return {
    text: formatted.text,
    decisions,
    steps,
    timings: {
      ...(decideMs !== undefined ? { decideMs } : {}),
      ...(rewriteMs !== undefined ? { rewriteMs } : {}),
      correctionMs: Date.now() - started,
    },
    formatted,
  };
}
