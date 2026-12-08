#!/usr/bin/env node
/**
 * Design-token gate for the NeuroLink Dashboard.
 *
 * The rule: `src/styles/tokens.css` is the ONLY place a design value may be written down. Every other
 * stylesheet and every component `<style>` block may only CONSUME tokens (`var(--nl-*)`). A revamp of
 * the UI must therefore be possible by editing that one file.
 *
 * What fails the build (anywhere except tokens.css):
 *   colour      a hex (#fff, #16202b), rgb()/hsl()/oklch()/… function, or a named colour (white, black, …)
 *   font        a `font-family` or `font` shorthand whose family is not a var(--nl-font-*)
 *   type-size   a `font-size` that is not var(--nl-text-*) / inherit
 *   shadow      a `box-shadow` / `text-shadow` / `filter: drop-shadow` that is not var(--nl-shadow-*) / none
 *   motion      a literal duration (120ms, 1.6s) or cubic-bezier() in transition/animation declarations
 *   layer       a literal `z-index`
 *   radius      a literal `border-radius` other than 0 / 50% / var(--nl-radius-*)
 *   token-def   a `--nl-*` custom property DEFINED outside tokens.css
 *   stylesheet  a .css file under src/ other than styles/tokens.css and styles/base.css, or any @import
 *   inline      a colour or font literal inside a markup `style="…"` attribute
 *
 * Warnings (reported, never failing): literal px/rem in padding/margin/gap/width/height — structural
 * sizes are allowed, but the list shows drift away from the --nl-space-* scale.
 *
 * Escape hatch: append `/* tokens-ok: <reason> *\/` to a CSS line (or `<!-- tokens-ok: <reason> -->` on a
 * markup line) to accept one exception knowingly. Every exception is printed so reviews see them.
 *
 *   node scripts/check-css-tokens.mjs            # exit 1 on any violation
 *   node scripts/check-css-tokens.mjs --verbose  # also list every accepted exception and warning
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const SRC = join(ROOT, "src");
const TOKENS_FILE = join(SRC, "styles", "tokens.css");
const ALLOWED_CSS_FILES = new Set([TOKENS_FILE, join(SRC, "styles", "base.css")]);
const VERBOSE = process.argv.includes("--verbose");

const NAMED_COLOURS =
  "white|black|red|green|blue|yellow|orange|purple|pink|gray|grey|silver|maroon|navy|teal|aqua|cyan|magenta|lime|olive|brown|gold|violet|indigo|coral|salmon|crimson|tomato|khaki|beige|ivory|tan|chocolate|slategray|slategrey|lightgray|lightgrey|darkgray|darkgrey|whitesmoke|gainsboro|dimgray|dimgrey|royalblue|dodgerblue|steelblue|skyblue|lightblue|rebeccapurple";

const COLOUR_PROPS =
  /^(color|background(-color|-image)?|border(-\w+)?(-color)?|outline(-color)?|fill|stroke|box-shadow|text-shadow|caret-color|accent-color|scrollbar-color|text-decoration-color|column-rule-color)$/;

/** Rules, each tested against one declaration `{ prop, value }`; `reason` names the violation class. */
const RULES = [
  {
    id: "colour",
    test: ({ value }) =>
      /#[0-9a-f]{3,8}\b/i.test(value) ||
      /\b(rgba?|hsla?|oklch|oklab|lab|lch|hwb|color)\(/i.test(value),
    message: "literal colour — use var(--nl-*) from tokens.css",
  },
  {
    id: "colour",
    test: ({ prop, value }) =>
      COLOUR_PROPS.test(prop) && new RegExp(`(^|[\\s,(])(${NAMED_COLOURS})\\b`, "i").test(value),
    message: "named colour — use var(--nl-*) from tokens.css",
  },
  {
    id: "font",
    test: ({ prop, value }) =>
      (prop === "font-family" || prop === "font") &&
      !/var\(--nl-font-/.test(value) &&
      !/^(inherit|initial|unset)$/.test(value),
    message: "font family must come from var(--nl-font-*)",
  },
  {
    id: "type-size",
    test: ({ prop, value }) =>
      prop === "font-size" && !/^(var\(--nl-text-[\w-]+\)|inherit|initial|unset|0)$/.test(value),
    message: "font-size must be var(--nl-text-*) (or inherit)",
  },
  {
    id: "shadow",
    test: ({ prop, value }) =>
      /^(box-shadow|text-shadow)$/.test(prop) &&
      !/^(var\(--nl-shadow-[\w-]+\)|none|inherit|initial|unset)$/.test(value),
    message: "shadow must be var(--nl-shadow-*) or none",
  },
  {
    id: "shadow",
    test: ({ prop, value }) =>
      /^(filter|backdrop-filter)$/.test(prop) &&
      /drop-shadow\(/.test(value) &&
      !/var\(--nl-shadow-/.test(value),
    message: "drop-shadow must come from a token",
  },
  {
    id: "motion",
    test: ({ prop, value }) =>
      /^(transition|animation)(-duration|-delay|-timing-function)?$/.test(prop) &&
      (/(^|[\s,(])\d*\.?\d+(ms|s)\b/.test(value) || /cubic-bezier\(|steps\(/.test(value)),
    message: "durations and easings must be var(--nl-dur-*) / var(--nl-ease-*)",
  },
  {
    id: "layer",
    test: ({ prop, value }) =>
      prop === "z-index" && !/^(var\(|calc\(|auto|inherit|initial|unset)/.test(value),
    message: "z-index must be var(--nl-z-*)",
  },
  {
    id: "radius",
    // Every part of the shorthand (including the `/` elliptical form) must be a token, 0 or 50%.
    test: ({ prop, value }) =>
      /^border(-(top|bottom)-(left|right))?-radius$/.test(prop) &&
      !/^(inherit|initial|unset)$/.test(value) &&
      !value
        .split(/\s*\/\s*|\s+/)
        .every((part) => /^(var\(--nl-radius-[\w-]+\)|0|50%)$/.test(part)),
    message: "border-radius must be var(--nl-radius-*), 0 or 50%",
  },
  {
    id: "token-def",
    test: ({ prop }) => /^--nl-/.test(prop),
    message: "--nl-* tokens are defined in src/styles/tokens.css only",
  },
];

/** Structural sizes are allowed; a literal in these props is reported as a warning so drift stays visible. */
const WARN_PROPS =
  /^(padding|margin|gap|row-gap|column-gap|width|height|min-width|min-height|max-width|max-height|inset|top|right|bottom|left)(-\w+)?$/;

const violations = [];
const warnings = [];
const accepted = [];

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

/** Replace comment bodies with spaces so line numbers survive and commented code is never linted. */
function blankComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/** Yields { prop, value, line, raw, ok } for every declaration in a CSS text (nested blocks included). */
function* declarations(css, lineOffset) {
  const blanked = blankComments(css);
  // A declaration is `prop: value` terminated by `;` or `}` and not followed by `{` (that would be a selector).
  const re = /([a-zA-Z-][\w-]*)\s*:\s*([^;{}]+?)\s*(?=[;}])/g;
  let m;
  while ((m = re.exec(blanked))) {
    const prop = m[1].toLowerCase();
    // Skip pseudo-selectors like `a:hover {` — their "value" runs into a `{`, excluded by the lookahead, but
    // `&:hover` style lines can still match when minified; require the match not to start a block.
    const after = blanked.slice(m.index + m[0].length).trimStart();
    if (after.startsWith("{")) continue;
    const value = m[2].trim();
    const line = lineOf(blanked, m.index) + lineOffset;
    const originalLine = css.split("\n")[line - lineOffset - 1] ?? "";
    const ok = /tokens-ok:\s*([^*]+)\*\//.exec(originalLine);
    yield { prop, value, line, raw: originalLine.trim(), ok: ok ? ok[1].trim() : null };
  }
}

function lint(file, css, lineOffset, isTokensFile) {
  const rel = relative(ROOT, file);
  if (/^\s*@import\b/m.test(blankComments(css)) && !isTokensFile) {
    violations.push({
      file: rel,
      line: lineOffset + 1,
      id: "stylesheet",
      message: "@import is not allowed; tokens.css and base.css are the only stylesheets",
      raw: "@import",
    });
  }
  for (const decl of declarations(css, lineOffset)) {
    if (isTokensFile) continue;
    for (const rule of RULES) {
      if (!rule.test(decl)) continue;
      if (decl.ok) {
        accepted.push({ file: rel, line: decl.line, id: rule.id, reason: decl.ok, raw: decl.raw });
      } else {
        violations.push({
          file: rel,
          line: decl.line,
          id: rule.id,
          message: rule.message,
          raw: decl.raw,
        });
      }
      break;
    }
    if (
      WARN_PROPS.test(decl.prop) &&
      /(^|[\s(])\d*\.?\d+(px|rem|em)\b/.test(decl.value) &&
      !/^(0|1px|2px)$/.test(decl.value)
    ) {
      warnings.push({
        file: rel,
        line: decl.line,
        id: "spacing",
        message: "literal size; prefer the --nl-space-* scale",
        raw: decl.raw,
      });
    }
  }
}

/** Inline `style="…"` attributes in markup: colour and font literals are violations there too. */
function lintMarkup(file, markup) {
  const rel = relative(ROOT, file);
  const re = /style\s*=\s*"([^"]*)"/g;
  let m;
  while ((m = re.exec(markup))) {
    const line = lineOf(markup, m.index);
    const rawLine = markup.split("\n")[line - 1] ?? "";
    const ok = /tokens-ok:\s*([^-]+)-->/.exec(rawLine);
    const value = m[1];
    const bad =
      /#[0-9a-f]{3,8}\b/i.test(value) ||
      /\b(rgba?|hsla?|oklch)\(/i.test(value) ||
      /font-family\s*:/i.test(value) ||
      /font-size\s*:\s*\d/i.test(value);
    if (!bad) continue;
    if (ok)
      accepted.push({ file: rel, line, id: "inline", reason: ok[1].trim(), raw: rawLine.trim() });
    else
      violations.push({
        file: rel,
        line,
        id: "inline",
        message: "design value in an inline style attribute — use a class and tokens",
        raw: rawLine.trim(),
      });
  }
}

for (const file of walk(SRC)) {
  if (file.endsWith(".css")) {
    if (!ALLOWED_CSS_FILES.has(file)) {
      violations.push({
        file: relative(ROOT, file),
        line: 1,
        id: "stylesheet",
        message:
          "only src/styles/tokens.css and src/styles/base.css may exist; put values in tokens.css and rules in the component",
        raw: "",
      });
      continue;
    }
    lint(file, readFileSync(file, "utf8"), 0, file === TOKENS_FILE);
  } else if (file.endsWith(".svelte")) {
    const text = readFileSync(file, "utf8");
    const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/g;
    let m;
    let markup = text;
    while ((m = styleRe.exec(text))) {
      lint(file, m[1], lineOf(text, m.index + m[0].indexOf(">") + 1) - 1, false);
      markup = markup.replace(m[0], m[0].replace(/[^\n]/g, " "));
    }
    markup = markup.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, (s) => s.replace(/[^\n]/g, " "));
    lintMarkup(file, markup);
  }
}

const fmt = (v) => `  ${v.file}:${v.line}  [${v.id}] ${v.message ?? v.reason}\n      ${v.raw}`;

if (VERBOSE || accepted.length) {
  if (accepted.length)
    console.log(`Accepted exceptions (${accepted.length}):\n${accepted.map(fmt).join("\n")}\n`);
}
if (VERBOSE && warnings.length) {
  console.log(`Warnings (${warnings.length}, not failing):\n${warnings.map(fmt).join("\n")}\n`);
}
if (violations.length) {
  console.error(
    `✗ CSS token gate: ${violations.length} violation(s). Design values belong in ${relative(ROOT, TOKENS_FILE)}.\n${violations.map(fmt).join("\n")}`,
  );
  process.exit(1);
}
console.log(
  `✓ CSS token gate: no design values outside ${relative(ROOT, TOKENS_FILE)} (${warnings.length} structural-size warning${warnings.length === 1 ? "" : "s"}; run with --verbose to list).`,
);
