/**
 * The markdown converter and the plain-text walk work one level at a time, and
 * markdown indents each line once for every list item or quote around it. Past
 * these depths a page is returned as its text rather than as markdown. The
 * document is not changed.
 */

const MAX_DEPTH = 400;
const MAX_INDENTS = 32;

/**
 * Elements that start a new line: the converter's block elements, and the
 * controls and disclosure parts whose text stands on its own. Every other
 * element, custom ones included, stays in its line.
 */
const LINE_TAGS = new Set(
  "ADDRESS ARTICLE ASIDE AUDIO BLOCKQUOTE BODY BR BUTTON CANVAS CAPTION CENTER DATALIST DD DETAILS DIALOG DIR DIV DL DT FIELDSET FIGCAPTION FIGURE FOOTER FORM FRAMESET H1 H2 H3 H4 H5 H6 HEADER HGROUP HR HTML ISINDEX LEGEND LI MAIN MENU NAV NOFRAMES OL OPTGROUP OPTION OUTPUT P PRE SEARCH SECTION SELECT SUMMARY TABLE TBODY TD TEXTAREA TFOOT TH THEAD TR UL".split(
    " ",
  ),
);

/** Elements the converter is told to leave out. */
const UNREAD_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT"]);

export function isDeeplyNested(root: Element): boolean {
  const pending: [Element, number, number][] = [[root, 0, 0]];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [element, depth, indents] = next;
    if (depth > MAX_DEPTH || indents > MAX_INDENTS) {
      return true;
    }
    let child = element.firstElementChild;
    for (; child; child = child.nextElementSibling) {
      const tag = child.tagName.toUpperCase();
      const indent = tag === "LI" || tag === "BLOCKQUOTE" ? 1 : 0;
      pending.push([child, depth + 1, indents + indent]);
    }
  }
  return false;
}

/**
 * The text under `root`, one line per block, with `<pre>` kept as written.
 * `write` gives the form each block takes.
 */
export function textOfDeeplyNested(
  root: Node,
  write: (block: string, preformatted: boolean) => string = (block) => block,
): string {
  const blocks: string[] = [];
  let parts: string[] = [];
  let preformatted = false;
  const endRun = (): void => {
    const run = parts.join("");
    // Code keeps its blank lines and spaces. The converter drops one final
    // newline from it, so this does too.
    const block = preformatted
      ? run.replace(/\n$/, "")
      : run
          .split("\n")
          .map((line) => line.replace(/\s+/g, " ").trim())
          .filter(Boolean)
          .join("\n");
    if (block) {
      blocks.push(write(block, preformatted));
    }
    parts = [];
  };
  // A block starts and ends on its own line. Code keeps every newline, so one
  // is added there only if the text so far does not already end with it.
  const breakLine = (): void => {
    const last = parts[parts.length - 1];
    if (!preformatted || (last && !last.endsWith("\n"))) {
      parts.push("\n");
    }
  };
  // A string is what to do once everything inside an element has been read.
  const pending: (Node | "line" | "pre")[] = [root];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (node === "line") {
      breakLine();
    } else if (node === "pre") {
      endRun();
      preformatted = false;
    } else if (node.nodeType === 3) {
      let text = node.textContent ?? "";
      const parent = node.parentNode as Element | null;
      // As HTML reads it, a newline right after <pre> is not content.
      if (
        parent?.tagName.toUpperCase() === "PRE" &&
        parent.firstChild === node
      ) {
        text = text.replace(/^\r?\n/, "");
      }
      if (text) {
        parts.push(preformatted ? text : text.replace(/\s+/g, " "));
      }
    } else if (node.nodeType === 1) {
      const tag = (node as Element).tagName.toUpperCase();
      if (UNREAD_TAGS.has(tag)) {
        continue;
      }
      if (tag === "PRE" && !preformatted) {
        endRun();
        preformatted = true;
        pending.push("pre");
      } else if (LINE_TAGS.has(tag)) {
        if (tag === "BR") {
          parts.push("\n");
        } else {
          breakLine();
        }
        if (node.firstChild) {
          pending.push("line");
        }
      }
      if (tag === "IMG") {
        const image = node as Element;
        const alt = image.getAttribute("alt") ?? "";
        // An image the converter writes keeps the words around it apart.
        if (alt || image.getAttribute("src")) {
          parts.push(` ${alt} `);
        }
      }
      for (let child = node.lastChild; child; child = child.previousSibling) {
        pending.push(child);
      }
    }
  }
  endRun();
  return blocks.join("\n");
}
