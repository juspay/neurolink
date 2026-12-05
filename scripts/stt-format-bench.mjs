#!/usr/bin/env node
// Dictation formatting benchmark: runs every case in test/fixtures/stt-format-bench.json through
// NeuroLink's real correction pipeline (the built dist, with the environment's rewrite model and
// decision provider) and checks the structure of what
// comes back. A fixed-text stand-in engine replaces speech recognition, so only formatting is
// under test. It makes real, paid model calls.
//
// Run: pnpm run build && node scripts/stt-format-bench.mjs [--env FILE]... [--only ID,ID] [--json OUT]
// Without --env it reads ./.env (variables already set win).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = resolve(new URL("..", import.meta.url).pathname);
const args = process.argv.slice(2);
const flag = (name) => {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1]) {
      out.push(args[++i]);
    }
  }
  return out;
};

/** The files' variables exactly as `set -a; source …` sees them (bash does the quoting). */
function loadEnv(files) {
  const present = files.filter((f) => existsSync(f));
  if (!present.length) {
    return;
  }
  const script = `set -a; ${present.map((f) => `source ${JSON.stringify(f)};`).join(" ")} env -0`;
  const out = spawnSync("bash", ["-c", script], { encoding: "utf8", env: {} });
  for (const entry of (out.stdout ?? "").split("\0")) {
    const at = entry.indexOf("=");
    const key = at > 0 ? entry.slice(0, at) : "";
    if (/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) && process.env[key] === undefined && !["PWD", "SHLVL", "_", "OLDPWD"].includes(key)) {
      process.env[key] = entry.slice(at + 1);
    }
  }
}

const envFiles = flag("--env");
loadEnv(envFiles.length ? envFiles : [join(ROOT, ".env")]);

const only = new Set(flag("--only").flatMap((s) => s.split(",")).filter(Boolean));
const bench = JSON.parse(readFileSync(join(ROOT, "test/fixtures/stt-format-bench.json"), "utf8"));
const cases = bench.cases.filter((c) => only.size === 0 || only.has(c.id));

const { NeuroLink, STTProcessor } = await import(pathToFileURL(join(ROOT, "dist/index.js")).href);

/** One second of silence: the stand-in engine ignores the audio. */
const WAV = (() => {
  const data = Buffer.alloc(32000);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write("WAVE", 8);
  h.write("fmt ", 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24);
  h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
})();

/** Words a written form or a list's layout may legitimately absorb; never counted as lost. */
const NOT_CONTENT = new Set(
  (
    "the and but for are was were you your can will with that this from have has had our out not " +
    "one two three four five six seven eight nine ten eleven twelve twenty thirty forty fifty hundred " +
    "thousand percent first second third fourth fifth sixth last lastly finally next then also " +
    "things thing items item points point steps step number couple few options topics reasons questions " +
    "changes tasks ideas cheezein cheezen baatein " +
    "aur hain hai pehla pehle doosra teesra phir mein ke ki ko se liye cheezein kaam " +
    "full stop new line paragraph bullet comma period um uh like"
  ).split(" "),
);
// Negations always carry meaning: put "not" back after the generic stop list.
NOT_CONTENT.delete("not");

const letterWords = (t) => (t.toLowerCase().match(/[\p{L}\p{M}]+/gu) ?? []).filter(Boolean);
const ITEM = /^\s*(?:([-*•])|(\d+)[.)])\s+\S/u;

function check(c, text) {
  const lines = text.split(/\r?\n/u);
  const items = lines.filter((l) => ITEM.test(l));
  const isList = items.length >= 2;
  const ordered = isList && items.every((l) => /^\s*\d+[.)]\s/u.test(l));
  const problems = [];
  const e = c.expect;
  if (e.is_list !== isList) {
    problems.push(e.is_list ? "no list" : "unwanted list");
  } else if (isList) {
    if (e.item_count !== undefined && e.item_count !== items.length) {
      problems.push(`items ${items.length}≠${e.item_count}`);
    }
    if (e.ordered !== undefined && e.ordered !== ordered) {
      problems.push(e.ordered ? "not numbered" : "numbered");
    }
  }
  const out = letterWords(text);
  const outSet = new Set(out);
  const joined = out.join("");
  const missing = (e.must_contain ?? []).filter(
    (w) => !outSet.has(w.toLowerCase()) && !joined.includes(w.toLowerCase()),
  );
  if (missing.length) {
    problems.push(`missing ${missing.join(",")}`);
  }
  const lost =
    c.check_words === false
      ? []
      : [...new Set(letterWords(c.text))].filter(
          (w) => w.length >= 3 && !NOT_CONTENT.has(w) && !outSet.has(w) && !joined.includes(w),
        );
  return { structureOk: problems.filter((p) => !p.startsWith("missing")).length === 0, problems, lost, items: items.length };
}

const nl = new NeuroLink();
const results = [];
const CONCURRENCY = Number(process.env.STT_BENCH_CONCURRENCY ?? 3);
let next = 0;
async function worker() {
  while (next < cases.length) {
    const c = cases[next++];
    const name = `format-bench-${c.id}`;
    STTProcessor.registerHandler(name, {
      isConfigured: () => true,
      getSupportedFormats: () => ["wav"],
      transcribe: async () => ({ text: c.text, language: c.transliterate === "native" ? "hi" : "en" }),
    });
    const started = Date.now();
    let text = "";
    let steps = [];
    let error;
    try {
      const res = await nl.transcribe({
        audio: WAV,
        provider: name,
        correction: {
          enabled: true,
          punctuate: true,
          rewrite: "auto",
          cleanup: "clean",
          transliterate: c.transliterate ?? "latin",
          context: "Dictation typed into the app in focus. Keep the speaker's own words and language; never translate.",
          format: { target: c.target, smart: true, app: c.app },
        },
      });
      text = res.text;
      steps = res.steps;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    const ms = Date.now() - started;
    const verdict = error ? { structureOk: false, problems: ["error"], lost: [], items: 0 } : check(c, text);
    results.push({ ...c, out: text, steps, ms, error, ...verdict });
    process.stderr.write(verdict.problems.length || verdict.lost.length ? "x" : ".");
  }
}
await Promise.all(Array.from({ length: Math.min(CONCURRENCY, cases.length) }, worker));
process.stderr.write("\n");

const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(1)}%` : "-");
const q = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : 0;
};
const passed = results.filter((r) => r.problems.length === 0 && r.lost.length === 0);
const structure = results.filter((r) => r.structureOk);
const lostWords = results.reduce((n, r) => n + r.lost.length, 0);
console.log(`cases ${results.length} · pass ${pct(passed.length, results.length)} (${passed.length}) · structure correct ${pct(structure.length, results.length)} (${structure.length}) · lost content words ${lostWords}`);
const ms = results.map((r) => r.ms);
console.log(`latency per call: p50 ${q(ms, 0.5)} ms · p90 ${q(ms, 0.9)} ms · max ${Math.max(...ms)} ms`);
const byCat = new Map();
for (const r of results) {
  const b = byCat.get(r.category) ?? { n: 0, ok: 0 };
  b.n++;
  if (r.problems.length === 0 && r.lost.length === 0) {b.ok++;}
  byCat.set(r.category, b);
}
console.log("per category: " + [...byCat].map(([k, v]) => `${k} ${v.ok}/${v.n}`).join(" · "));
for (const r of results.filter((x) => x.problems.length || x.lost.length)) {
  console.log(`\n✗ ${r.id} [${r.category}] ${r.ms} ms: ${[...r.problems, ...(r.lost.length ? [`lost ${r.lost.join(",")}`] : [])].join("; ")}`);
  console.log(`  steps: ${JSON.stringify(r.steps)}`);
  console.log(`  out: ${JSON.stringify(r.out)}`);
}
const jsonOut = flag("--json")[0];
if (jsonOut) {
  writeFileSync(jsonOut, JSON.stringify(results, null, 2));
}
process.exit(0);
