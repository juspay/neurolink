/**
 * Keeps text from a page as text in the converted markdown: nothing the page
 * wrote may open a tag or a comment there.
 */
import type TurndownService from "./vendor/turndown.cjs";

/** A `<` that can open a tag or a comment, or that ends a piece of text. */
const OPENS = /<(?=[a-z/!?]|$)/gi;
/** An `&` that names an entity. */
const ENTITY = /&(?=#?[a-z0-9]+;)/gi;
const NEEDS_CODE_BLOCK = /<(?=[a-z/!?])|&#?[a-z0-9]+;/i;
/** Elements a `<pre>` can lose when written as a code block: only styling. */
const STYLING = new Set(
  "SPAN BR B I EM STRONG CODE FONT MARK VAR U S".split(" "),
);
/** A line of only `|`, `:` and `-`, which makes the line before it a table. */
const DELIMITER_ROW = /^([ \t]*)([|:-][|: \t-]*)$/gm;

/** Written as entities: a bare link can take a backslash and leave `<` live. */
function literalText(text: string): string {
  return text.replace(ENTITY, "&amp;").replace(OPENS, "&lt;");
}

/**
 * Stand-ins used while one document is converted: the two ends of a code
 * block, and a `~` until it is known whether a code span follows. They are new
 * for each document, so page content is never taken for one.
 */
function newMarks(): { block: string; tilde: string } {
  const token = Math.random().toString(36).slice(2);
  const [open, close] = [0xe000, 0xe001].map((c) => String.fromCharCode(c));
  return {
    block: `${open}b${token}${close}`,
    tilde: `${open}t${token}${close}`,
  };
}

/** Whether an odd number of backslashes before `at` escapes what is there. */
function isEscaped(text: string, at: number): boolean {
  let start = at;
  while (text[start - 1] === "\\") {
    start--;
  }
  return (at - start) % 2 === 1;
}

/**
 * Text that is already escaped for markdown, with what could still build
 * something around a later code span: a table row, or a `~` strikethrough.
 */
function literalLines(text: string, tilde: string): string {
  return (
    literalText(text)
      // A `~~~` line in preformatted text would open a fence of its own.
      .replace(/^([ \t]*)~~~/gm, "$1\\~~~")
      .replace(DELIMITER_ROW, (line, space: string, row: string) =>
        row.includes("-") && /[|:]/.test(row) ? `${space}\\${row}` : line,
      )
      // A bare address keeps its `~`: a backslash would become part of it.
      .replace(/\S+/g, (word) =>
        /:\/\/|www\./i.test(word) ? word : word.replaceAll("~", tilde),
      )
  );
}

/**
 * Escapes each `~` that follows a backslash of the page, or that a code span
 * follows in the same block.
 */
function settleTildes(markdown: string, tilde: string): string {
  if (!markdown.includes(tilde)) {
    return markdown;
  }
  // A blank line, a list item, a heading or a fence starts another block.
  return markdown
    .split(/(\n(?=[ >]*(?:\n|(?:[-+]|\d{1,9}\.|#{1,6}) |```)))/)
    .map((block) => {
      let tick = block.lastIndexOf("`");
      while (tick > 0 && isEscaped(block, tick)) {
        tick = block.lastIndexOf("`", tick - 1);
      }
      return block.replaceAll(tilde, (_, at: number) =>
        (at < tick || block[at - 1] === "\\") && !isEscaped(block, at)
          ? "\\~"
          : "~",
      );
    })
    .join("");
}

/** Markup-like content, and nothing a code block would drop, such as a link. */
function needsCodeBlock(pre: Element): boolean {
  return (
    NEEDS_CODE_BLOCK.test(pre.textContent ?? "") &&
    Array.from(pre.getElementsByTagName("*")).every((el) =>
      STYLING.has(el.nodeName),
    )
  );
}

function textWithBreaks(node: Node): string {
  if (node.nodeName === "BR") {
    return "\n";
  }
  if (node.nodeType === 3) {
    return node.nodeValue ?? "";
  }
  return Array.from(node.childNodes, textWithBreaks).join("");
}

/** How far back a code span looks: a fixed amount, however long the block. */
const LOOK_BACK_NODES = 100;
const LOOK_BACK_CHARACTERS = 500;

/**
 * Whether a code span here would run into what is before it: a bare address
 * takes its opening backtick, and two spans merge theirs. Past the look
 * back limits the answer is yes, which only adds a space.
 */
function followsSomething(code: Node): boolean {
  let before = "";
  let nodes = 0;
  let answer: boolean | undefined;
  const read = (node: Node): void => {
    if (++nodes > LOOK_BACK_NODES) {
      answer = true;
    } else if (node.nodeName === "CODE" && !before) {
      answer = true;
    } else if (node.nodeType === 3) {
      before = `${(node.nodeValue ?? "").slice(-LOOK_BACK_CHARACTERS)}${before}`;
      if (/\s/.test(before)) {
        answer = takesBacktick(before);
      } else if (before.length >= LOOK_BACK_CHARACTERS) {
        answer = true;
      }
    } else {
      for (let c = node.lastChild; c && answer === undefined; ) {
        read(c);
        c = c.previousSibling;
      }
    }
  };
  // Up to the block around the span, or the converter's root.
  for (
    let node: Node | null = code;
    node &&
    answer === undefined &&
    !(node as Node & { isBlock?: boolean }).isBlock &&
    node.nodeName !== "X-TURNDOWN";
    node = node.parentNode
  ) {
    for (
      let previous = node.previousSibling;
      previous && answer === undefined;
      previous = previous.previousSibling
    ) {
      read(previous);
    }
  }
  return answer ?? takesBacktick(before);
}

/** Whether the last word of `text` is a bare address. */
function takesBacktick(text: string): boolean {
  const word = (text.split(/\s/).pop() ?? "").toLowerCase();
  return word.includes("://") || word.includes("www.");
}

/** Whether the block around `code` has a `<` that a broken span could let out. */
function blockHoldsLt(code: Node, known: WeakMap<Node, boolean>): boolean {
  let block = code;
  while (
    !(block as Node & { isBlock?: boolean }).isBlock &&
    block.nodeName !== "X-TURNDOWN" &&
    block.parentNode
  ) {
    block = block.parentNode;
  }
  let holds = known.get(block);
  if (holds === undefined) {
    holds = (block.textContent ?? "").includes("<");
    known.set(block, holds);
  }
  return holds;
}

/**
 * Whether the numbered item on line `at` really is one: its list goes back,
 * item by item, to a 1 or to a blank line. `known` holds lines already shown to.
 */
function listReaches(
  lines: string[],
  at: number,
  column: number,
  known: Set<number>,
): boolean {
  const passed: number[] = [];
  for (let line = at; line >= 0; ) {
    // An item that starts empty ends at its second blank line.
    const item = /^(\d{1,9})\. +\S/.exec((lines[line] ?? "").slice(column));
    if (!item) {
      return false;
    }
    passed.push(line);
    if (item[1] === "1" || !lines[line - 1] || known.has(line)) {
      passed.forEach((index) => known.add(index));
      return true;
    }
    // Up past the lines of the item before, to where it started.
    do {
      line--;
      const first = (lines[line] ?? "").search(/\S/);
      if (first >= 0 && first <= column) {
        break;
      }
    } while (line >= 0);
  }
  return false;
}

/**
 * Whether a fence written after `before` opens a block in the same place as
 * `indent`, where its closing fence is: only quote and list markers may come
 * first, and a list numbered from other than 1 cannot interrupt a paragraph.
 */
function opensFence(
  before: string,
  indent: string,
  above: string[],
  known: Set<number>,
): boolean {
  const spaced = before.replace(/(?:-|\d{1,9}\.) /g, (m) =>
    " ".repeat(m.length),
  );
  if (spaced !== indent) {
    return false;
  }
  const number = /(\d{1,9})\. $/.exec(before);
  if (!number || number[1] === "1" || !above[above.length - 1]) {
    return true;
  }
  let at = above.length - 1;
  while (at >= 0) {
    const first = (above[at] ?? "").search(/\S/);
    if (first >= 0 && first <= number.index) {
      break;
    }
    at--;
  }
  return listReaches(above, at, number.index, known);
}

/**
 * A fence that does not start or end its line opens or closes nothing, and the
 * code is then read as markdown. Inline markup, headings and stray list items
 * around a `<pre>` write such lines; this moves those fences onto their own.
 * Runs of blank lines are shortened to one everywhere but inside a block.
 */
function settleCodeBlocks(markdown: string, mark: string): string {
  const [first = "", ...parts] = markdown.split(mark);
  if (parts.length === 0) {
    return first.replace(/\n{3,}/g, "\n\n");
  }
  const lines: string[] = [];
  const inBlock = new Set<number>();
  const known = new Set<number>();
  let line = "";
  const write = (text: string): void => {
    const [head = "", ...rest] = text.split("\n");
    line += head;
    for (const next of rest) {
      lines.push(line);
      line = next;
    }
  };
  write(first);
  // Parts alternate: a block, then the text after it.
  for (let at = 0; at < parts.length; at += 2) {
    const block = parts[at] ?? "";
    const indent =
      /^[ \t>]*/.exec(block.slice(block.lastIndexOf("\n") + 1))?.[0] ?? "";
    if (!opensFence(line, indent, lines, known)) {
      write(`\n\n${indent}`);
    }
    const from = lines.length;
    write(block);
    for (let index = from; index <= lines.length; index++) {
      inBlock.add(index);
    }
    const after = parts[at + 1] ?? "";
    if (after && !after.startsWith("\n")) {
      write("\n\n");
    }
    write(after);
  }
  lines.push(line);
  return lines
    .filter((text, at) => text || inBlock.has(at) || lines[at - 1] !== "")
    .join("\n");
}

/**
 * Sets `turndown` up to keep page text literal. Returns the converter to use:
 * it takes HTML and finishes the code blocks and blank lines of the result.
 */
export function keepPageTextLiteral(
  turndown: TurndownService,
): (html: string) => string {
  const builtIn = turndown.options.rules;
  const escapeMarkdown = turndown.escape.bind(turndown);
  const marks = newMarks();
  turndown.escape = (text) => literalLines(escapeMarkdown(text), marks.tilde);

  // Descriptions, titles and addresses are attributes, which are not escaped.
  const cleanAttributes = (element: Element): void => {
    for (const name of ["alt", "title"]) {
      const value = element.getAttribute(name);
      if (value) {
        // A quote in alt text can end the attribute a renderer writes. In a
        // title, a backslash can undo the escape of the quote after it, and a
        // backtick could pair with one after the link.
        const literal =
          name === "title"
            ? literalText(value.replace(/\\/g, "\\\\").replace(/`/g, "\\`"))
            : literalText(value).replace(/"/g, "&quot;");
        element.setAttribute(
          name,
          // An entity, as a backslash in alt text would be escaped again.
          literal.replace(/^([ \t]*)~~~/gm, "$1&#126;~~"),
        );
      }
    }
    for (const name of ["href", "src"]) {
      const value = element.getAttribute(name);
      if (value) {
        element.setAttribute(
          name,
          value
            .replace(/</g, "%3C")
            .replace(/`/g, "%60")
            .replace(/[\r\n]/g, "%0A"),
        );
      }
    }
  };
  for (const [name, rule, tag] of [
    ["literalImage", builtIn.image, "IMG"],
    ["literalLink", builtIn.inlineLink, "A"],
  ] as const) {
    turndown.addRule(name, {
      filter: (node) =>
        node.nodeName === tag &&
        (tag === "IMG" || !!(node as Element).getAttribute("href")),
      replacement: (content, node, options) => {
        cleanAttributes(node as Element);
        return rule.replacement(content, node, options);
      },
    });
  }

  const holdsLt = new WeakMap<Node, boolean>();
  turndown.addRule("literalCodeSpan", {
    filter: (node, options) =>
      builtIn.code.filter(node, options) &&
      blockHoldsLt(node, holdsLt) &&
      followsSomething(node),
    replacement: (content, node, options) =>
      ` ${builtIn.code.replacement(content, node, options)}`,
  });

  // A `<pre>` with no `<code>` is converted as text. With markup-like content
  // it is written as a code block instead, where it can stay as written.
  turndown.addRule("literalCodeBlock", {
    filter: (node) =>
      node.nodeName === "PRE" &&
      (node.firstChild?.nodeName === "CODE" || needsCodeBlock(node as Element)),
    replacement: (_content, node) => {
      const first = node.firstChild as Element | null;
      const inner = first?.nodeName === "CODE" ? first : null;
      const code = inner ? (inner.textContent ?? "") : textWithBreaks(node);
      const language =
        /language-([^\s`]+)/.exec(inner?.getAttribute("class") ?? "")?.[1] ??
        "";
      // A fence line may be indented by up to three spaces.
      let size = 3;
      for (const [, run] of code.matchAll(/^ {0,3}(`{3,})/gm)) {
        size = Math.max(size, (run?.length ?? 0) + 1);
      }
      const fence = "`".repeat(size);
      const block = `${fence}${language}\n${code.replace(/\n$/, "")}\n${fence}`;
      // Inside a code span the block is part of the span, not a block.
      const inSpan = (node.parentNode as Node & { isCode?: boolean }).isCode;
      return inSpan
        ? `\n\n${block}\n\n`
        : `\n\n${marks.block}${block}${marks.block}\n\n`;
    },
  });
  return (html) =>
    settleCodeBlocks(
      settleTildes(turndown.turndown(html), marks.tilde),
      marks.block,
    );
}
