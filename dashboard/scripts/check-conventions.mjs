#!/usr/bin/env node
/**
 * Code-convention gate for the NeuroLink Dashboard (companion to check-css-tokens.mjs).
 * Runs in `pnpm run check` and before every build; any violation fails.
 *
 *   interface     `interface` declarations — the codebase uses `type` only (CLAUDE.md rule 7)
 *   any           explicit `any` (`: any`, `as any`, `<any>`) — type everything
 *   console       `console.log/debug/info` in app code — surface state in the UI, not the console
 *   api-boundary  a `fetch(` call or a `"/api/…"` string outside src/lib/api — every server call goes
 *                 through the typed client so URLs, auth and errors live in one place
 *   css-import    a stylesheet import outside src/routes/+layout.svelte — tokens.css/base.css load once
 *   raw-svg-icon  an inline <svg> in a component instead of `AppIcon` + src/lib/icons.ts — one icon set
 *
 * Escape hatch, used sparingly and visibly: `// conventions-ok: <reason>` on the same line.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const SRC = join(ROOT, "src");
const API_DIR = join(SRC, "lib", "api");
const LAYOUT = join(SRC, "routes", "+layout.svelte");
const ICONS = join(SRC, "lib", "icons.ts");
const APP_ICON = join(SRC, "lib", "components", "common", "AppIcon.svelte");

const violations = [];
const accepted = [];

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

function report(list, file, lineNo, id, message, line) {
  list.push({
    file: relative(ROOT, file),
    line: lineNo,
    id,
    message,
    raw: line.trim().slice(0, 140),
  });
}

function check(file, lineNo, line, id, message) {
  const ok = /conventions-ok:\s*(.+)$/.exec(line);
  if (ok)
    accepted.push({
      file: relative(ROOT, file),
      line: lineNo,
      id,
      message: ok[1].trim(),
      raw: line.trim().slice(0, 140),
    });
  else report(violations, file, lineNo, id, message, line);
}

for (const file of walk(SRC)) {
  if (!/\.(ts|svelte)$/.test(file)) continue;
  const text = readFileSync(file, "utf8");
  const lines = text.split("\n");
  const inApi = file.startsWith(API_DIR);

  // Comments never count: a `/api/…` or `console.log` mentioned in prose is documentation, not code.
  let inBlockComment = false;
  const stripComments = (line) => {
    let out = "";
    let i = 0;
    while (i < line.length) {
      if (inBlockComment) {
        const end = line.indexOf("*/", i);
        if (end === -1) return out;
        inBlockComment = false;
        i = end + 2;
      } else if (line.startsWith("/*", i)) {
        inBlockComment = true;
        i += 2;
      } else if (line.startsWith("//", i)) {
        return out;
      } else {
        out += line[i++];
      }
    }
    return out;
  };
  // String contents never count for the identifier rules (a code sample inside a template literal is data),
  // but they DO count for the path rule, whose whole point is the string "/api/…".
  const blankStrings = (s) =>
    s.replace(/`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, (m) =>
      m.length < 2 ? m : m[0] + " ".repeat(m.length - 2) + m[0],
    );

  lines.forEach((line, i) => {
    const n = i + 1;
    const code = stripComments(line);
    const ident = blankStrings(code);
    if (/^\s*(export\s+)?interface\s+\w/.test(ident))
      check(file, n, line, "interface", "use `type X = { … }`, never `interface`");
    if (/(:\s*any\b|\bas\s+any\b|<any>)/.test(ident) && !/\.d\.ts$/.test(file))
      check(file, n, line, "any", "explicit `any`; type it or use `unknown` with a guard");
    if (/\bconsole\.(log|debug|info)\(/.test(ident))
      check(file, n, line, "console", "no console output in app code; show state in the UI");
    if (!inApi && /\bfetch\s*\(/.test(ident))
      check(file, n, line, "api-boundary", "call the server through src/lib/api, not fetch()");
    if (!inApi && /["'`]\/api\//.test(code))
      check(file, n, line, "api-boundary", "server paths belong in src/lib/api");
    if (file !== LAYOUT && /^\s*import\s+["'][^"']+\.css["']/.test(code))
      check(file, n, line, "css-import", "stylesheets are imported once, in routes/+layout.svelte");
    if (file !== ICONS && file !== APP_ICON && /<svg\b/.test(code) && file.endsWith(".svelte"))
      check(
        file,
        n,
        line,
        "raw-svg-icon",
        "use <AppIcon name> and add the glyph to src/lib/icons.ts",
      );
  });
}

const fmt = (v) =>
  `  ${v.file}:${v.line}  [${v.id}] ${v.message}${v.raw ? `\n      ${v.raw}` : ""}`;

if (accepted.length)
  console.log(`Accepted exceptions (${accepted.length}):\n${accepted.map(fmt).join("\n")}\n`);
if (violations.length) {
  console.error(
    `✗ Conventions gate: ${violations.length} violation(s).\n${violations.map(fmt).join("\n")}`,
  );
  process.exit(1);
}
console.log(
  "✓ Conventions gate: type-only, no any, no console, API calls through src/lib/api, one icon set, one stylesheet import.",
);
