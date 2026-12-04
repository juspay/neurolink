#!/usr/bin/env node
/**
 * Copies the Whistle engine NeuroLink ships in `models/whistle/` (needle.js, needle.wasm,
 * whistle.cact — pinned Hugging Face revisions, Apache-2.0) into `static/whistle/`, next to the
 * worker that runs them in the browser. Runs before every build; `static/whistle/whistle-worker.js`
 * is authored here and never copied over.
 */
import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const SOURCE = join(ROOT, "..", "models", "whistle");
const TARGET = join(ROOT, "static", "whistle");
const FILES = ["needle.js", "needle.wasm", "whistle.cact"];

mkdirSync(TARGET, { recursive: true });
let copied = 0;
for (const name of FILES) {
  const from = join(SOURCE, name);
  const to = join(TARGET, name);
  if (!existsSync(from)) {
    console.error(`copy-whistle: ${from} is missing; Whistle in the browser will not load.`);
    process.exitCode = 1;
    continue;
  }
  if (existsSync(to) && statSync(to).size === statSync(from).size) continue;
  copyFileSync(from, to);
  copied++;
}
console.log(`copy-whistle: ${copied} file(s) copied, ${FILES.length - copied} already current.`);
