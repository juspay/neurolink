/**
 * HTML → markdown / text / links / metadata for the web toolkit.
 *
 * Main content is `<main>` / `<article>` / `[role=main]`, else Readability,
 * else the cleaned `<body>`. Links and metadata come from the full document.
 * The parser libraries are imported dynamically, on the first page fetch.
 */

import type {
  WebExtractedPage,
  WebPageLink,
  WebPageMetadata,
} from "../types/index.js";
import { isDeeplyNested, textOfDeeplyNested } from "./htmlDepth.js";

/** Elements that never carry page content. */
const ALWAYS_REMOVE =
  "script, style, noscript, template, iframe, object, embed, svg, canvas, link, meta";

/**
 * Navigation chrome stripped from the content (links are read before this).
 * A `<form>` that wraps the page's content (see `isContentForm`) is kept.
 */
const CHROME_REMOVE =
  'nav, header, footer, aside, form, dialog, [role="navigation"], [role="banner"], [role="contentinfo"], [role="search"], [aria-hidden="true"], [hidden]';

/** Main content must have at least this much text to be chosen over Readability. */
const MIN_MAIN_TEXT = 40;

/** `text.replace(/\n+$/, "\n")`, in time proportional to the text. */
function endWithOneNewline(text: string): string {
  let end = text.length;
  while (text[end - 1] === "\n") {
    end--;
  }
  return end < text.length ? text.slice(0, end + 1) : text;
}

const BLOCK_TAGS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "BR",
  "DD",
  "DIV",
  "DL",
  "DT",
  "FIGCAPTION",
  "FIGURE",
  "FOOTER",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HEADER",
  "HR",
  "LI",
  "MAIN",
  "OL",
  "P",
  "PRE",
  "SECTION",
  "TABLE",
  "TR",
  "UL",
]);

function absolutize(
  value: string | null | undefined,
  base: string,
): string | null {
  if (!value) {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  try {
    return new URL(trimmed, base).toString();
  } catch {
    return null;
  }
}

function attr(
  doc: Document,
  selector: string,
  name = "content",
): string | null {
  const value = doc.querySelector(selector)?.getAttribute(name);
  return value && value.trim() ? value.trim() : null;
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Plain text with block boundaries kept as line breaks. */
function toPlainText(root: Node): string {
  const parts: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === 3) {
      parts.push((node.textContent ?? "").replace(/\s+/g, " "));
      return;
    }
    if (node.nodeType !== 1) {
      return;
    }
    const tag = (node as Element).tagName.toUpperCase();
    const block = BLOCK_TAGS.has(tag);
    if (block) {
      parts.push("\n");
    }
    for (const child of Array.from(node.childNodes)) {
      walk(child);
    }
    if (block) {
      parts.push("\n");
    }
  };
  walk(root);
  return parts
    .join("")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

/**
 * Whether a `<form>` holds the page rather than a widget: it contains the
 * main region, or most of the page's text (some frameworks wrap the whole
 * body in one form).
 */
function isContentForm(form: Element, bodyTextLength: number): boolean {
  if (form.querySelector('main, article, [role="main"]')) {
    return true;
  }
  return (
    bodyTextLength > 0 &&
    collapse(form.textContent ?? "").length * 2 > bodyTextLength
  );
}

function readMetadata(doc: Document, base: string): WebPageMetadata {
  return {
    canonical: absolutize(attr(doc, 'link[rel="canonical"]', "href"), base),
    lang: doc.documentElement?.getAttribute("lang")?.trim() || null,
    ogTitle: attr(doc, 'meta[property="og:title"]'),
    ogImage: absolutize(attr(doc, 'meta[property="og:image"]'), base),
    ogDescription: attr(doc, 'meta[property="og:description"]'),
  };
}

function readLinks(doc: Document, base: string): WebPageLink[] {
  const seen = new Set<string>();
  const links: WebPageLink[] = [];
  for (const anchor of Array.from(doc.querySelectorAll("a[href]"))) {
    const href = anchor.getAttribute("href") ?? "";
    if (/^(javascript|mailto|tel|data):/i.test(href.trim())) {
      continue;
    }
    const resolved = absolutize(href, base);
    if (!resolved || !/^https?:/i.test(resolved)) {
      continue;
    }
    const withoutHash = resolved.split("#")[0] ?? resolved;
    if (seen.has(withoutHash)) {
      continue;
    }
    seen.add(withoutHash);
    links.push({ url: withoutHash, text: collapse(anchor.textContent ?? "") });
  }
  return links;
}

/** Rewrite relative href/src in the content to absolute URLs. */
function absolutizeContent(root: Element, base: string): void {
  for (const el of Array.from(root.querySelectorAll("a[href]"))) {
    const resolved = absolutize(el.getAttribute("href"), base);
    if (resolved) {
      el.setAttribute("href", resolved);
    }
  }
  for (const el of Array.from(root.querySelectorAll("img[src]"))) {
    const resolved = absolutize(el.getAttribute("src"), base);
    if (resolved) {
      el.setAttribute("src", resolved);
    }
  }
}

/**
 * An `http` address that starts a line or follows a blank, up to the next one.
 * Written as an autolink it is read as written, as text and as link target.
 */
const BARE_ADDRESS = /(?<!\S)(https?:\/\/[^\s<>\p{Cc}]*)(?!\S)/giu;

/** A renderer may decode this even inside an autolink. */
const ENTITY = /&#?[a-z0-9]+;/i;

/** Escape every inline mark that could take effect. */
function escapeInline(text: string): string {
  return (
    text
      .replace(/[\\`*[\]|~]/g, "\\$&")
      // A `_` after a letter or digit cannot open emphasis, and with no
      // opener there is nothing for it to close.
      .replace(/(?<![\p{L}\p{N}_])_+/gu, (run) => "\\_".repeat(run.length))
      // `<`, and an `&` that names an entity, are written as entities: marked
      // takes a backslash before them into a bare link and leaves them live.
      .replace(/&(?=#?[a-z0-9]+;)/gi, "&amp;")
      .replace(/</g, "&lt;")
  );
}

/** Closing marks, each with the mark that opens it. */
const OPENERS: Record<string, string> = {
  ")": "(",
  "]": "[",
  "\u201d": "\u201c",
  "\u2019": "\u2018",
  '"': '"',
  "'": "'",
};

/**
 * Where an address ends inside its token. As in GFM's bare links, punctuation
 * that ends a sentence stays outside, and so does a closing mark the token
 * never opened.
 */
function addressLength(token: string): number {
  const counts = new Map<string, number>();
  for (const mark of token) {
    counts.set(mark, (counts.get(mark) ?? 0) + 1);
  }
  let end = token.length;
  for (; end > 0; end -= 1) {
    const last = token.charAt(end - 1);
    if (".,;:!?".includes(last)) {
      continue;
    }
    const opener = OPENERS[last];
    const closers = counts.get(last) ?? 0;
    const unmatched =
      opener !== undefined &&
      (opener === last
        ? closers % 2 === 1
        : closers > (counts.get(opener) ?? 0));
    if (!unmatched) {
      break;
    }
    counts.set(last, closers - 1);
  }
  return end;
}

function writeAddress(token: string): string {
  if (ENTITY.test(token)) {
    return escapeInline(token);
  }
  const end = addressLength(token);
  return `<${token.slice(0, end)}>${escapeInline(token.slice(end))}`;
}

/** Invisible; between a `<` and what follows it, the two are no longer a tag. */
const WORD_JOINER = String.fromCharCode(0x2060);

/**
 * A `<` that could open a tag: one before a letter, `!`, `/` or `?`. The
 * exception is a whole `http(s)` address or mail address in angle brackets,
 * which stays the link it was. It may hold no quote, and a `=` only in a query
 * or fragment that has no `/`, so that no attribute it could carry has a
 * meaning.
 */
const TAG_OPENING =
  /<(?=[A-Za-z!/?])(?!(?:[Hh][Tt][Tt][Pp][Ss]?:\/\/[^\s<>"'`=?#]*(?:[?#](?:[^\s<>"'`=]*|[^\s<>"'`/]*))?|(?:mailto:)?[\w.+-]+@[\w.-]+)>)/g;

/** Markdown in which nothing from the page renders as an HTML tag. */
function showTagsAsText(markdown: string): string {
  return markdown.replace(TAG_OPENING, `<${WORD_JOINER}`);
}

/**
 * Page text as markdown that shows it literally: `<pre>` goes in a fence, as the
 * converter writes code; elsewhere marks are escaped, and addresses are links.
 */
function literalMarkdown(block: string, preformatted: boolean): string {
  if (preformatted) {
    const ticks = (block.match(/`+/g) ?? []).reduce(
      (most, run) => Math.max(most, run.length + 1),
      3,
    );
    const fence = "`".repeat(ticks);
    return `${fence}\n${showTagsAsText(block)}\n${fence}`;
  }
  return block
    .split("\n")
    .map((line) =>
      line
        // Every second part is an address.
        .split(BARE_ADDRESS)
        .map((part, i) => (i % 2 ? writeAddress(part) : escapeInline(part)))
        .join("")
        // A first mark that makes a block: heading, list, quote, rule,
        // underline or table delimiter.
        .replace(/^[#+\-=>:]/, "\\$&")
        // An ordered list marker, with text or alone.
        .replace(/^(\d+)([.)])(?= |$)/, "$1\\$2"),
    )
    .join("\n");
}

async function pickMainContent(
  doc: Document,
  html: string,
  base: string,
): Promise<Element | null> {
  const candidates = ["main", "article", '[role="main"]'];
  for (const selector of candidates) {
    const el = doc.querySelector(selector);
    if (el && collapse(el.textContent ?? "").length >= MIN_MAIN_TEXT) {
      return el;
    }
  }
  // No marked-up main region: let Readability score the page.
  try {
    const [{ parseHTML }, { Readability }] = await Promise.all([
      import("linkedom"),
      import("@mozilla/readability"),
    ]);
    const { document: scratch } = parseHTML(html);
    const article = new Readability(scratch, { charThreshold: 200 }).parse();
    // A deeply nested page takes an article of any length, because its body
    // still holds what Readability leaves out, such as text hidden by a style.
    const least = isDeeplyNested(doc.body) ? 1 : MIN_MAIN_TEXT;
    if (
      article?.content &&
      collapse(article.textContent ?? "").length >= least
    ) {
      const { document: holder } = parseHTML(
        `<!doctype html><html><body>${article.content}</body></html>`,
      );
      absolutizeContent(holder.body, base);
      return holder.body;
    }
  } catch {
    // Readability is a best-effort refinement; the cleaned body follows.
  }
  // Not for a deeply nested page: the unfiltered body is not a substitute.
  if (isDeeplyNested(doc.body)) {
    throw new Error("No article could be picked out of a deeply nested page");
  }
  return doc.body;
}

/** Parse an HTML document and derive every representation the toolkit returns. */
export async function extractFromHtml(
  html: string,
  pageUrl: string,
): Promise<WebExtractedPage> {
  const [{ parseHTML }, turndownModule] = await Promise.all([
    import("linkedom"),
    import("./vendor/turndown.cjs"),
  ]);
  const TurndownService = turndownModule.default;
  const { document: doc } = parseHTML(html);

  const baseHref = doc.querySelector("base[href]")?.getAttribute("href");
  const base = absolutize(baseHref, pageUrl) ?? pageUrl;

  const metadata = readMetadata(doc, base);
  const title =
    collapse(doc.querySelector("title")?.textContent ?? "") ||
    metadata.ogTitle ||
    null;
  const description =
    attr(doc, 'meta[name="description"]') ?? metadata.ogDescription;
  const links = readLinks(doc, base);

  for (const el of Array.from(doc.querySelectorAll(ALWAYS_REMOVE))) {
    el.remove();
  }
  const bodyTextLength = collapse(doc.body?.textContent ?? "").length;
  for (const el of Array.from(doc.querySelectorAll(CHROME_REMOVE))) {
    const tag = el.tagName.toUpperCase();
    // Keep a header that sits inside the main content (article headers).
    if (tag === "HEADER" && el.closest("main, article")) {
      continue;
    }
    if (tag === "FORM" && isContentForm(el, bodyTextLength)) {
      continue;
    }
    el.remove();
  }
  absolutizeContent(doc.documentElement, base);

  const main = await pickMainContent(doc, doc.toString(), base);
  const turndown = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    emDelimiter: "_",
  });
  turndown.remove(["script", "style", "noscript"]);
  // Turndown pads list markers to four columns ("-   item"); emit the
  // compact CommonMark form ("- item", "1. item") instead.
  // Each item's place in its list, worked out once per list.
  const positions = new WeakMap<Element, number>();
  turndown.addRule("compactListItem", {
    filter: "li",
    replacement(content, node) {
      const item = node as Element;
      const parent = item.parentNode as Element | null;
      let prefix = "- ";
      if (parent && parent.nodeName === "OL") {
        const start = Number(parent.getAttribute("start") ?? "1") || 1;
        if (!positions.has(item)) {
          Array.from(parent.children).forEach((child, index) =>
            positions.set(child, index),
          );
        }
        prefix = `${start + (positions.get(item) ?? 0)}. `;
      }
      const body = endWithOneNewline(content.replace(/^\n+/, "")).replace(
        /\n(?!$)/g,
        `\n${" ".repeat(prefix.length)}`,
      );
      const trailer = item.nextSibling && !body.endsWith("\n") ? "\n" : "";
      return prefix + body + trailer;
    },
  });

  let markdown = "";
  let text = "";
  if (main && isDeeplyNested(main)) {
    text = textOfDeeplyNested(main);
    markdown = textOfDeeplyNested(main, literalMarkdown);
  } else if (main) {
    markdown = showTagsAsText(
      turndown
        .turndown(main.innerHTML)
        .replace(/\n{3,}/g, "\n\n")
        .trim(),
    );
    text = toPlainText(main);
  }

  return {
    title,
    description,
    markdown,
    html,
    text,
    links,
    metadata,
  };
}

// The second branch of each link pattern takes a failed `[` run whole: every
// `[` inside it would fail at the same place, so none of them needs a try of
// its own.

/** Rough markdown → text for backends that return only markdown. */
export function markdownToText(markdown: string): string {
  return (
    markdown
      .replace(
        /!\[([^\]]*)\]\([^)]*\)|!\[[^\]]*(?:\]\([^)]*$)?/g,
        (match, label: string | undefined) => label ?? match,
      )
      .replace(
        /\[([^\]]*)\]\([^)]*\)|\[[^\]]*(?:\]\([^)]*$)?/g,
        (match, label: string | undefined) => label ?? match,
      )
      .replace(/^#{1,6}\s+/gm, "")
      .replace(/[*_`]{1,3}([^*_`]+)[*_`]{1,3}/g, "$1")
      // The marker is optional so that a run of blank lines is consumed once.
      .replace(/^\s*(?:([-*+])\s+)?/gm, (match, marker: string | undefined) =>
        marker ? "" : match,
      )
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}

/**
 * `[label](url "title")` links that are not images, as `[label, url]`.
 *
 * Written as a scan because many unfinished links can run into one long URL:
 * where that run stops is found once and reused.
 */
function* markdownLinks(markdown: string): Generator<[string, string]> {
  const opener = /(?<!!)\[([^\]]*)(\]\()?/g;
  const stop = /[)\s]/g;
  const tail = /(?:\s+"[^"]*")?\)/y;
  let stopAt = -1;
  let failedAt = -1;
  let match: RegExpExecArray | null;
  while ((match = opener.exec(markdown)) !== null) {
    if (!match[2]) {
      continue;
    }
    const urlStart = opener.lastIndex;
    if (stopAt < urlStart) {
      stop.lastIndex = urlStart;
      stopAt = stop.exec(markdown)?.index ?? markdown.length;
    }
    if (stopAt === urlStart || stopAt === failedAt) {
      continue;
    }
    tail.lastIndex = stopAt;
    if (!tail.test(markdown)) {
      failedAt = stopAt;
      continue;
    }
    yield [match[1] ?? "", markdown.slice(urlStart, stopAt)];
    opener.lastIndex = tail.lastIndex;
  }
}

/** Links out of markdown, for backends that return no link list. */
export function linksFromMarkdown(
  markdown: string,
  base: string,
): WebPageLink[] {
  const seen = new Set<string>();
  const links: WebPageLink[] = [];
  for (const [label, url] of markdownLinks(markdown)) {
    const resolved = absolutize(url, base);
    if (!resolved || !/^https?:/i.test(resolved)) {
      continue;
    }
    const withoutHash = resolved.split("#")[0] ?? resolved;
    if (!seen.has(withoutHash)) {
      seen.add(withoutHash);
      links.push({ url: withoutHash, text: collapse(label) });
    }
  }
  return links;
}
