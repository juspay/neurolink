/**
 * Loopback fixtures for the web toolkit suites.
 *
 * `startWebSiteFixture()` serves a small site: robots.txt, sitemaps,
 * redirects (`/redirect?to=<url>` goes anywhere), large / slow / error pages
 * and assorted markup shapes. `routes` adds or replaces paths per fixture.
 * `startWebVendorMock()` answers in the Firecrawl v2, Crawl4AI and Jina
 * Reader response shapes under path prefixes; no real vendor is contacted.
 */

import { createServer, type IncomingMessage, type Server } from "node:http";

export type WebSiteFixture = {
  readonly origin: string;
  /** Requests received, path only, oldest first. */
  requests(): string[];
  close(): Promise<void>;
};

/** What one fixture route answers with. */
export type WebFixtureReply = {
  status: number;
  type: string;
  body: string | Buffer;
  headers?: Record<string, string>;
  delayMs?: number;
};

export type WebFixtureRoutes = Record<string, () => WebFixtureReply>;

export type VendorRequestRecord = {
  path: string;
  method: string;
  authorization: string | undefined;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
};

export type WebVendorMock = {
  readonly origin: string;
  requests(): VendorRequestRecord[];
  close(): Promise<void>;
};

const HOME_TEXT =
  "NeuroLink fixture home page. This paragraph exists so the main region carries enough text to be chosen as the content.";

function page(title: string, main: string, head = ""): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${title}</title>
${head}
</head>
<body>
<header><div class="logo">HEADER-CHROME-ONLY</div></header>
<nav><a href="/">Home</a> <a href="/nav-only">NAVLINK-ONLY</a></nav>
<script>window.trackingPixel = "SCRIPT-BODY-ONLY";</script>
<style>.x { color: red; } /* STYLE-BODY-ONLY */</style>
<main>
${main}
</main>
<footer>FOOTER-CHROME-ONLY <a href="/legal">Legal</a></footer>
</body>
</html>`;
}

function filler(label: string): string {
  return `<p>${label} — ${"Some descriptive body text for this page. ".repeat(4)}</p>`;
}

/** Size of /oversized, above the toolkit's 2 MiB HTML parse cap. */
export const OVERSIZED_PAGE_BYTES = 3 * 1024 * 1024;
/** How long each /slow/<n> page takes to answer. */
export const SLOW_PAGE_DELAY_MS = 400;
/** How many /slow/<n> pages the /slow/hub page links to. */
export const SLOW_PAGE_COUNT = 10;

/** HTML above the parse cap: one marker and link at each end. */
function oversizedPage(): string {
  const chunk = `<p>${"Filler sentence for the oversized page. ".repeat(24)}</p>\n`;
  return page(
    "Oversized",
    `<h1>Oversized</h1><p>PARSE-HEAD-MARKER <a href="/head-link">Head</a></p>
${chunk.repeat(Math.ceil((OVERSIZED_PAGE_BYTES - 2048) / chunk.length))}
<p>PARSE-TAIL-MARKER <a href="/tail-link">Tail</a></p>`,
  );
}

function buildRoutes(origin: string, movedTo: string): WebFixtureRoutes {
  const slow: Record<
    string,
    () => { status: number; type: string; body: string; delayMs: number }
  > = {};
  for (let n = 1; n <= SLOW_PAGE_COUNT; n++) {
    slow[`/slow/${n}`] = () => ({
      status: 200,
      type: "text/html; charset=utf-8",
      body: page(`Slow ${n}`, `<h1>Slow ${n}</h1>${filler(`Slow ${n}`)}`),
      delayMs: SLOW_PAGE_DELAY_MS,
    });
  }
  const html = (body: string) => () => ({
    status: 200,
    type: "text/html; charset=utf-8",
    body,
  });
  const xml = (body: string) => () => ({
    status: 200,
    type: "application/xml",
    body,
  });
  return {
    ...slow,
    "/slow/hub": html(
      page(
        "Slow Hub",
        `<h1>Slow Hub</h1>${filler("Hub")}<p>${Array.from(
          { length: SLOW_PAGE_COUNT },
          (_, i) => `<a href="/slow/${i + 1}">Slow ${i + 1}</a>`,
        ).join(" ")}</p>`,
      ),
    ),
    "/moved": () => ({
      status: 302,
      type: "text/html",
      body: "",
      headers: { Location: `${movedTo}/` },
    }),
    "/to-ftp": () => ({
      status: 302,
      type: "text/html",
      body: "",
      headers: { Location: "ftp://example.org/file.txt" },
    }),
    "/form-wrapped":
      html(`<!doctype html><html><head><title>Form Wrapped</title></head><body>
<form class="search">SEARCH-WIDGET-ONLY <input name="q"></form>
<form id="page"><h1>Form Wrapped Heading</h1>
${"<p>Every paragraph of this page sits inside one form element that wraps the whole body, as some server frameworks emit.</p>".repeat(5)}
</form></body></html>`),
    "/latin1": () => ({
      status: 200,
      type: "text/html",
      body: Buffer.from(
        `<!doctype html><html><head><meta charset="iso-8859-1"><title>Latin</title></head><body><main><h1>Caf\u00e9 cr\u00e8me</h1><p>Plain text body that is long enough to be chosen as the main content of this page.</p></main></body></html>`,
        "latin1",
      ),
    }),
    "/": html(
      page(
        "Welcome Home | Fixture",
        `<h1>Welcome Home</h1>
<p>${HOME_TEXT} Read more <a href="/about">About us</a>.</p>
<h2>Features</h2>
<ul><li>Fast</li><li>Small</li></ul>
<p>Posts: <a href="/blog/post-1">First post</a>, <a href="/blog/post-2">Second post</a>,
docs <a href="/docs/a?utm_source=x#top">Docs A</a>, secret <a href="/private/secret">Secret</a>,
external <a href="https://example.org/elsewhere">Elsewhere</a>, <a href="javascript:void(0)">JS link</a>.</p>
<h2>Pricing</h2>
<p>Basic plan costs 10 dollars. Pro plan costs 25 dollars.</p>`,
        `<meta name="description" content="The fixture home page.">
<meta property="og:title" content="Fixture OG Title">
<meta property="og:description" content="Fixture OG description.">
<meta property="og:image" content="/img/og.png">
<link rel="canonical" href="/">`,
      ),
    ),
    "/about": html(
      page(
        "About",
        `<h1>About</h1>${filler("About")}<p><a href="/team">Team</a></p>`,
      ),
    ),
    "/team": html(
      page(
        "Team",
        `<h1>Team</h1>${filler("Team")}<p><a href="/deep">Deeper</a></p>`,
      ),
    ),
    "/deep": html(page("Deep", `<h1>Deep</h1>${filler("Deep")}`)),
    "/contact": html(page("Contact", `<h1>Contact</h1>${filler("Contact")}`)),
    "/pricing": html(page("Pricing", `<h1>Pricing</h1>${filler("Pricing")}`)),
    "/docs/a": html(page("Docs A", `<h1>Docs A</h1>${filler("Docs")}`)),
    "/blog/post-1": html(
      page(
        "Post 1",
        `<h1>Post 1</h1>${filler("Post one")}<p><a href="/blog/post-3">Third</a></p>`,
      ),
    ),
    "/blog/post-2": html(
      page("Post 2", `<h1>Post 2</h1>${filler("Post two")}`),
    ),
    "/blog/post-3": html(
      page("Post 3", `<h1>Post 3</h1>${filler("Post three")}`),
    ),
    "/private/secret": html(
      page("Secret", `<h1>Secret</h1>${filler("Secret")}`),
    ),
    "/no-main":
      html(`<!doctype html><html><head><title>No Main</title></head><body>
<div id="menu"><a href="/">Home</a></div>
<div class="content"><h1>Article Without Main</h1>
${"<p>This article has no main element, so content is picked by scoring the page. It still has several paragraphs of prose, enough for a reader to call it an article, with commas, sentences, and so on.</p>".repeat(6)}
</div></body></html>`),
    "/large": html(
      page("Large", `<h1>Large</h1><p>${"large content ".repeat(20_000)}</p>`),
    ),
    "/oversized": html(oversizedPage()),
    "/huge": html(page("Huge", `<p>${"y".repeat(3 * 1024 * 1024)}</p>`)),
    "/blocked": () => ({
      status: 403,
      type: "text/html",
      body: "<html><body>Forbidden</body></html>",
    }),
    "/old": () => ({
      status: 301,
      type: "text/html",
      body: "",
      headers: { Location: "/about" },
    }),
    "/plain.txt": () => ({
      status: 200,
      type: "text/plain; charset=utf-8",
      body: "Just plain text.",
    }),
    "/robots.txt": () => ({
      status: 200,
      type: "text/plain",
      // "link" is a substring of the toolkit's own token and must not claim
      // it; the wildcard-heavy rule is the shape that stalls a regex matcher.
      body: `# fixture robots\nUser-agent: link\nDisallow: /\n\nUser-agent: *\nDisallow: /private/\nAllow: /private/open\nDisallow: /${"*a".repeat(12)}$\n\nSitemap: ${origin}/sitemap_index.xml\n`,
    }),
    "/sitemap_index.xml": xml(`<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <sitemap><loc>${origin}/sitemap-pages.xml</loc></sitemap>
  <sitemap><loc>${origin}/sitemap-blog.xml</loc></sitemap>
</sitemapindex>`),
    "/sitemap-pages.xml": xml(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${origin}/</loc></url>
  <url><loc>${origin}/about</loc></url>
  <url><loc>${origin}/pricing</loc></url>
  <url><loc>${origin}/private/secret</loc></url>
</urlset>`),
    "/sitemap-blog.xml": xml(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${origin}/blog/post-1</loc></url>
  <url><loc>${origin}/blog/post-2</loc></url>
</urlset>`),
    "/sitemap.xml": xml(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${origin}/contact</loc></url>
</urlset>`),
  };
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

function closer(server: Server): () => Promise<void> {
  return () =>
    new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
}

/**
 * Start the fixture site. `movedTo` is the origin `/moved` redirects to
 * (default: this site itself); `routes` adds or replaces paths.
 */
export async function startWebSiteFixture(
  options: {
    movedTo?: string;
    routes?: (origin: string) => WebFixtureRoutes;
  } = {},
): Promise<WebSiteFixture> {
  const seen: string[] = [];
  let routes: WebFixtureRoutes = {};
  const server = createServer((req, res) => {
    const requested = new URL(req.url ?? "/", "http://fixture");
    const path = requested.pathname;
    seen.push(path);
    const to = requested.searchParams.get("to");
    if (path === "/redirect" && to) {
      res.writeHead(302, { Location: to });
      res.end();
      return;
    }
    const route = routes[path];
    if (!route) {
      res.writeHead(404, { "Content-Type": "text/html" });
      res.end("<html><body>Not found</body></html>");
      return;
    }
    const out = route();
    const send = (): void => {
      res.writeHead(out.status, {
        "Content-Type": out.type,
        ...(out.headers ?? {}),
      });
      res.end(out.body);
    };
    if (out.delayMs) {
      setTimeout(send, out.delayMs);
    } else {
      send();
    }
  });
  const origin = await listen(server);
  routes = {
    ...buildRoutes(origin, options.movedTo ?? origin),
    ...options.routes?.(origin),
  };
  return { origin, requests: () => [...seen], close: closer(server) };
}

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf-8");
      try {
        resolve(raw ? JSON.parse(raw) : null);
      } catch {
        resolve(raw);
      }
    });
  });
}

export async function startWebVendorMock(): Promise<WebVendorMock> {
  const seen: VendorRequestRecord[] = [];
  const server = createServer((req, res) => {
    void readJson(req).then((body) => {
      const path = req.url ?? "/";
      seen.push({
        path,
        method: req.method ?? "GET",
        authorization: req.headers.authorization,
        headers: req.headers,
        body,
      });
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      const target = (body as { url?: string; urls?: string[] } | null) ?? {};
      if (path === "/fc/v2/scrape" && req.method === "POST") {
        send(200, {
          success: true,
          data: {
            markdown:
              "# Firecrawl Copy\n\nServed by the firecrawl mock. [About](/about)",
            links: [`${new URL(target.url ?? "http://x/").origin}/about`],
            metadata: {
              title: "Firecrawl Title",
              description: "Firecrawl description",
              language: "en",
              ogTitle: "FC OG",
              sourceURL: target.url,
              url: target.url,
              statusCode: 200,
              contentType: "text/html",
            },
          },
        });
        return;
      }
      if (path === "/fc-down/v2/scrape") {
        send(503, { success: false, error: "firecrawl mock is down" });
        return;
      }
      if (path === "/c4/crawl" && req.method === "POST") {
        const url = target.urls?.[0] ?? "";
        send(200, {
          success: true,
          results: [
            {
              url,
              success: true,
              status_code: 200,
              html: `<html lang="de"><head><title>Crawl4AI Page</title></head><body><main><h1>Crawl4AI Copy</h1><p>Served by the crawl4ai mock with enough text to count as content.</p></main></body></html>`,
              markdown: {
                raw_markdown: "# Crawl4AI Copy\n\nRAW markdown with nav",
                fit_markdown:
                  "# Crawl4AI Copy\n\nFIT markdown from the crawl4ai mock.",
              },
              links: {
                internal: [
                  { href: `${new URL(url).origin}/about`, text: "About" },
                ],
                external: [],
              },
              metadata: { title: "Crawl4AI Page", "og:title": "C4 OG" },
            },
          ],
        });
        return;
      }
      if (path.startsWith("/jina/")) {
        const url = decodeURIComponent(path.slice("/jina/".length));
        send(200, {
          code: 200,
          status: 20000,
          data: {
            title: "Jina Title",
            description: "Jina description",
            url,
            content: "# Jina Copy\n\nServed by the jina mock.",
            links: { "About link": `${new URL(url).origin}/about` },
          },
        });
        return;
      }
      send(404, { success: false, error: "no such mock route" });
    });
  });
  const origin = await listen(server);
  return { origin, requests: () => [...seen], close: closer(server) };
}
