#!/usr/bin/env tsx
/**
 * Continuous Test Suite — Web toolkit (offline half)
 *
 * `createWebTools()` and `WebFetcherRegistry` from the built package
 * (`../dist/index.js`). Every request goes to in-process loopback fixtures,
 * so the suite is declared `offline`. The live webExtract case is in
 * continuous-test-suite-web-toolkit-live.ts.
 *
 * Run: pnpm run build && pnpm run test:web-toolkit
 */

import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import {
  createWebTools,
  NeuroLink,
  WebFetcherRegistry,
} from "../dist/index.js";
import { assertDistFresh } from "./helpers/distFreshness.js";
import { assert, assertEqual, defineSuite } from "./helpers/harness.js";
import { assertLinearGrowth } from "./helpers/linearGrowth.js";
import {
  chatCompletion,
  mockOpenAICredentials,
  startScriptedChatServer,
} from "./helpers/mockChatServer.js";
import {
  SLOW_PAGE_COUNT,
  SLOW_PAGE_DELAY_MS,
  startWebSiteFixture,
  startWebVendorMock,
  type WebFixtureReply,
} from "./helpers/webFixtureServer.js";

assertDistFresh();

process.env.NEUROLINK_SKIP_MCP = "true";

const { test, runSuite } = defineSuite("Web toolkit", { offline: true });

// Results are plain objects; the suite reads them loosely.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

// A second origin: the first site's /moved redirects to it.
const site2 = await startWebSiteFixture();
const site = await startWebSiteFixture({ movedTo: site2.origin });
const vendor = await startWebVendorMock();
const O = site.origin;
const O2 = site2.origin;

/** A page with the kinds of blank space real pages have. */
const ORDINARY_HTML = [
  "<ul>\n  <li>one\n    <ol start='3'>\n      <li><p>deep<br>two lines</p></li>\n    </ol>\n  </li>\n</ul>",
  "<table>\n <tr><th>Name</th><th>Value</th></tr>\n <tr><td>a&nbsp;&nbsp;b</td><td>x&#8203;y</td></tr>\n</table>",
  "<pre><code class='language-js'>if (x) {\n\n\n    return  1;\n}</code></pre>",
  "<p>spaced&nbsp;&nbsp;&nbsp;&nbsp;out <b> bold </b><i></i> <span>&nbsp;</span> end<br><br><br>after</p>",
  "<blockquote>\n  <p>quoted</p>\n</blockquote>",
].join("\n");
const ORDINARY_MARKDOWN =
  "word word word word word word word word word word word word word word word word word word word word\n\n- one\n  3. deep  \n     two lines\n\nName\n\nValue\n\na\u00a0\u00a0b\n\nx\u200by\n\n```js\nif (x) {\n\n\n    return  1;\n}\n```\n\nspaced\u00a0\u00a0\u00a0\u00a0out **bold** \u00a0 end  \n  \n  \nafter\n\n> quoted";

const local = (extra: Record<string, unknown> = {}) =>
  createWebTools({ allowPrivateNetwork: true, timeoutMs: 10_000, ...extra });

/** `host:port` of an origin, the form `allowedPrivateHosts` takes. */
const hostOf = (origin: string): string => new URL(origin).host;

/** A loopback port nothing listens on. */
async function unusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function fetchPage(
  tools: ReturnType<typeof createWebTools>,
  args: Record<string, unknown>,
): Promise<Loose> {
  return tools.webFetch.execute(args);
}

await runSuite(async () => {
  await test("webFetch: markdown keeps headings and absolute links, strips chrome and scripts", async () => {
    const r: Loose = await fetchPage(local(), { url: `${O}/` });
    assert(
      r.success === true,
      `webFetch failed: ${r.error ? "error returned" : "no success flag"}`,
    );
    const md: string = r.markdown;
    assert(md.includes("# Welcome Home"), "h1 missing from markdown");
    assert(md.includes("## Features"), "h2 missing from markdown");
    assert(
      md.includes(`[About us](${O}/about)`),
      "relative link not made absolute in markdown",
    );
    assert(md.includes("- Fast"), "list item missing");
    for (const chrome of [
      "SCRIPT-BODY-ONLY",
      "STYLE-BODY-ONLY",
      "NAVLINK-ONLY",
      "FOOTER-CHROME-ONLY",
      "HEADER-CHROME-ONLY",
    ]) {
      assert(
        !md.includes(chrome),
        `chrome/script marker leaked into markdown: ${chrome}`,
      );
    }
    assertEqual(r.status, 200);
    assertEqual(r.fetchedWith, "builtin");
    assertEqual(r.truncated, false);
    assertEqual(r.title, "Welcome Home | Fixture");
    assertEqual(r.description, "The fixture home page.");
    assert(
      r.html === undefined && r.text === undefined,
      "only the requested format is returned",
    );
  });

  await test("webFetch: metadata (canonical, lang, OG) and links", async () => {
    const r: Loose = await fetchPage(local(), { url: `${O}/` });
    assert(r.success === true, "webFetch failed");
    assertEqual(r.metadata.canonical, `${O}/`);
    assertEqual(r.metadata.lang, "en");
    assertEqual(r.metadata.ogTitle, "Fixture OG Title");
    assertEqual(r.metadata.ogDescription, "Fixture OG description.");
    assertEqual(r.metadata.ogImage, `${O}/img/og.png`);
    assertEqual(
      Object.keys(r.metadata).sort().join(","),
      "canonical,lang,ogDescription,ogImage,ogTitle",
      "metadata carries unexpected fields",
    );
    const urls: string[] = r.links.map((l: Loose) => l.url);
    assert(urls.includes(`${O}/about`), "about link missing");
    assert(
      new Set(urls).has("https://example.org/elsewhere"),
      "external link missing",
    );
    assert(
      urls.includes(`${O}/docs/a`),
      "tracking params / fragment not normalised away",
    );
    assert(
      !urls.some((u) => /^(?:javascript|data|vbscript):/i.test(u)),
      "javascript: link kept",
    );
    const about = r.links.find((l: Loose) => l.url === `${O}/about`);
    assertEqual(about.text, "About us");
  });

  await test("webFetch: text and html formats", async () => {
    const tools = local();
    const text: Loose = await fetchPage(tools, {
      url: `${O}/`,
      format: "text",
    });
    assert(text.success === true, "text fetch failed");
    assert(text.text.includes("Welcome Home\n"), "text keeps block boundaries");
    assert(
      !text.text.includes("#"),
      "text format must not carry markdown syntax",
    );
    assert(!text.text.includes("SCRIPT-BODY-ONLY"), "script in text");
    const html: Loose = await fetchPage(tools, {
      url: `${O}/`,
      format: "html",
    });
    assert(html.success === true, "html fetch failed");
    assert(
      html.html.includes("<h1>Welcome Home</h1>"),
      "raw html not returned",
    );
    const plain: Loose = await fetchPage(tools, { url: `${O}/plain.txt` });
    assert(
      plain.success === true && plain.markdown === "Just plain text.",
      "text/plain body not passed through",
    );
  });

  await test("webFetch: page without <main> is reduced by Readability", async () => {
    const r: Loose = await fetchPage(local(), { url: `${O}/no-main` });
    assert(r.success === true, "fetch failed");
    assert(
      r.markdown.includes("Article Without Main"),
      "article heading missing",
    );
    assert(r.markdown.includes("no main element"), "article text missing");
  });

  // --- Large pages --------------------------------------------------------
  // For these shapes of large page, four times the input must take less than
  // eight times as long to convert to markdown.
  {
    const nbsp = String.fromCharCode(0xa0);
    const pages = new Map<string, string>();
    const site = createHttpServer((req, res) => {
      const page = pages.get(req.url ?? "");
      res.writeHead(page ? 200 : 404, { "content-type": "text/html" });
      res.end(page ?? "");
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    site.unref();
    const address = site.address();
    const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    let served = 0;
    const markdownOf = async (body: string): Promise<string> => {
      const path = `/large-${served++}`;
      pages.set(
        path,
        `<html><body><main><p>${"word ".repeat(20)}</p>${body}</main></body></html>`,
      );
      const r = await fetchPage(
        local({ respectRobotsTxt: false, maxChars: 2_000_000 }),
        { url: base + path },
      );
      return r.markdown;
    };

    /** `count` copies of `item`, the last one marked. */
    const rows = (item: (text: string) => string, count: number): string =>
      `${item("x").repeat(count - 1)}${item("last")}`;
    const fill = (item: (text: string) => string, length: number): string =>
      rows(item, Math.ceil(length / item("x").length));

    for (const [name, size, wrap] of [
      ["paragraphs", 256, (n: number) => fill((t) => `<p>${t}</p>`, n)],
      [
        "bullet list items",
        256,
        (n: number) => `<ul>${fill((t) => `<li>${t}</li>`, n)}</ul>`,
      ],
      [
        "numbered list items",
        64,
        (n: number) => `<ol>${fill((t) => `<li>${t}</li>`, n)}</ol>`,
      ],
      [
        "inline elements side by side",
        256,
        (n: number) => `<p>${fill((t) => `<b>${t}</b>`, n)}</p>`,
      ],
      [
        "table cells",
        256,
        (n: number) =>
          `<table><tr>${fill((t) => `<td>${t}</td>`, n)}</tr></table>`,
      ],
      [
        "blank lines in a code block",
        32,
        (n: number) => `<pre><code>first${"\n".repeat(n)}last</code></pre>`,
      ],
      [
        "blank lines split by empty elements",
        32,
        (n: number) =>
          `<pre><code>first${`${"\n".repeat(50)}<b></b>`.repeat(Math.ceil(n / 57))}last</code></pre>`,
      ],
      [
        "non-breaking spaces in a paragraph",
        32,
        (n: number) => `<p>first${nbsp.repeat(n)}last</p>`,
      ],
      [
        "line break elements",
        32,
        (n: number) => `<p>first${"<br>".repeat(Math.ceil(n / 4))}last</p>`,
      ],
      [
        "code spans written against each other",
        32,
        (n: number) =>
          `<p>&lt; ${fill((t) => `<code>${t}</code><b>y</b>`, n)}</p>`,
      ],
      [
        "code blocks in a numbered list",
        64,
        (n: number) =>
          `<ol>${fill((t) => `<li><pre><code>${t}</code></pre></li>`, n)}</ol>`,
      ],
      [
        "a long word in inline code after a line break",
        32,
        (n: number) => `<p><code><br>${"a".repeat(n)}last</code></p>`,
      ],
    ] as const) {
      await test(`webFetch: ${name}: 4x the input takes under 8x the time`, async () => {
        const measure = () =>
          assertLinearGrowth(size * 1024, async (length) => {
            const markdown = await markdownOf(wrap(length));
            return markdown.includes("last");
          });
        // Measured again after a failure: a busy machine can stall one run,
        // while quadratic work is over the limit both times.
        await measure().catch(measure);
      });
    }

    await test("webFetch: a long blank run is kept whole", async () => {
      const gap = async (body: string): Promise<number> => {
        const markdown = await markdownOf(body);
        const found = /first(\s*)last/.exec(markdown);
        return found?.[1]?.length ?? -1;
      };
      const run = " ".repeat(5000);
      assertEqual(await gap(`<pre><code>first${run}last</code></pre>`), 5000);
      assertEqual(await gap(`<p>first${nbsp.repeat(5000)}last</p>`), 5000);
    });

    await test("webFetch: a long numbered list keeps its numbers", async () => {
      const items = fill((t) => `<li>${t}</li>`, 20_000);
      const markdown = await markdownOf(`<ol start="7">${items}</ol>`);
      const count = Math.ceil(20_000 / "<li>x</li>".length);
      assert(markdown.includes("\n7. x\n8. x\n"), "the list starts wrongly");
      assert(
        markdown.endsWith(`\n${count + 6}. last`),
        "the last number is wrong",
      );
    });

    await test("webFetch: deeply nested elements still convert", async () => {
      const depth = 500;
      const markdown = await markdownOf(
        `${"<div>".repeat(depth)}deep${"</div>".repeat(depth)}`,
      );
      assert(markdown.includes("deep"), "the nested text is missing");
    });

    await test("webFetch: ordinary blank space converts as before", async () => {
      const markdown = await markdownOf(ORDINARY_HTML);
      assertEqual(markdown, ORDINARY_MARKDOWN);
    });

    // --- Deeply nested pages ----------------------------------------------
    // Past a set depth the content comes back as its text, not as markdown.
    const nest = (
      open: string,
      close: string,
      depth: number,
      inner: string,
    ): string => `${open.repeat(depth)}${inner}${close.repeat(depth)}`;
    const deep = (inner: string): string =>
      nest("<div>", "</div>", 3000, inner);
    const assertInOrder = (text: string, words: string[]): void => {
      let from = 0;
      for (const word of words) {
        const at = text.indexOf(word, from);
        assert(at >= 0, `${word} is missing or out of order`);
        from = at + word.length;
      }
    };
    const pageOf = async (
      html: string,
      format: "markdown" | "text" = "markdown",
    ): Promise<string> => {
      const path = `/nested-${served++}`;
      pages.set(path, html);
      const r = await fetchPage(local({ respectRobotsTxt: false }), {
        url: base + path,
        format,
      });
      assert(r.success === true, "the page was not fetched");
      return String(r[format]);
    };
    const sentence =
      "A sentence of the article, long enough to be kept, here. ";
    const paragraph = `<p>${sentence.repeat(6)}</p>`;

    for (const [name, open, close] of [
      ["divs", "<div>", "</div>"],
      ["inline elements", "<span>", "</span>"],
      ["lists", "<ul><li>", "</li></ul>"],
      ["quotes", "<blockquote>", "</blockquote>"],
      ["tables", "<table><tr><td>", "</td></tr></table>"],
    ] as const) {
      await test(`webFetch: deeply nested ${name} come back with all their text`, async () => {
        const inner = "<p>first words</p><p>second words</p>";
        const markdown = await markdownOf(
          `<p>before</p>${nest(open, close, 3000, inner)}<p>after</p>`,
        );
        assertInOrder(markdown, ["before", "first words", "second words"]);
        assertInOrder(markdown, ["second words", "after"]);
        assert(!markdown.includes("wordssecond"), "two blocks were joined");
      });
    }

    await test("webFetch: deep content needs no <body> tag around it", async () => {
      const main = `<main><p>${sentence}</p>${deep("<p>inner words</p>")}</main>`;
      for (const html of [
        `<html><head></head>${main}</html>`,
        `<html><head></head><body></body>${main}</html>`,
        main,
      ]) {
        assertInOrder(await pageOf(html), ["long enough", "inner words"]);
      }
    });

    await test("webFetch: deep content keeps blocks and link edges apart", async () => {
      const markdown = await markdownOf(
        deep(
          "<center>alpha</center><center>beta</center><fieldset>gamma</fieldset><fieldset>delta</fieldset>" +
            '<p>see<a href="/target"> more </a>now, o<b>n</b>e</p><table><tr><td>left</td><td>right</td></tr></table><img src="/i.png" alt="a picture">',
        ),
      );
      for (const pair of [/alpha\s+beta/, /gamma\s+delta/, /left\s+right/]) {
        assert(pair.test(markdown), `${pair.source} were joined`);
      }
      assert(markdown.includes("see more now, one"), "the line was changed");
      assert(markdown.includes("a picture"), "the image text is missing");
    });

    await test("webFetch: deep content keeps the lines of a <pre>", async () => {
      const markdown = await markdownOf(
        deep("<pre>line one\n    line two <b>bold</b>\n</pre><p>after</p>"),
      );
      assert(
        markdown.includes("```\nline one\n    line two bold\n```\nafter"),
        "the preformatted text changed",
      );
    });

    await test("webFetch: deep content leaves out what markdown leaves out", async () => {
      const markdown = await markdownOf(
        deep(
          "<p>shown</p><script>SCRIPTED</script><style>STYLED</style><noscript>FALLBACK</noscript><!--COMMENTED-->",
        ),
      );
      assert(markdown.includes("shown"), "the text is missing");
      assert(
        !/SCRIPTED|STYLED|FALLBACK|COMMENTED/.test(markdown),
        "unshown content came through",
      );
    });

    await test("webFetch: a nested page without <main> keeps hidden content out", async () => {
      const hidden = ['style="display:none"', 'class="comment"']
        .map((mark) => `<div ${mark}><p>UNSEEN, ${sentence}</p></div>`)
        .join("");
      for (const body of [
        `${paragraph}${paragraph}${nest("<div>", "</div>", 600, hidden)}`,
        `${paragraph}${nest("<ul><li>", "</li></ul>", 60, hidden)}${paragraph}`,
      ]) {
        for (const format of ["markdown", "text"] as const) {
          const out = await pageOf(`<html><body>${body}</body></html>`, format);
          assert(out.includes("long enough to be kept"), "the article is gone");
          assert(!out.includes("UNSEEN"), "hidden content came through");
        }
      }
    });

    await test("webFetch: an article that cannot be picked out is not replaced by the unfiltered body", async () => {
      const path = "/nested-unread";
      const inner = `<p>${nest("<span>", "</span>", 8000, sentence.repeat(6))}</p>`;
      pages.set(
        path,
        `<html><body><div>${inner}<div class="comment">UNSEEN, ${sentence}</div></div></body></html>`,
      );
      const r = await fetchPage(local({ respectRobotsTxt: false }), {
        url: base + path,
      });
      // Either outcome is right: a reason for the failure, or the article.
      if (r.success === false) {
        assert(
          typeof r.error === "string" && r.error !== "",
          "no reason given",
        );
      } else {
        assert(
          !r.markdown.includes("UNSEEN"),
          "unfiltered content came through",
        );
        assert(r.markdown.includes(sentence.trim()), "the article is missing");
      }
    });

    await test("webFetch: markdown is kept up to 400 elements deep", async () => {
      // The bold text sits `depth` elements below <main>.
      for (const [depth, kept] of [
        [399, true],
        [400, true],
        [401, false],
      ] as const) {
        const markdown = await markdownOf(
          nest("<div>", "</div>", depth - 2, "<p><strong>edge</strong></p>"),
        );
        assert(markdown.includes("edge"), `${depth}: the text is missing`);
        assertEqual(markdown.includes("**edge**"), kept);
      }
    });

    await test("webFetch: lists and quotes nested far keep the output small", async () => {
      const paragraphs = "<p>item</p>".repeat(500);
      for (const [open, close] of [
        ["<ul><li>", "</li></ul>"],
        ["<blockquote>", "</blockquote>"],
      ] as const) {
        const body = nest(open, close, 100, paragraphs);
        const markdown = await markdownOf(body);
        assertEqual(markdown.split("item").length - 1, 500);
        assert(
          markdown.length < body.length,
          `${body.length} characters gave ${markdown.length}`,
        );
      }
    });

    await test("webFetch: lists and quotes within the limit keep their markdown", async () => {
      const list = await markdownOf(nest("<ul><li>x", "</li></ul>", 32, ""));
      assert(
        list.includes(`\n${"  ".repeat(31)}- x`),
        "the list lost its form",
      );
      const quote = await markdownOf(
        nest("<blockquote>", "</blockquote>", 32, "<p>quoted</p>"),
      );
      assert(
        quote.includes(`${"> ".repeat(32)}quoted`),
        "the quote lost its form",
      );
    });

    await test("webFetch: deep content does not turn into markdown syntax", async () => {
      const written = "![x](http://h/p.png) [y](http://h/q) **z** `w`";
      const escaped =
        "!\\[x\\](http://h/p.png) \\[y\\](http://h/q) \\*\\*z\\*\\* \\`w\\`";
      const html = `<html><body><main><p>${sentence}</p>${deep(`<p>${written}</p><p># not a heading</p>`)}</main></body></html>`;
      const markdown = await pageOf(html);
      assert(markdown.includes(escaped), "the text is live markdown");
      assert(markdown.includes("\n\\# not a heading"), "a heading was made");
      assert(
        (await pageOf(html, "text")).includes(written),
        "text was changed",
      );
    });

    await test("webFetch: deep <pre> content is fenced, as written", async () => {
      const pre =
        "<pre>    *literal*\n\ttab\n1) item\n&lt;b&gt;x&lt;/b&gt;\n```\nend</pre>";
      const markdown = await markdownOf(
        deep(`<p>before</p>${pre}<p>after</p>`),
      );
      const written = "    *literal*\n\ttab\n1) item\n<b>x</b>\n```\nend";
      assert(
        markdown.includes(`before\n\`\`\`\`\n${written}\n\`\`\`\`\nafter`),
        "the <pre> is not fenced as written",
      );
    });

    await test("webFetch: deep text cannot become a list or HTML", async () => {
      const markdown = await markdownOf(
        deep(
          "<p>1) item</p><p>2)</p><p>&lt;b&gt;x&lt;/b&gt; &amp;amp; <code>&lt;i&gt;</code></p>",
        ),
      );
      for (const line of [
        "1\\) item",
        "2\\)",
        "&lt;b>x&lt;/b> &amp;amp; &lt;i>",
      ]) {
        assert(markdown.includes(`\n${line}`), `live markdown: ${line}`);
      }
    });

    await test("webFetch: no line of deep text is read as markdown", async () => {
      // [construct, page text, markdown that shows it literally]
      const cases: [string, string, string][] = [
        ["ATX heading", "# heading", "\\# heading"],
        ["empty ATX heading", "#", "\\#"],
        ["empty level 6 heading", "######", "\\######"],
        ["text before setext", "title", "title"],
        ["setext =", "===", "\\==="],
        ["single =", "=", "\\="],
        ["setext -", "---", "\\---"],
        ["single -", "-", "\\-"],
        ["break ***", "***", "\\*\\*\\*"],
        ["break ___", "___", "\\_\\_\\_"],
        ["spaced break *", "* * *", "\\* \\* \\*"],
        ["spaced break -", "- - -", "\\- - -"],
        ["bullet -", "- x", "\\- x"],
        ["bullet +", "+ x", "\\+ x"],
        ["empty bullet +", "+", "\\+"],
        ["bullet *", "* x", "\\* x"],
        ["empty bullet *", "*", "\\*"],
        ["ordered .", "1. x", "1\\. x"],
        ["empty ordered .", "1.", "1\\."],
        ["ordered )", "10) x", "10\\) x"],
        ["empty ordered )", "2)", "2\\)"],
        ["quote", "> q", "\\> q"],
        ["empty quote", ">", "\\>"],
        ["backtick fence", "```js", "\\`\\`\\`js"],
        ["tilde fence", "~~~", "\\~\\~\\~"],
        ["HTML block", "<div>", "&lt;div>"],
        ["HTML comment", "<!-- c -->", "&lt;!-- c -->"],
        [
          "link definition",
          "[x]: http://h.test/u",
          "\\[x\\]: <http://h.test/u>",
        ],
        ["table row", "|a|b|", "\\|a\\|b\\|"],
        ["delimiter row", "--- | ---", "\\--- \\| ---"],
        ["delimiter :-", ":--", "\\:--"],
        ["delimiter -:", "--:", "\\--:"],
        ["task item", "- [ ] t", "\\- \\[ \\] t"],
        ["emphasis", "*a* _b_", "\\*a\\* \\_b_"],
        ["strikethrough", "~~a~~ ~b~", "\\~\\~a\\~\\~ \\~b\\~"],
        ["code span", "`a`", "\\`a\\`"],
        ["link", "[a](http://h.test/)", "\\[a\\](http://h.test/)"],
        ["image", "![a](http://h.test/p)", "!\\[a\\](http://h.test/p)"],
        ["angle autolink", "<a@b.test>", "&lt;a@b.test>"],
        ["named entity", "&amp; &copy;", "&amp;amp; &amp;copy;"],
        ["numeric entity", "&#35;", "&amp;#35;"],
        ["raw tag", "<b>x</b>", "&lt;b>x&lt;/b>"],
        ["backslash escape", "\\* \\#", "\\\\\\* \\\\#"],
        ["backslash hard break", "end\\", "end\\\\"],
        ["tildes after a slash", "a/~b c/~d", "a/\\~b c/\\~d"],
        ["underscores at word edges", "_a_ a_ b __a__", "\\_a_ a_ b \\_\\_a__"],
        // A `~` is escaped everywhere, in an address too.
        ["struck address", "~~http://a.test~~", "\\~\\~http://a.test\\~\\~"],
        [
          "address inside a word",
          "abchttp://h.test~~x~~",
          "abchttp://h.test\\~\\~x\\~\\~",
        ],
        // Left as written, so an address or a name is not changed.
        ["underscores inside words", "a_b_c a__b__c", "a_b_c a__b__c"],
        // An address standing on its own is an autolink: what is between the
        // brackets is read as written, as the text and as the link target.
        ...[
          "http://h.test/~me",
          "HTTPS://H.TEST/a_b?x=*y*&z=1",
          "https://en.example/wiki/Foo_(bar)",
          "http://h.test/[1]|`2`\\3",
          "http://h.test/?q='a'",
          "http://hé.test/ü~%7E",
        ].map((url): [string, string, string] => [
          `address ${url}`,
          url,
          `<${url}>`,
        ]),
        [
          "two addresses",
          "http://h.test/~a_ and http://h.test/b~_",
          "<http://h.test/~a_> and <http://h.test/b~_>",
        ],
        // A tag stays text even where a renderer takes what is before it for a
        // link, and an address with `<` or `>` is never written in brackets.
        [
          "tag after a www address",
          "www.a.test<img src=x onerror=alert(1)>",
          "www.a.test&lt;img src=x onerror=alert(1)>",
        ],
        [
          "tag after >",
          "http://x><img src=x onerror=alert(1)>",
          "http://x>&lt;img src=x onerror=alert(1)>",
        ],
        [
          "tag after a joined address",
          "see:http://x<svg onload=alert(1)>",
          "see:http://x&lt;svg onload=alert(1)>",
        ],
        ["address with >", "http://h.test/a>b", "http://h.test/a>b"],
        // Punctuation that ends a sentence or closes a bracket is not part of
        // the address.
        [
          "address ending a sentence",
          "see http://h.test/page.",
          "see <http://h.test/page>.",
        ],
        [
          "address before marks",
          "http://h.test/a?!;:,",
          "<http://h.test/a>?!;:,",
        ],
        ["unmatched )", "see http://h.test/a).", "see <http://h.test/a>)."],
        ["unmatched ]", "http://h.test/a]", "<http://h.test/a>\\]"],
        ["unmatched quote", 'http://h.test/a"', '<http://h.test/a>"'],
        [
          "matched and unmatched )",
          "https://en.example/wiki/Foo_(bar)).",
          "<https://en.example/wiki/Foo_(bar)>).",
        ],
        // Not standing on its own, or not safe in brackets: escaped.
        ["address in brackets", "(http://h.test/~a)", "(http://h.test/\\~a)"],
        ["www address", "www.h.test/~me", "www.h.test/\\~me"],
        ["address with <", "http://h.test/~<b>", "http://h.test/\\~&lt;b>"],
        [
          "address with an entity",
          "http://h.test/?q=&amp;x",
          "http://h.test/?q=&amp;amp;x",
        ],
        ["lone &", "AT&T", "AT&T"],
      ];
      const escapeHtml = (text: string): string =>
        text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
      const markdown = await markdownOf(
        deep(cases.map(([, text]) => `<p>${escapeHtml(text)}</p>`).join("")),
      );
      const lines = markdown.split("\n").slice(-cases.length);
      cases.forEach(([construct, , expected], i) => {
        assert(lines[i] === expected, `${construct}: not literal`);
      });
    });

    await test("webFetch: deep <pre> content keeps its blank lines and spaces", async () => {
      // As HTML reads it, a newline right after <pre> is not content.
      const markdown = await markdownOf(
        deep(
          "<pre><code>\nalpha  \n\n</code></pre><pre>\nbeta  </pre><p>after</p>",
        ),
      );
      assert(
        markdown.includes("```\n\nalpha  \n\n```\n```\nbeta  \n```\nafter"),
        "the preformatted text changed",
      );
    });

    await test("webFetch: block children of a deep <pre> give one line each", async () => {
      const markdown = await markdownOf(
        deep(
          "<pre><div>a</div><div></div><div>b<br></div><div>c<br><br>d</div></pre><p>after</p>",
        ),
      );
      assert(
        markdown.includes("```\na\nb\nc\n\nd\n```\nafter"),
        "lines were added or lost",
      );
    });

    await test("webFetch: no tag in deep text is left open to a renderer", async () => {
      const texts = [
        "www.a.test<img src=x onerror=alert(1)>",
        "WWW.A.TEST<IMG SRC=x>",
        "http://x><img src=x onerror=alert(1)>",
        "(http://x<img src=x>",
        "see:http://x<svg onload=alert(1)>",
        "http://x<b http://y>",
        "< http://x> </b>",
        "www.a.test<!--x-->",
        "www.a.test<?x?>",
        "www.a.test<![CDATA[x]]>",
        "www.a.test&lt;img src=x>",
      ];
      const markdown = await markdownOf(
        deep(
          texts
            .map(
              (t) => `<p>${t.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</p>`,
            )
            .join(""),
        ),
      );
      const outside = markdown.replace(/<https?:\/\/[^<>\s]*>/gi, "");
      assert(!/<[a-z!?/]/i.test(outside), "a tag is left as written");
      assert(
        markdown.includes("www.a.test&amp;lt;img"),
        "an entity written in the page text would be decoded",
      );
    });

    /** A deep page with no marked-up main region. */
    const bare = async (inner: string): Promise<Loose> => {
      const path = `/bare-${served++}`;
      pages.set(
        path,
        `<html><body>${nest("<div>", "</div>", 600, inner)}</body></html>`,
      );
      return fetchPage(local({ respectRobotsTxt: false }), {
        url: base + path,
      });
    };
    const hidden = `<div style="display:none">${`UNSEEN ${sentence}`.repeat(4)}</div>`;

    await test("webFetch: a short deep page gives its article, without hidden text", async () => {
      const r = await bare(`<p>Loading</p>${hidden}`);
      assertEqual(r.markdown, "Loading");
    });

    await test("webFetch: a deep page with no article is a failure, not its body", async () => {
      const r = await bare(hidden);
      assertEqual(r.success, false);
      assert(!JSON.stringify(r).includes("UNSEEN"), "hidden text came through");
    });

    await test("webFetch: deep content keeps words whole", async () => {
      const markdown = await markdownOf(
        deep(
          '<p>cus<x-mark>tom</x-mark> un<thing>known</thing> pic<img alt="">ture</p>' +
            '<p>before<img src="/i.png" alt="between">after left<img src="/i.png">right</p>',
        ),
      );
      assert(markdown.includes("custom unknown picture"), "a word was split");
      assert(
        markdown.includes("before between after left right"),
        "words were joined",
      );
    });
  }

  // --- Page text stays text -----------------------------------------------
  {
    const pages = new Map<string, string>();
    const site = createHttpServer((req, res) => {
      const page = pages.get(req.url ?? "");
      res.writeHead(page ? 200 : 404, { "content-type": "text/html" });
      res.end(page ?? "");
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    site.unref();
    const address = site.address();
    const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    const lead = "word ".repeat(20).trim();
    let served = 0;
    const markdownOf = async (body: string): Promise<string> => {
      const path = `/text-${served++}`;
      pages.set(
        path,
        `<html><body><main><p>${lead}</p>${body}</main></body></html>`,
      );
      const r = await fetchPage(local({ respectRobotsTxt: false }), {
        url: base + path,
      });
      return r.markdown.slice(lead.length).trim();
    };

    const cases: Array<[string, Array<[string, string]>]> = [
      [
        "text that looks like markup is written as text",
        [
          ["<p>&lt;b&gt;x&lt;/b&gt;</p>", "&lt;b>x&lt;/b>"],
          ["<h2>&lt;b&gt;</h2>", "## &lt;b>"],
          ["<ul><li>&lt;b&gt;</li></ul>", "- &lt;b>"],
          ["<blockquote>&lt;!-- c</blockquote>", "> &lt;!-- c"],
          ["<table><tr><td>&lt;?c</td></tr></table>", "&lt;?c"],
          ["<p><em>&lt;b&gt;</em></p>", "_&lt;b>_"],
          ['<p><a href="/x">&lt;b&gt;</a></p>', `[&lt;b>](${base}/x)`],
          ["<p>&lt;<span>b&gt;</span></p>", "&lt;b>"],
          ["<pre><span>&lt;b&gt;</span></pre>", "```\n<b>\n```"],
          ["<p>a &lt; b &amp; c, R&amp;D</p>", "a < b & c, R&D"],
        ],
      ],
      [
        "a written entity is shown as written",
        [
          ["<p>&amp;lt;b&amp;gt; &amp;#60;</p>", "&amp;lt;b&amp;gt; &amp;#60;"],
          ["<p>a&amp;nbsp;b</p>", "a&amp;nbsp;b"],
        ],
      ],
      [
        "image descriptions and titles are written as text",
        [
          [
            '<p><img src="/i.png" alt="&lt;b&gt;" title="t&#10;&lt;div&gt;"></p>',
            `![&lt;b>](${base}/i.png "t\n&lt;div>")`,
          ],
          [
            '<p><a href="/x" title="t&#10;&lt;div&gt;">y</a></p>',
            `[y](${base}/x "t\n&lt;div>")`,
          ],
          ['<p><a href="http://[&lt;b">y</a></p>', "[y](http://[%3Cb)"],
        ],
      ],
      [
        "quotes and fence marks in descriptions and addresses stay inside them",
        [
          [
            `<p><img src="/i.png" alt='x" y="z'></p>`,
            `![x&quot; y=&quot;z](${base}/i.png)`,
          ],
          [
            `<p><a href="/x" title='a\\" b'>t</a></p>`,
            `[t](${base}/x "a\\\\\\" b")`,
          ],
          [
            '<p><a href="/x" title="a&#10;~~~">t</a></p>',
            `[t](${base}/x "a\n&#126;~~")`,
          ],
          [
            '<p><img src="/i.png" alt="a&#10;~~~"></p>',
            `![a\n&#126;~~](${base}/i.png)`,
          ],
          ['<p><a href="http://[`">y</a></p>', "[y](http://[%60)"],
          ['<p><a href="http://[&#10;x">y</a></p>', "[y](http://[%0Ax)"],
        ],
      ],
      [
        "text cannot build a table or a strikethrough around code",
        [
          [
            "<p>a|b<br>:-|-<br><code>x|&lt;b&gt;</code></p>",
            "a|b  \n\\:-|-  \n`x|<b>`",
          ],
          ["<p>~x<code>&lt;b&gt;~</code></p>", "\\~x`<b>~`"],
          [
            "<p>~5 http://a.test/~u <code>x</code> ~6</p>",
            "\\~5 http://a.test/~u `x` ~6",
          ],
          ["<pre>a\n~~~</pre>", "a\n\\~~~"],
        ],
      ],
      [
        "blank lines and control characters in code are kept",
        [
          ["<pre><code>a\n\n\n\nb</code></pre>", "```\na\n\n\n\nb\n```"],
          ["<pre>&lt;b&gt;\n\n\n\nc</pre>", "```\n<b>\n\n\n\nc\n```"],
          ["<pre><code>a&#1;b</code></pre>", "```\na\u0001b\n```"],
          ["<p><code>c&#1;d</code> e&#1;f</p>", "`c\u0001d` e\u0001f"],
        ],
      ],
      [
        "a backslash before a tilde in page text stays a backslash",
        [
          ["<p>\\~a~<code>&lt;b&gt;</code></p>", "\\\\\\~a\\~`<b>`"],
          ["<p>~a~\\<code>&lt;b&gt;</code></p>", "\\~a\\~\\\\`<b>`"],
          ["<p>\\~a~ b</p>", "\\\\\\~a~ b"],
        ],
      ],
      [
        "a list keeps a start number of up to nine digits",
        [
          [
            '<ol start="999999999"><li>a</li><li>b</li></ol>',
            "999999999. a\n999999999. b",
          ],
          ['<ol start="1234567890"><li>a</li></ol>', "1. a"],
        ],
      ],
      [
        "code is left as written",
        [
          ["<p><code>&lt;b&gt; &amp;amp;</code></p>", "`<b> &amp;`"],
          [
            "<pre><code>&lt;b&gt; &amp;amp;</code></pre>",
            "```\n<b> &amp;\n```",
          ],
          ["<pre>a<br>&lt;b&gt;</pre>", "```\na\n<b>\n```"],
          ['<pre><a href="/x">&lt;b&gt;</a></pre>', `[&lt;b>](${base}/x)`],
        ],
      ],
      [
        "text in a code block stays inside it",
        [
          [
            "<pre><code>a\n  ```\n&lt;b&gt;</code></pre>",
            "````\na\n  ```\n<b>\n````",
          ],
          [
            '<pre><code class="language-a`b">&lt;b&gt;</code></pre>',
            "```a\n<b>\n```",
          ],
          [
            "<em><pre><code>&lt;b&gt;</code></pre></em>",
            "_\n\n```\n<b>\n```\n\n_",
          ],
          [
            "<h2><li><pre><code>&lt;b&gt;</code></pre></li></h2>",
            "## - \n\n  ```\n  <b>\n  ```",
          ],
          [
            '<ul><li>t<ol start="2"><li><pre><code>&lt;b&gt;</code></pre></li></ol></li></ul>',
            "- t\n  2. \n\n     ```\n     <b>\n     ```",
          ],
          [
            '<ol start="1.5"><li><pre><code>&lt;b&gt;</code></pre></li></ol>',
            "1. ```\n   <b>\n   ```",
          ],
          [
            "<code><pre><code>&lt;b&gt;</code></pre></code>",
            "`   ``` <b> ```   `",
          ],
          [
            "<pre>~~~</pre><pre><code>~~~\n&lt;b&gt;</code></pre>",
            "\\~~~\n\n```\n~~~\n<b>\n```",
          ],
        ],
      ],
      [
        "a code span does not join what comes before it",
        [
          [
            "<p><span>www.a.test</span><code>&lt;b&gt;</code></p>",
            "www.a.test `<b>`",
          ],
          ["<p><code>a</code><code>&lt;b&gt;</code></p>", "`a` `<b>`"],
          ["<p>~<code>&lt;b&gt;</code></p>", "\\~`<b>`"],
          ["~<code>&lt;b&gt;</code>", "\\~`<b>`"],
          ["<p><code>&lt;b&gt;</code><code>a</code></p>", "`<b>` `a`"],
          [
            '<p><a href="/x" title="`">y</a> <code>&lt;b&gt;</code></p>',
            `[y](${base}/x "\\\`") \`<b>\``,
          ],
        ],
      ],
    ];
    for (const [name, pairs] of cases) {
      await test(`webFetch: ${name}`, async () => {
        for (const [index, [body, expected]] of pairs.entries()) {
          const markdown = await markdownOf(body);
          assert(markdown === expected, `case ${index} differs`);
        }
      });
    }
  }

  await test("webFetch: follows a redirect and reports the final URL", async () => {
    const r: Loose = await fetchPage(local(), { url: `${O}/old` });
    assert(r.success === true, "redirected fetch failed");
    assertEqual(r.finalUrl, `${O}/about`);
    assertEqual(r.url, `${O}/old`);
    assert(r.markdown.includes("# About"), "redirect target content missing");
  });

  await test("webFetch: maxChars truncates and flags it; maxBytes refuses a huge body", async () => {
    const r: Loose = await fetchPage(local(), {
      url: `${O}/large`,
      maxChars: 1000,
    });
    assert(r.success === true, "large fetch failed");
    assertEqual(r.truncated, true);
    assert(r.markdown.length <= 1000, "markdown longer than maxChars");
    const huge: Loose = await fetchPage(local({ maxBytes: 1024 * 1024 }), {
      url: `${O}/huge`,
    });
    assertEqual(huge.success, false);
    assert(
      /size cap/.test(huge.error),
      "huge body not refused by the size cap",
    );
  });

  await test("webFetch: robots.txt is respected (and can be turned off)", async () => {
    const blocked: Loose = await fetchPage(local(), {
      url: `${O}/private/secret`,
    });
    assertEqual(blocked.success, false);
    assert(/robots\.txt/.test(blocked.error), "robots refusal not reported");
    const allowed: Loose = await fetchPage(local({ respectRobotsTxt: false }), {
      url: `${O}/private/secret`,
    });
    assert(
      allowed.success === true,
      "respectRobotsTxt:false should fetch the page",
    );
  });

  await test("SSRF: loopback / metadata targets are refused by default, before any backend", async () => {
    const before = site.requests().length;
    const vendorBefore = vendor.requests().length;
    const tools = createWebTools({
      fetcher: "firecrawl",
      fetchers: { firecrawl: { baseUrl: `${vendor.origin}/fc` } },
      fallback: ["builtin"],
    });
    for (const url of [
      `${O}/`,
      "http://169.254.169.254/latest/meta-data/",
      "http://localhost/",
    ]) {
      const r: Loose = await tools.webFetch.execute({ url });
      assertEqual(r.success, false, `private target accepted: ${url}`);
    }
    const map: Loose = await tools.webMap.execute({ url: `${O}/` });
    assertEqual(map.success, false);
    const crawl: Loose = await tools.webCrawl.execute({ url: `${O}/` });
    assertEqual(crawl.success, false);
    assertEqual(
      site.requests().length,
      before,
      "fixture was contacted despite the guard",
    );
    assertEqual(
      vendor.requests().length,
      vendorBefore,
      "a vendor was handed a refused URL",
    );
  });

  await test("tools never throw: invalid arguments and schemes come back as failures", async () => {
    const tools = local();
    const cases: Array<[keyof typeof tools, unknown]> = [
      ["webFetch", {}],
      ["webFetch", { url: "file:///etc/passwd" }],
      ["webFetch", { url: "not a url" }],
      ["webMap", { url: 42 }],
      ["webCrawl", { url: `${O}/`, include: ["x".repeat(500)] }],
      ["webCrawl", { url: `${O}/`, exclude: Array(50).fill("/a") }],
      ["webExtract", { url: `${O}/` }],
      ["webFetch", null],
    ];
    for (const [name, args] of cases) {
      const r: Loose = await tools[name].execute(args);
      assertEqual(r.success, false, `${String(name)} accepted bad arguments`);
      assert(
        typeof r.error === "string" && r.error.length > 0,
        "failure without an error message",
      );
    }
  });

  await test("webMap: robots sitemaps, sitemap index children, /sitemap.xml and page links", async () => {
    const r: Loose = await local().webMap.execute({ url: `${O}/about` });
    assert(r.success === true, "webMap failed");
    const urls: string[] = r.urls;
    for (const expected of [
      "/pricing",
      "/blog/post-1",
      "/blog/post-2",
      "/contact",
    ]) {
      assert(
        urls.includes(`${O}${expected}`),
        `sitemap URL missing: ${expected}`,
      );
    }
    assert(urls.includes(`${O}/team`), "start-page link missing");
    assert(
      !urls.includes(`${O}/private/secret`),
      "robots-disallowed URL listed",
    );
    assert(
      !urls.some((u) => !u.startsWith(O)),
      "off-origin URL listed with sameOrigin default",
    );
    assertEqual(new Set(urls).size, urls.length, "duplicates in webMap output");
    for (const sm of [
      "/sitemap_index.xml",
      "/sitemap-pages.xml",
      "/sitemap-blog.xml",
      "/sitemap.xml",
    ]) {
      assert(r.sitemapsRead.includes(`${O}${sm}`), `sitemap not read: ${sm}`);
    }
    assertEqual(r.truncated, false);
  });

  await test("webMap: limit caps output; sameOrigin:false keeps external links", async () => {
    const capped: Loose = await local().webMap.execute({
      url: `${O}/`,
      limit: 3,
    });
    assert(capped.success === true, "webMap failed");
    assertEqual(capped.urls.length, 3);
    assertEqual(capped.truncated, true);
    const open: Loose = await local().webMap.execute({
      url: `${O}/`,
      sameOrigin: false,
    });
    assert(
      new Set(open.urls).has("https://example.org/elsewhere"),
      "external link dropped with sameOrigin:false",
    );
  });

  await test("webCrawl: BFS respects limit and maxDepth", async () => {
    const r: Loose = await local().webCrawl.execute({ url: `${O}/`, limit: 3 });
    assert(r.success === true, "crawl failed");
    assertEqual(r.pages.length, 3);
    assertEqual(r.truncated, true);
    assertEqual(r.pages[0].url, `${O}/`);
    assertEqual(r.pages[0].depth, 0);
    assert(
      r.pages.every(
        (p: Loose) => typeof p.markdown === "string" && p.markdown.length > 0,
      ),
      "page without markdown",
    );

    const d1: Loose = await local().webCrawl.execute({
      url: `${O}/`,
      limit: 50,
      maxDepth: 1,
    });
    const d1Urls: string[] = d1.pages.map((p: Loose) => p.url);
    assert(d1Urls.includes(`${O}/about`), "depth-1 page missing");
    assert(!d1Urls.includes(`${O}/team`), "depth-2 page crawled at maxDepth 1");
    assert(
      d1.skippedByRobots.includes(`${O}/private/secret`),
      "robots-disallowed page not reported as skipped",
    );
    assert(
      !d1Urls.includes(`${O}/private/secret`),
      "robots-disallowed page crawled",
    );
    assert(!d1Urls.some((u) => !u.startsWith(O)), "crawl left the origin");

    const d2: Loose = await local().webCrawl.execute({
      url: `${O}/`,
      limit: 50,
      maxDepth: 2,
    });
    const d2Urls: string[] = d2.pages.map((p: Loose) => p.url);
    assert(d2Urls.includes(`${O}/team`), "depth-2 page missing at maxDepth 2");
    assert(!d2Urls.includes(`${O}/deep`), "depth-3 page crawled at maxDepth 2");
    assertEqual(d2.pages.find((p: Loose) => p.url === `${O}/team`).depth, 2);
  });

  await test("webCrawl: include / exclude (glob and regex)", async () => {
    const inc: Loose = await local().webCrawl.execute({
      url: `${O}/`,
      limit: 50,
      maxDepth: 3,
      include: ["/blog/**"],
    });
    const incUrls: string[] = inc.pages.map((p: Loose) => p.url).slice(1);
    assert(incUrls.length >= 3, "include matched too few pages");
    assert(
      incUrls.every((u) => u.startsWith(`${O}/blog/`)),
      "include let a non-blog page through",
    );
    assert(
      incUrls.includes(`${O}/blog/post-3`),
      "include did not follow blog links",
    );

    const exc: Loose = await local().webCrawl.execute({
      url: `${O}/`,
      limit: 50,
      maxDepth: 3,
      exclude: ["/blog/**", "/docs/*"],
    });
    const excUrls: string[] = exc.pages.map((p: Loose) => p.url);
    assert(
      !excUrls.some((u) => u.includes("/blog/") || u.includes("/docs/")),
      "exclude let a page through",
    );
    assert(excUrls.includes(`${O}/deep`), "exclude dropped unrelated pages");

    const rx: Loose = await local().webCrawl.execute({
      url: `${O}/`,
      limit: 50,
      maxDepth: 1,
      include: ["/blog/post-?"],
    });
    const rxUrls: string[] = rx.pages
      .map((p: Loose) => p.url)
      .slice(1)
      .sort();
    assertEqual(
      JSON.stringify(rxUrls),
      JSON.stringify([`${O}/blog/post-1`, `${O}/blog/post-2`]),
    );

    // A plain path whose last segment is letters only is a glob like any
    // other; it must not be read as a regular expression with flags.
    const plain: Loose = await local().webCrawl.execute({
      url: `${O}/`,
      limit: 50,
      maxDepth: 1,
      include: ["/docs/a", "/about"],
    });
    assert(plain.success === true, "a letters-only path glob was refused");
    const plainUrls: string[] = plain.pages
      .map((p: Loose) => p.url)
      .slice(1)
      .sort();
    assertEqual(
      JSON.stringify(plainUrls),
      JSON.stringify([`${O}/about`, `${O}/docs/a`]),
    );
  });

  await test("webCrawl / webMap: a start URL that redirects to another origin moves the scope there", async () => {
    const crawl: Loose = await local().webCrawl.execute({
      url: `${O}/moved`,
      limit: 20,
      maxDepth: 1,
    });
    assert(crawl.success === true, "crawl of a redirecting start failed");
    assertEqual(crawl.pages[0].url, `${O}/moved`);
    assertEqual(crawl.pages[0].finalUrl, `${O2}/`);
    assert(
      crawl.pages.length > 1,
      "crawl stopped at the redirected start page",
    );
    assert(
      crawl.pages.slice(1).every((p: Loose) => p.url.startsWith(`${O2}/`)),
      "crawl did not stay on the origin the start page landed on",
    );
    assert(
      crawl.skippedByRobots.includes(`${O2}/private/secret`),
      "the landing origin's robots.txt was not applied",
    );

    const map: Loose = await local().webMap.execute({ url: `${O}/moved` });
    assert(map.success === true, "map of a redirecting start failed");
    assert(
      map.urls.includes(`${O2}/pricing`),
      "sitemap URLs of the landing origin missing",
    );
    assert(
      map.urls.includes(`${O2}/about`),
      "start-page links of the landing origin missing",
    );
    assert(
      map.urls.every((u: string) => u.startsWith(`${O2}/`)),
      "map listed URLs outside the landing origin",
    );
  });

  await test("webCrawl: time spent queued behind the per-origin cap does not count against a page's timeout", async () => {
    // One request at a time, a 1 s timeout, and more slow pages than fit in
    // that timeout end to end: every page must still be fetched.
    assert(
      SLOW_PAGE_COUNT * SLOW_PAGE_DELAY_MS > 3_000,
      "precondition: the queue must outlast one request's timeout",
    );
    const r: Loose = await local({
      perOriginConcurrency: 1,
      timeoutMs: 1_000,
    }).webCrawl.execute({ url: `${O}/slow/hub`, limit: 50, maxDepth: 1 });
    assert(r.success === true, "crawl failed");
    // The page chrome links to two paths the fixture does not serve; those
    // 404s are the only errors a correct crawl reports.
    assert(
      r.errors.every((e: Loose) => e.error === "HTTP 404"),
      "queued pages were reported as failed",
    );
    assertEqual(
      r.pages.filter((p: Loose) => p.url.includes("/slow/")).length,
      SLOW_PAGE_COUNT + 1,
      "not every slow page was fetched",
    );
  });

  await test("webCrawl: character budget, no link lists, and the caller's abort signal", async () => {
    const r: Loose = await local({ maxCrawlChars: 1_000 }).webCrawl.execute({
      url: `${O}/`,
      limit: 50,
      maxDepth: 2,
    });
    assert(r.success === true, "crawl failed");
    assertEqual(r.truncated, true);
    const total = r.pages.reduce(
      (sum: number, p: Loose) => sum + p.markdown.length,
      0,
    );
    assert(total <= 1_000, "crawl returned more than maxCrawlChars");
    assert(
      r.pages.every((p: Loose) => !("links" in p)),
      "crawl pages carry a link list",
    );

    const perPage: Loose = await local().webCrawl.execute({
      url: `${O}/large`,
      limit: 1,
      maxCharsPerPage: 500,
    });
    assert(
      perPage.pages[0].markdown.length <= 500 && perPage.pages[0].truncated,
      "maxCharsPerPage not applied",
    );

    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 200);
    const aborted: Loose = await local({
      perOriginConcurrency: 1,
    }).webCrawl.execute(
      { url: `${O}/slow/hub`, limit: 50, maxDepth: 1 },
      { abortSignal: controller.signal },
    );
    assertEqual(aborted.success, false, "an aborted crawl reported success");
    assert(
      Date.now() - started < SLOW_PAGE_COUNT * SLOW_PAGE_DELAY_MS,
      "the crawl ran to the end despite the abort",
    );
  });

  await test("robots.txt: a wildcard-heavy rule is matched without stalling, and a substring agent name does not claim the toolkit", async () => {
    // The fixture's robots.txt has a rule with twelve wildcards and an
    // anchor. Against this path a backtracking matcher does not finish.
    const started = Date.now();
    const r: Loose = await fetchPage(local(), {
      url: `${O}/${"a".repeat(60)}b`,
    });
    assert(Date.now() - started < 5_000, "robots matching took too long");
    // Reaching the (missing) page shows the "User-agent: link / Disallow: /"
    // group was not applied to the toolkit's own token.
    assert(r.success === true, "page refused by a group for another crawler");
    assertEqual(r.status, 404);
    const disallowed: Loose = await fetchPage(local(), {
      url: `${O}/x${"a".repeat(12)}`,
    });
    assertEqual(disallowed.success, false, "wildcard rule not applied");
  });

  await test("webFetch: a body wrapped in one <form> keeps its content; <meta charset> is honoured", async () => {
    const form: Loose = await fetchPage(local(), { url: `${O}/form-wrapped` });
    assert(form.success === true, "fetch failed");
    assert(
      form.markdown.includes("# Form Wrapped Heading") &&
        form.markdown.includes("inside one form element"),
      "content inside the wrapping form was dropped",
    );
    assert(
      !form.markdown.includes("SEARCH-WIDGET-ONLY"),
      "a widget form leaked into the content",
    );
    const latin: Loose = await fetchPage(local(), { url: `${O}/latin1` });
    assert(latin.success === true, "fetch failed");
    assert(
      latin.markdown.includes("# Caf\u00e9 cr\u00e8me"),
      "the charset declared in <meta> was not used",
    );
    const raw: Loose = await fetchPage(local(), {
      url: `${O}/plain.txt`,
      format: "html",
    });
    assert(
      raw.success === true && raw.html === "Just plain text.",
      "html format dropped a non-HTML body",
    );
    const tracked: Loose = await fetchPage(local(), {
      url: `${O}/about?utm_source=x`,
    });
    assertEqual(
      tracked.url,
      `${O}/about?utm_source=x`,
      "the requested URL was rewritten before the request",
    );
  });

  await test("SSRF: a redirect the guard refuses fails the fetch and is never handed to a fallback", async () => {
    const vendorBefore = vendor.requests().length;
    const tools = local({
      fallback: ["firecrawl"],
      fetchers: { firecrawl: { baseUrl: `${vendor.origin}/fc` } },
    });
    const r: Loose = await tools.webFetch.execute({ url: `${O}/to-ftp` });
    assertEqual(r.success, false, "a refused redirect target was fetched");
    assert(
      r.attempts === undefined,
      "a guard refusal was treated as a retryable backend failure",
    );
    assertEqual(
      vendor.requests().length,
      vendorBefore,
      "a fallback backend was handed a URL whose redirect the guard refused",
    );
  });

  await test("fallback: a 403 from builtin falls back to the Firecrawl backend", async () => {
    const tools = local({
      fallback: ["firecrawl"],
      fetchers: {
        firecrawl: { baseUrl: `${vendor.origin}/fc`, apiKey: "fc-test-key" },
      },
    });
    const r: Loose = await tools.webFetch.execute({ url: `${O}/blocked` });
    assert(r.success === true, "fallback fetch failed");
    assertEqual(r.fetchedWith, "firecrawl");
    assert(
      r.markdown.includes("# Firecrawl Copy"),
      "firecrawl markdown not used",
    );
    assertEqual(r.title, "Firecrawl Title");
    assertEqual(r.metadata.lang, "en");
    assertEqual(r.attempts.length, 1);
    assertEqual(r.attempts[0].fetcher, "builtin");
    const call = vendor
      .requests()
      .filter((q) => q.path === "/fc/v2/scrape")
      .pop();
    assert(!!call, "firecrawl mock not called");
    assertEqual(call?.authorization, "Bearer fc-test-key");
    assertEqual((call?.body as Loose).url, `${O}/blocked`);

    // Fetcher names are case-insensitive, option keys included.
    const mixed: Loose = await local({
      fetcher: "Firecrawl",
      fetchers: {
        Firecrawl: { baseUrl: `${vendor.origin}/fc`, apiKey: "fc-mixed" },
      },
    }).webFetch.execute({ url: `${O}/` });
    assert(mixed.success === true, "mixed-case fetcher name failed");
    assertEqual(
      vendor.requests().pop()?.authorization,
      "Bearer fc-mixed",
      "options under a mixed-case key were not applied",
    );
  });

  await test("fallback chain: firecrawl down → crawl4ai; jina as primary", async () => {
    const chain = local({
      fetcher: "firecrawl",
      fallback: ["crawl4ai", "jina"],
      fetchers: {
        firecrawl: { baseUrl: `${vendor.origin}/fc-down` },
        crawl4ai: { baseUrl: `${vendor.origin}/c4`, apiKey: "c4-token" },
        jina: { baseUrl: `${vendor.origin}/jina` },
      },
    });
    const r: Loose = await chain.webFetch.execute({ url: `${O}/` });
    assert(r.success === true, "chain fetch failed");
    assertEqual(r.fetchedWith, "crawl4ai");
    assert(
      r.markdown.includes("FIT markdown"),
      "crawl4ai fit_markdown not preferred",
    );
    assertEqual(r.metadata.lang, "de");
    assertEqual(r.metadata.ogTitle, "C4 OG");
    assertEqual(r.attempts[0].fetcher, "firecrawl");
    const c4 = vendor
      .requests()
      .filter((q) => q.path === "/c4/crawl")
      .pop();
    assertEqual(c4?.authorization, "Bearer c4-token");

    const jina = local({
      fetcher: "jina",
      fetchers: { jina: { baseUrl: `${vendor.origin}/jina`, apiKey: "jn" } },
    });
    const j: Loose = await jina.webFetch.execute({ url: `${O}/about` });
    assert(j.success === true, "jina fetch failed");
    assertEqual(j.fetchedWith, "jina");
    assertEqual(j.title, "Jina Title");
    assert(j.markdown.startsWith("# Jina Copy"), "jina content not used");
    assertEqual(j.links[0].url, `${O}/about`);
    assertEqual(j.links[0].text, "About link");
    const jr = vendor
      .requests()
      .filter((q) => q.path.startsWith("/jina/"))
      .pop();
    assertEqual(jr?.headers["x-return-format"], "markdown");
    assertEqual(jr?.authorization, "Bearer jn");
  });

  await test("fallback: every backend failing returns a failure listing each attempt", async () => {
    const saved = process.env.CRAWL4AI_URL;
    delete process.env.CRAWL4AI_URL;
    try {
      const tools = local({
        fetcher: "firecrawl",
        fallback: ["crawl4ai"],
        fetchers: { firecrawl: { baseUrl: `${vendor.origin}/fc-down` } },
      });
      const r: Loose = await tools.webFetch.execute({ url: `${O}/` });
      assertEqual(r.success, false);
      assertEqual(r.attempts.length, 2);
      assert(
        /CRAWL4AI_URL/.test(r.attempts[1].error),
        "missing-config reason not reported",
      );
    } finally {
      if (saved !== undefined) {
        process.env.CRAWL4AI_URL = saved;
      }
    }
  });

  await test("WebFetcherRegistry: a custom backend can be registered and used", async () => {
    const registry = WebFetcherRegistry.getInstance();
    for (const name of ["builtin", "firecrawl", "crawl4ai", "jina"]) {
      assert(registry.has(name), `built-in fetcher not registered: ${name}`);
    }
    let seenUrl = "";
    registry.register(
      "fixture-static",
      (options) => ({
        name: "fixture-static",
        async fetch(request) {
          seenUrl = request.url;
          return {
            finalUrl: request.url,
            status: 200,
            contentType: "text/html",
            html: `<html><head><title>Static</title></head><body><main><h1>${String(options.marker)}</h1><p>Static backend body text that is long enough to be content.</p></main></body></html>`,
          };
        },
      }),
      { description: "test backend" },
    );
    try {
      const tools = local({
        fetcher: "fixture-static",
        fetchers: { "fixture-static": { marker: "MARKER-42" } },
      });
      const r: Loose = await tools.webFetch.execute({ url: `${O}/contact` });
      assert(r.success === true, "custom fetcher failed");
      assertEqual(r.fetchedWith, "fixture-static");
      assert(
        r.markdown.includes("# MARKER-42"),
        "custom fetcher html not converted",
      );
      assertEqual(seenUrl, `${O}/contact`);
      const unknown: Loose = await local({
        fetcher: "no-such-backend",
      }).webFetch.execute({ url: `${O}/` });
      assertEqual(unknown.success, false);
      let refused = false;
      try {
        registry.register("builtin", () => ({
          name: "builtin",
          fetch: async () => ({
            finalUrl: "",
            status: 200,
            contentType: "text/html",
          }),
        }));
      } catch {
        refused = true;
      }
      assert(refused, "a built-in fetcher was replaced without override");
    } finally {
      registry.unregister("fixture-static");
    }
  });

  await test("webExtract: without a NeuroLink instance returns a clear failure", async () => {
    const r: Loose = await local().webExtract.execute({
      url: `${O}/`,
      schema: { type: "object", properties: { title: { type: "string" } } },
    });
    assertEqual(r.success, false);
    assert(
      /NeuroLink instance/.test(r.error),
      "error does not say what is missing",
    );
  });

  await test("webExtract: an error page is a failure and the model is never called", async () => {
    let called = false;
    const tools = local({
      neurolink: {
        generate: async () => {
          called = true;
          throw new Error("generate must not be called");
        },
      },
    });
    const r: Loose = await tools.webExtract.execute({
      url: `${O}/no-such-page`,
      schema: { type: "object", properties: { title: { type: "string" } } },
    });
    assertEqual(r.success, false, "extraction from a 404 page succeeded");
    assert(/HTTP 404/.test(r.error), "the status is not reported");
    assertEqual(called, false, "the model was called for an error page");
  });

  await test("webExtract: fetches markdown, generates against the schema, returns structuredData", async () => {
    const chat = await startScriptedChatServer([
      chatCompletion({
        content: JSON.stringify({
          title: "Welcome Home",
          plans: ["Basic", "Pro"],
        }),
      }),
    ]);
    const neurolink = new NeuroLink({
      credentials: mockOpenAICredentials(chat),
    } as never);
    try {
      const tools = local({
        neurolink,
        extract: { provider: "openai", model: "gpt-4o-mini" },
      });
      const r: Loose = await tools.webExtract.execute({
        url: `${O}/`,
        schema: {
          type: "object",
          properties: {
            title: { type: "string" },
            plans: { type: "array", items: { type: "string" } },
          },
          required: ["title", "plans"],
        },
        instructions: "List the plan names.",
      });
      assert(
        r.success === true,
        `webExtract failed: ${r.success === false ? "failure returned" : "?"}`,
      );
      assertEqual(r.structuredData.title, "Welcome Home");
      assertEqual(
        JSON.stringify(r.structuredData.plans),
        JSON.stringify(["Basic", "Pro"]),
      );
      assertEqual(r.jsonTruncated, false);
      assertEqual(r.fetchedWith, "builtin");
      const body = chat.getAllRequestBodies().join("\n");
      assert(
        body.includes("Basic plan costs 10 dollars"),
        "page markdown was not sent to the model",
      );
      assert(
        body.includes("List the plan names."),
        "instructions were not sent to the model",
      );
      assert(
        !body.includes("SCRIPT-BODY-ONLY"),
        "script content was sent to the model",
      );
    } finally {
      await neurolink.shutdown?.().catch(() => {});
      await chat.close();
    }
  });

  await test("SSRF: private IP literals in every spelling are refused by default, with no request made", async () => {
    const victim = await startWebSiteFixture();
    const port = new URL(victim.origin).port;
    const tools = createWebTools({ timeoutMs: 10_000 });
    try {
      const targets = [
        `http://127.0.0.1:${port}/`,
        `http://2130706433:${port}/`,
        `http://0x7f.0.0.1:${port}/`,
        `http://[::1]:${port}/`,
        `http://[::ffff:127.0.0.1]:${port}/`,
        `http://[::ffff:7f00:1]:${port}/`,
        "http://169.254.169.254/latest/meta-data/",
        "http://[::ffff:169.254.169.254]/latest/meta-data/",
        "http://10.0.0.1/",
        "http://192.168.1.1/",
        "http://[fd00::1]/",
        "http://[fe80::1]/",
      ];
      for (let i = 0; i < targets.length; i++) {
        const r: Loose = await tools.webFetch.execute({ url: targets[i] });
        assertEqual(r.success, false, `private literal #${i} was fetched`);
        assertEqual(
          r.code,
          "URL_REFUSED",
          `private literal #${i} failed for another reason than the guard`,
        );
      }
      for (const name of ["webMap", "webCrawl"] as const) {
        const r: Loose = await tools[name].execute({
          url: `http://[::ffff:7f00:1]:${port}/`,
        });
        assertEqual(r.code, "URL_REFUSED", `${name} did not refuse the URL`);
      }
      assertEqual(victim.requests().length, 0, "a refused target was hit");
    } finally {
      await victim.close();
    }
  });

  await test("SSRF: allowedPrivateHosts opens one host:port; a name resolving to loopback and every other private target stay refused", async () => {
    const victim = await startWebSiteFixture();
    const edgePort = new URL(O).port;
    const tools = createWebTools({
      allowedPrivateHosts: [hostOf(O)],
      timeoutMs: 10_000,
    });
    try {
      const ok: Loose = await tools.webFetch.execute({ url: `${O}/about` });
      assert(ok.success === true, "the listed host was not reachable");
      const before = site.requests().length;
      const refused = [
        `${victim.origin}/about`,
        // Resolves to the listed address, but the name itself is not listed.
        `http://localhost:${edgePort}/about`,
        `http://[::ffff:127.0.0.1]:${edgePort}/about`,
        "http://169.254.169.254/latest/meta-data/",
      ];
      for (let i = 0; i < refused.length; i++) {
        const r: Loose = await tools.webFetch.execute({ url: refused[i] });
        assertEqual(r.code, "URL_REFUSED", `unlisted target #${i} not refused`);
      }
      assertEqual(site.requests().length, before, "a refused URL was hit");
      assertEqual(victim.requests().length, 0, "an unlisted host was hit");
    } finally {
      await victim.close();
    }
  });

  await test("SSRF: an allowed host redirecting to a private target is refused at the hop and never handed to a fallback", async () => {
    const victim = await startWebSiteFixture();
    const port = new URL(victim.origin).port;
    const vendorBefore = vendor.requests().length;
    const tools = createWebTools({
      allowedPrivateHosts: [hostOf(O)],
      timeoutMs: 10_000,
      fallback: ["firecrawl"],
      fetchers: { firecrawl: { baseUrl: `${vendor.origin}/fc` } },
    });
    try {
      const targets = [
        `${victim.origin}/about`,
        `http://localhost:${port}/about`,
        `http://[::1]:${port}/about`,
        `http://[::ffff:7f00:1]:${port}/about`,
        "http://169.254.169.254/latest/meta-data/",
      ];
      for (let i = 0; i < targets.length; i++) {
        const r: Loose = await tools.webFetch.execute({
          url: `${O}/redirect?to=${encodeURIComponent(targets[i] as string)}`,
        });
        assertEqual(r.code, "URL_REFUSED", `redirect #${i} was not refused`);
        assert(r.attempts === undefined, `redirect #${i} went to a fallback`);
      }
      assertEqual(victim.requests().length, 0, "a redirect target was hit");
      assertEqual(
        vendor.requests().length,
        vendorBefore,
        "a vendor was handed a URL whose redirect the guard refused",
      );
    } finally {
      await victim.close();
    }
  });

  await test("SSRF: crawl links and sitemap entries that point at private hosts are never requested", async () => {
    const victim = await startWebSiteFixture();
    const hop = `/redirect?to=${encodeURIComponent(`${victim.origin}/about`)}`;
    const edge = await startWebSiteFixture({
      routes: (origin) => ({
        "/hub": () => ({
          status: 200,
          type: "text/html; charset=utf-8",
          body: `<!doctype html><html><head><title>Hub</title></head><body><main><h1>Hub</h1>
<p>This hub page links to private targets directly and through a redirect on its own origin.</p>
<p><a href="/about">About</a> <a href="${hop.replace(/&/g, "&amp;")}">Hop</a>
<a href="${victim.origin}/team">Direct</a> <a href="http://169.254.169.254/latest/">Meta</a>
<a href="http://localhost:${new URL(victim.origin).port}/deep">Name</a></p></main></body></html>`,
        }),
        "/robots.txt": () => ({
          status: 200,
          type: "text/plain",
          body: `User-agent: *\nAllow: /\nSitemap: ${origin}/sm-index.xml\n`,
        }),
        "/sm-index.xml": () => ({
          status: 200,
          type: "application/xml",
          body: `<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
<sitemap><loc>${victim.origin}/sitemap.xml</loc></sitemap>
<sitemap><loc>http://169.254.169.254/sitemap.xml</loc></sitemap>
<sitemap><loc>${origin}/redirect?to=${encodeURIComponent(`${victim.origin}/sitemap.xml`)}</loc></sitemap>
<sitemap><loc>${origin}/sm-pages.xml</loc></sitemap>
</sitemapindex>`,
        }),
        "/sm-pages.xml": () => ({
          status: 200,
          type: "application/xml",
          body: `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
<url><loc>${origin}/pricing</loc></url>
<url><loc>${victim.origin}/contact</loc></url>
</urlset>`,
        }),
      }),
    });
    const E = edge.origin;
    const tools = createWebTools({
      allowedPrivateHosts: [hostOf(E)],
      timeoutMs: 10_000,
    });
    try {
      const crawl: Loose = await tools.webCrawl.execute({
        url: `${E}/hub`,
        limit: 20,
        maxDepth: 1,
      });
      assert(crawl.success === true, "crawl from an allowed host failed");
      const crawled: string[] = crawl.pages.map((p: Loose) => p.url);
      assert(crawled.includes(`${E}/about`), "same-origin link not crawled");
      assert(
        crawled.every((u) => u.startsWith(`${E}/`)),
        "a page outside the allowed origin was returned",
      );
      assert(
        crawl.errors.some((e: Loose) => e.url === `${E}${hop}`),
        "the link redirecting to a private host was not reported",
      );

      const map: Loose = await tools.webMap.execute({
        url: `${E}/hub`,
        sameOrigin: false,
      });
      assert(map.success === true, "map from an allowed host failed");
      assert(
        map.sitemapsRead.includes(`${E}/sm-pages.xml`),
        "the index's allowed child was not read",
      );
      assert(
        map.sitemapsRead.every(
          (u: string) => u.startsWith(`${E}/`) && !u.includes("/redirect"),
        ),
        "a sitemap on a private host was read",
      );
      assert(map.urls.includes(`${E}/pricing`), "sitemap URL missing");
      assertEqual(victim.requests().length, 0, "a private host was requested");
    } finally {
      await edge.close();
      await victim.close();
    }
  });

  await test("robots.txt: a redirect target is checked before its body is requested", async () => {
    const hits = (fixture: typeof site): number =>
      fixture.requests().filter((p) => p === "/private/secret").length;
    const before = hits(site2);
    const sameBefore = hits(site);
    const cross: Loose = await fetchPage(local(), {
      url: `${O}/redirect?to=${encodeURIComponent(`${O2}/private/secret`)}`,
    });
    assertEqual(cross.success, false, "a disallowed redirect target was read");
    assertEqual(cross.code, "ROBOTS_BLOCKED");
    assertEqual(hits(site2), before, "the disallowed target was requested");
    assert(
      site2.requests().includes("/robots.txt"),
      "the target origin's robots.txt was not consulted",
    );

    const same: Loose = await fetchPage(local(), {
      url: `${O}/redirect?to=${encodeURIComponent("/private/secret")}`,
    });
    assertEqual(
      same.code,
      "ROBOTS_BLOCKED",
      "same-origin redirect not checked",
    );
    assertEqual(hits(site), sameBefore, "the disallowed path was requested");

    // No fallback backend is handed the page either.
    const vendorBefore = vendor.requests().length;
    const chained: Loose = await fetchPage(
      local({
        fallback: ["firecrawl"],
        fetchers: { firecrawl: { baseUrl: `${vendor.origin}/fc` } },
      }),
      { url: `${O}/redirect?to=${encodeURIComponent(`${O2}/private/secret`)}` },
    );
    assertEqual(chained.code, "ROBOTS_BLOCKED");
    assertEqual(vendor.requests().length, vendorBefore, "fallback was used");

    const crawl: Loose = await local().webCrawl.execute({
      url: `${O}/redirect?to=${encodeURIComponent(`${O2}/private/secret`)}`,
      maxDepth: 0,
    });
    assert(crawl.success === true, "crawl failed");
    assertEqual(crawl.pages.length, 0);
    assert(
      crawl.skippedByRobots.includes(`${O2}/private/secret`),
      "the disallowed landing was not reported as skipped",
    );
    assertEqual(hits(site2), before, "the crawl requested the target");

    const allowed: Loose = await fetchPage(local(), {
      url: `${O}/redirect?to=${encodeURIComponent(`${O2}/about`)}`,
    });
    assert(
      allowed.success === true && allowed.finalUrl === `${O2}/about`,
      "an allowed cross-origin redirect was not followed",
    );
  });

  await test("robots.txt: 5xx or unreachable disallows the origin; 4xx allows it", async () => {
    const closedPort = await unusedPort();
    const withRobots = (reply: () => WebFixtureReply) =>
      startWebSiteFixture({ routes: () => ({ "/robots.txt": reply }) });
    const failing = await withRobots(() => ({
      status: 503,
      type: "text/plain",
      body: "User-agent: *\nAllow: /\n",
    }));
    const unreachable = await withRobots(() => ({
      status: 302,
      type: "text/plain",
      body: "",
      headers: { Location: `http://127.0.0.1:${closedPort}/robots.txt` },
    }));
    const missing = await withRobots(() => ({
      status: 404,
      type: "text/plain",
      body: "nothing here",
    }));
    try {
      for (const [label, fixture] of [
        ["5xx", failing],
        ["unreachable", unreachable],
      ] as const) {
        const tools = local();
        const r: Loose = await fetchPage(tools, {
          url: `${fixture.origin}/about`,
        });
        assertEqual(r.success, false, `${label} robots.txt allowed a fetch`);
        assertEqual(r.code, "ROBOTS_BLOCKED", `${label}: wrong failure kind`);
        const crawl: Loose = await tools.webCrawl.execute({
          url: `${fixture.origin}/`,
        });
        assertEqual(crawl.pages.length, 0, `${label}: crawl read pages`);
        assertEqual(crawl.skippedByRobots.length, 1, `${label}: not skipped`);
        assert(
          fixture.requests().every((p) => p === "/robots.txt"),
          `${label} robots.txt: a page was requested anyway`,
        );
        const off: Loose = await fetchPage(local({ respectRobotsTxt: false }), {
          url: `${fixture.origin}/about`,
        });
        assert(off.success === true, `${label}: respectRobotsTxt:false failed`);
      }
      const open: Loose = await fetchPage(local(), {
        url: `${missing.origin}/about`,
      });
      assert(open.success === true, "a 404 robots.txt blocked the origin");
    } finally {
      await failing.close();
      await unreachable.close();
      await missing.close();
    }
  });

  await test("webFetch: HTML above the parse cap is cut before parsing and flagged", async () => {
    const started = Date.now();
    const r: Loose = await fetchPage(local(), {
      url: `${O}/oversized`,
      format: "text",
      maxChars: 2_000_000,
    });
    assert(r.success === true, "oversized page failed");
    assertEqual(r.parseTruncated, true, "the parse cap was not reported");
    assertEqual(r.truncated, true);
    assert(r.text.includes("PARSE-HEAD-MARKER"), "start of the page missing");
    assert(!r.text.includes("PARSE-TAIL-MARKER"), "the whole page was parsed");
    const urls: string[] = r.links.map((l: Loose) => l.url);
    assert(urls.includes(`${O}/head-link`), "link before the cap missing");
    assert(!urls.includes(`${O}/tail-link`), "link beyond the cap was read");
    assert(Date.now() - started < 20_000, "parsing took too long");
    const small: Loose = await fetchPage(local(), { url: `${O}/about` });
    assert(
      small.parseTruncated === undefined && small.truncated === false,
      "an ordinary page was flagged as cut",
    );
  });

  await test("registerTools accepts the map; default tools gain nothing", async () => {
    const neurolink = new NeuroLink();
    try {
      const before = (await neurolink.getAllAvailableTools()).map(
        (t: Loose) => t.name,
      );
      for (const name of ["webFetch", "webMap", "webCrawl", "webExtract"]) {
        assert(!before.includes(name), `${name} is on by default`);
      }
      neurolink.registerTools(local());
      const custom = neurolink.getCustomTools();
      for (const name of ["webFetch", "webMap", "webCrawl", "webExtract"]) {
        assert(custom.has(name), `${name} not registered`);
      }
      const viaSdk: Loose = await neurolink.executeTool("webFetch", {
        url: `${O}/about`,
      });
      const payload = viaSdk?.data ?? viaSdk;
      assert(
        payload?.success === true && payload.markdown.includes("# About"),
        "webFetch via executeTool failed",
      );
    } finally {
      await neurolink.shutdown?.().catch(() => {});
    }
  });

  await site.close();
  await site2.close();
  await vendor.close();

  // --- Long pages -----------------------------------------------------------
  // Each call must take time in proportion to the length of what it reads.
  {
    const repeat = (unit: string, size: number) =>
      unit.repeat(Math.ceil(size / unit.length));
    // A server of its own, so the fixture site keeps its robots.txt.
    const pages = new Map<string, { type: string; body: string }>();
    const longSite = createHttpServer((req, res) => {
      const found = pages.get(req.url ?? "");
      res.writeHead(found ? 200 : 404, {
        "content-type": found?.type ?? "text/plain",
      });
      res.end(found?.body ?? "");
    });
    await new Promise<void>((resolve) =>
      longSite.listen(0, "127.0.0.1", resolve),
    );
    const address = longSite.address();
    const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    let served = 0;
    const serve = (body: string, type: string): string => {
      const path = `/long-${served++}`;
      pages.set(path, { type, body });
      return base + path;
    };
    const long = () => local({ respectRobotsTxt: false, maxChars: 2_000_000 });
    let markdown = "";
    WebFetcherRegistry.getInstance().register("long-markdown", () => ({
      name: "long-markdown",
      fetch: async (request) => ({
        status: 200,
        contentType: "text/markdown",
        finalUrl: request.url,
        markdown,
      }),
    }));
    const asText = async (body: string): Promise<Loose> => {
      markdown = body;
      return fetchPage(
        local({
          fetcher: "long-markdown",
          respectRobotsTxt: false,
          maxChars: 2_000_000,
        }),
        { url: `${base}/backend`, format: "text" },
      );
    };

    await test("webFetch: links of a long plain-text page take time in proportion to its length", async () => {
      await assertLinearGrowth(32 * 1024, async (size) => {
        const body = `[one](/a) ${repeat("[", size)} tail`;
        const r = await fetchPage(long(), { url: serve(body, "text/plain") });
        return r.markdown === body && r.links.length === 1;
      });
    });

    for (const [name, unit] of [
      ["unfinished links", "["],
      ["unfinished images", "!["],
      ["blank lines", "\n"],
    ] as const) {
      await test(`webFetch: text from long markdown with ${name} takes time in proportion to its length`, async () => {
        await assertLinearGrowth(32 * 1024, async (size) => {
          const r = await asText(`[one](/a)\n${repeat(unit, size)}tail`);
          return r.text.startsWith("one") && r.text.endsWith("tail");
        });
      });
    }

    await test("webFetch: a long robots.txt line takes time in proportion to its length", async () => {
      await assertLinearGrowth(32 * 1024, async (size) => {
        pages.set("/robots.txt", {
          type: "text/plain",
          body: `${repeat("#", size)}\ra\nUser-agent: *\nDisallow: /no # why\n`,
        });
        const tools = local();
        const open = await fetchPage(tools, {
          url: serve("fine page", "text/plain"),
        });
        const shut = await fetchPage(tools, { url: `${base}/no` });
        return open.markdown === "fine page" && shut.success === false;
      });
    });
  }
});
