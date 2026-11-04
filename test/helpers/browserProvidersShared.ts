/**
 * Shared setup for the browser-provider suite: finding a Chromium binary,
 * launching one with a DevTools port, and a loopback fixture site. Imports
 * nothing from src/ or dist/.
 */

import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

/** A usable Chromium/Chrome executable, or undefined. */
export async function findChromium(): Promise<string | undefined> {
  const fromEnv = process.env.BROWSER_TEST_CHROMIUM;
  if (fromEnv && fs.existsSync(fromEnv)) {
    return fromEnv;
  }
  try {
    const pw = await import("playwright");
    const exe = pw.chromium.executablePath();
    if (exe && fs.existsSync(exe)) {
      return exe;
    }
  } catch {
    // playwright not installed
  }
  // Another Playwright version's download works too (driven over CDP).
  const caches = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(os.homedir(), "Library", "Caches", "ms-playwright"),
    path.join(os.homedir(), ".cache", "ms-playwright"),
  ].filter((p): p is string => !!p && fs.existsSync(p));
  const relative = [
    "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-linux64/chrome",
    "chrome-linux/chrome",
    "chrome-win64/chrome.exe",
  ];
  for (const cache of caches) {
    const dirs = fs
      .readdirSync(cache)
      .filter((d) => /^chromium-\d+$/.test(d))
      .sort()
      .reverse();
    for (const dir of dirs) {
      for (const rel of relative) {
        const exe = path.join(cache, dir, rel);
        if (fs.existsSync(exe)) {
          return exe;
        }
      }
    }
  }
  return undefined;
}

/** A Chromium started with a DevTools port, for the cdp cases. */
export type LaunchedChrome = {
  wsEndpoint: string;
  port: number;
  process: ChildProcess;
  stop(): Promise<void>;
};

export async function launchChromeWithCdp(
  executable: string,
): Promise<LaunchedChrome> {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nl-cdp-"));
  const child = spawn(
    executable,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  const wsEndpoint = await new Promise<string>((resolve, reject) => {
    let buffered = "";
    const timer = setTimeout(
      () => reject(new Error("Chromium did not print a DevTools endpoint")),
      20_000,
    );
    child.stderr?.on("data", (chunk: Buffer) => {
      buffered += chunk.toString();
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(buffered);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chromium exited early (code ${code})`));
    });
  });
  const port = Number(new URL(wsEndpoint).port);
  return {
    wsEndpoint,
    port,
    process: child,
    stop: async () => {
      if (child.exitCode === null) {
        const exited = new Promise((r) => child.once("exit", r));
        child.kill("SIGKILL");
        await exited;
      }
      fs.rmSync(userDataDir, { recursive: true, force: true });
    },
  };
}

/** True when the Chromium's DevTools HTTP endpoint still answers. */
export async function chromeAlive(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`);
    return res.ok;
  } catch {
    return false;
  }
}

const HOME_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Fixture Home</title>
<meta name="theme-color" content="#0a7cff">
<meta name="description" content="A fixture page">
<meta property="og:image" content="/og.png">
<meta property="og:title" content="Fixture OG">
<link rel="icon" href="/favicon.png" sizes="32x32" type="image/png">
<link rel="apple-touch-icon" href="/touch.png">
<style>
  @font-face { font-family: "Fixture Sans"; src: url(/fixture-sans.woff2) format("woff2"); font-weight: 400; }
  :root { --accent: #0a7cff; --radius-lg: 12px; }
  body { margin: 0; color: rgb(20, 20, 20); background-color: rgb(250, 250, 250); font-family: "Fixture Sans", Arial, sans-serif; }
  h1 { color: rgb(10, 20, 30); font-size: 40px; font-weight: 700; }
  button { border-radius: 8px; background-color: rgb(10, 124, 255); color: rgb(255, 255, 255); }
  nav a { color: rgb(0, 0, 238); }
  .secret { display: none; }
</style>
</head>
<body>
<nav aria-label="Primary"><a href="/">Home</a> <a href="/page2">Second page</a></nav>
<main>
  <h1>Welcome to the fixture</h1>
  <p>Some introductory paragraph text.</p>
  <div class="secret">hidden secret text</div>
  <form action="/search" method="get">
    <label for="q">Search terms</label>
    <input id="q" name="q" type="text" placeholder="Type here">
    <button type="submit">Go</button>
  </form>
  <button id="counter" onclick="this.textContent='Clicked ' + (Number(this.dataset.n = (Number(this.dataset.n||0)+1)))">Count me</button>
</main>
</body>
</html>`;

const PAGE_TWO = `<!doctype html>
<html><head><title>Second Page</title></head>
<body style="margin:0"><h1>Page two</h1><div style="height:3000px">tall</div></body></html>`;

function searchPage(q: string): string {
  const safe = q.replace(/[<>&"]/g, "");
  return `<!doctype html><html><head><title>Results for ${safe}</title></head><body><h1>Results</h1><p>${safe}</p></body></html>`;
}

const LOGIN_PAGE = `<!doctype html>
<html><head><title>Sign in</title></head>
<body><form>
  <label for="user">User name</label>
  <input id="user" type="text" value="visible-user">
  <label for="pw">Password</label>
  <input id="pw" type="password" value="hunter2-secret">
  <label for="card">Card number</label>
  <input id="card" type="text" autocomplete="cc-number" value="4111111111111111">
  <label for="empty">Empty secret</label>
  <input id="empty" type="password">
</form></body></html>`;

/**
 * The fixture site on a loopback port. It also answers absolute-URI requests,
 * so a Chromium started with `--proxy-server=<url>` reaches it under a
 * non-loopback host name (`PUBLIC_ORIGIN`) without leaving loopback.
 */
export type FixtureSite = {
  url: string;
  /**
   * `METHOD path` of every request, `UPGRADE path` per direct websocket and
   * `CONNECT host:port` per tunnel a proxied Chromium asks for.
   */
  hits: string[];
  close(): Promise<void>;
};

/** A public (TEST-NET-3) origin the proxied Chromium maps to the fixture. */
export const PUBLIC_ORIGIN = "http://203.0.113.10";

export async function startFixtureSite(): Promise<FixtureSite> {
  const hits: string[] = [];
  const site: FixtureSite = { url: "", hits, close: async () => {} };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    hits.push(`${req.method ?? ""} ${u.pathname}`);
    const html = (body: string) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(body);
    };
    if (u.pathname === "/") {
      html(HOME_PAGE);
    } else if (u.pathname === "/page2") {
      html(PAGE_TWO);
    } else if (u.pathname === "/search") {
      html(searchPage(u.searchParams.get("q") ?? ""));
    } else if (u.pathname === "/login") {
      html(LOGIN_PAGE);
    } else if (u.pathname === "/secret") {
      html(
        "<!doctype html><html><head><title>Internal</title></head><body><h1>INTERNAL-ONLY-MARKER</h1></body></html>",
      );
    } else if (u.pathname === "/redirect-private") {
      res.writeHead(302, { location: `${site.url}/secret` });
      res.end();
    } else if (u.pathname === "/embeds-private") {
      html(
        `<!doctype html><html><head><title>Public page</title></head><body><h1>Public heading</h1>` +
          `<img src="${site.url}/pixel" alt="pixel"><iframe src="${site.url}/secret"></iframe>` +
          `<button id="real">Real button</button></body></html>`,
      );
    } else if (u.pathname === "/opens-socket") {
      html(
        `<!doctype html><html><head><title>socket-pending</title></head><body><h1>Socket page</h1><script>
const ws = new WebSocket(${JSON.stringify(
          u.searchParams.get("target") === "public"
            ? `${PUBLIC_ORIGIN.replace("http", "ws")}/socket`
            : `${site.url.replace("http", "ws")}/socket`,
        )});
ws.onopen = () => { document.title = "socket-open"; };
ws.onclose = () => { if (document.title !== "socket-open") document.title = "socket-refused"; };
</script></body></html>`,
      );
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  server.on("upgrade", (req, socket) => {
    hits.push(`UPGRADE ${new URL(req.url ?? "/", "http://x").pathname}`);
    socket.destroy();
  });
  // A proxied Chromium tunnels a WebSocket to a non-loopback host here.
  server.on("connect", (req, socket) => {
    hits.push(`CONNECT ${req.url ?? ""}`);
    socket.destroy();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;
  site.url = `http://127.0.0.1:${port}`;
  site.close = () =>
    new Promise<void>((r) => {
      server.closeAllConnections();
      server.close(() => r());
    });
  return site;
}

/** Poll `fn` until it returns true or `ms` elapses. */
export async function waitFor(fn: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (fn()) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return fn();
}
