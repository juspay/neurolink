#!/usr/bin/env node
// Builds the NeuroLink Dashboard (dashboard/, a SvelteKit static SPA with its own lockfile) and
// copies the result to dist/dashboard, which `neurolink serve --dashboard` serves by default and
// package.json `files` ships.
//
//   node scripts/build-dashboard.mjs            # install (frozen lockfile) + build + copy
//   node scripts/build-dashboard.mjs --no-install
//
// Exits non-zero when any step fails or the build produced no index.html, so a packaging run can
// never ship an empty dashboard directory and report success.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const appDir = join(root, "dashboard");
const buildDir = join(appDir, "build");
const outDir = join(root, "dist", "dashboard");
const install = !process.argv.includes("--no-install");

function run(command, args, cwd) {
  const shown = `${command} ${args.join(" ")}`;
  console.log(`[dashboard] ${shown}  (in ${cwd.replace(root, ".")})`);
  const result = spawnSync(command, args, { cwd, stdio: "inherit", env: process.env });
  if (result.error) {
    throw new Error(`${shown} could not start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`${shown} exited with ${result.status}`);
  }
}

function countFiles(dir) {
  let files = 0;
  let bytes = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = countFiles(path);
      files += sub.files;
      bytes += sub.bytes;
    } else {
      files += 1;
      bytes += statSync(path).size;
    }
  }
  return { files, bytes };
}

try {
  if (!existsSync(join(appDir, "package.json"))) {
    throw new Error(`no dashboard project at ${appDir}`);
  }
  if (install) {
    const frozen = existsSync(join(appDir, "pnpm-lock.yaml"));
    run("pnpm", ["install", frozen ? "--frozen-lockfile" : "--no-frozen-lockfile", "--prefer-offline"], appDir);
  }
  run("pnpm", ["run", "build"], appDir);

  const index = join(buildDir, "index.html");
  if (!existsSync(index)) {
    throw new Error(`build finished but ${index} does not exist`);
  }
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(dirname(outDir), { recursive: true });
  cpSync(buildDir, outDir, { recursive: true });

  const { files, bytes } = countFiles(outDir);
  console.log(`[dashboard] copied ${files} files (${(bytes / 1024 / 1024).toFixed(2)} MB) to ${outDir.replace(root, ".")}`);
} catch (error) {
  console.error(`[dashboard] FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
