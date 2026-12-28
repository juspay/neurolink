#!/usr/bin/env tsx
/**
 * Continuous Test Suite: environment backups
 *
 * The setup tool keeps its backups of `.env` outside the working tree, in a
 * folder only the owner can read, and still lists the backups an earlier
 * version left in `env-backups/` beside the file. Nothing is moved or deleted.
 *
 * Every path here is inside one temporary folder this suite creates; the
 * `.env` it backs up is a file of two made-up lines written by the suite.
 * Every manager gets either a backup folder or a home folder in there, so none
 * can name a real location.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineSuite } from "./helpers/harness.js";
import { EnvironmentManager } from "../tools/automation/environmentManager.js";

const { test, runSuite } = defineSuite("Environment backups", {
  offline: true,
});

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "nl-env-backups-"));
const PROJECT = path.join(ROOT, "project");
const BACKUPS = path.join(ROOT, "outside", "backups");
const LEGACY = path.join(PROJECT, "env-backups");
const ENV_FILE = path.join(PROJECT, ".env");
const ENV_EXAMPLE = path.join(PROJECT, ".env.example");
const HOME = path.join(ROOT, "home");
const OLD_BACKUP = ".env.backup.2026-01-01T00-00-00-000Z";

fs.mkdirSync(LEGACY, { recursive: true });
fs.writeFileSync(ENV_FILE, "FIRST=one\nSECOND=two\n");
fs.writeFileSync(path.join(LEGACY, OLD_BACKUP), "FIRST=old\n");
fs.writeFileSync(path.join(LEGACY, `${OLD_BACKUP}.hash`), "0");

const manager = new EnvironmentManager({
  envFile: ENV_FILE,
  envExample: ENV_EXAMPLE,
  backupDir: BACKUPS,
  legacyBackupDir: LEGACY,
});

const mode = (target: string) => fs.statSync(target).mode & 0o777;

await test("a backup lands outside the project, readable by the owner only", async () => {
  const before = fs.readdirSync(PROJECT).sort();
  const backupFile = await manager.backupExistingEnv();

  assert.equal(path.dirname(backupFile), BACKUPS);
  assert.ok(path.relative(PROJECT, backupFile).startsWith(".."));
  assert.equal(fs.readFileSync(backupFile, "utf-8"), "FIRST=one\nSECOND=two\n");
  assert.deepEqual(fs.readdirSync(PROJECT).sort(), before);
  assert.deepEqual(fs.readdirSync(LEGACY).sort(), [
    OLD_BACKUP,
    `${OLD_BACKUP}.hash`,
  ]);
  if (process.platform !== "win32") {
    assert.equal(mode(BACKUPS), 0o700);
    for (const file of fs.readdirSync(BACKUPS)) {
      assert.equal(mode(path.join(BACKUPS, file)), 0o600, file);
    }
  }
});

await test("a folder that was open to others is closed on the next backup", async () => {
  if (process.platform === "win32") {
    return;
  }
  fs.chmodSync(BACKUPS, 0o755);
  await manager.backupExistingEnv();
  assert.equal(mode(BACKUPS), 0o700);
});

await test("old and new backups are both listed, without their side files", async () => {
  const backups = await manager.findBackups();
  const dirs = backups.map((backup) => path.dirname(backup.path));

  assert.ok(dirs.includes(BACKUPS) && dirs.includes(LEGACY));
  assert.ok(
    backups.every((backup) => /^\.env\.backup\.[^.]+$/.test(backup.file)),
  );
  const old = backups.find((backup) => backup.file === OLD_BACKUP);
  assert.equal(old?.path, path.join(LEGACY, OLD_BACKUP));
  assert.equal(old?.metadata, undefined);
  const fresh = backups.find((backup) => path.dirname(backup.path) === BACKUPS);
  assert.equal(fresh?.metadata?.variableCount, 2);
});

await test("without a backup folder option, backups go under the home folder, one folder per project", () => {
  const first = new EnvironmentManager({
    envFile: ENV_FILE,
    envExample: ENV_EXAMPLE,
    homeDir: HOME,
  });
  const second = new EnvironmentManager({
    envFile: path.join(ROOT, "other", "project", ".env"),
    envExample: ENV_EXAMPLE,
    homeDir: HOME,
  });

  assert.ok(
    first.backupDir.startsWith(path.join(HOME, ".neurolink") + path.sep),
  );
  assert.ok(second.backupDir.startsWith(HOME + path.sep));
  assert.ok(path.relative(PROJECT, first.backupDir).startsWith(".."));
  assert.notEqual(first.backupDir, second.backupDir);
  assert.equal(first.legacyBackupDir, LEGACY);
});

await test("an old folder that cannot be read does not hide the current backups", async () => {
  const notAFolder = path.join(ROOT, "not-a-folder");
  fs.writeFileSync(notAFolder, "");
  const backups = await new EnvironmentManager({
    envFile: ENV_FILE,
    envExample: ENV_EXAMPLE,
    backupDir: BACKUPS,
    legacyBackupDir: notAFolder,
  }).findBackups();

  assert.ok(backups.length > 0);
  assert.ok(backups.every((backup) => path.dirname(backup.path) === BACKUPS));
});

await test("a current folder that cannot be read does not hide the old backups", async () => {
  const notAFolder = path.join(ROOT, "current-is-a-file");
  fs.writeFileSync(notAFolder, "");
  const options = {
    envFile: ENV_FILE,
    envExample: ENV_EXAMPLE,
    backupDir: notAFolder,
  };
  const backups = await new EnvironmentManager({
    ...options,
    legacyBackupDir: LEGACY,
  }).findBackups();
  assert.deepEqual(
    backups.map((backup) => backup.path),
    [path.join(LEGACY, OLD_BACKUP)],
  );

  // With nothing else to list, the failure itself is the answer.
  await assert.rejects(
    new EnvironmentManager({
      ...options,
      legacyBackupDir: path.join(ROOT, "missing"),
    }).findBackups(),
  );
});

await test("a backup with a broken side file is still listed, without details", async () => {
  const broken = path.join(ROOT, "broken");
  const name = ".env.backup.2026-02-02T00-00-00-000Z";
  fs.mkdirSync(broken);
  fs.writeFileSync(path.join(broken, name), "FIRST=one\n");
  fs.writeFileSync(path.join(broken, `${name}.metadata.json`), "{");
  const backups = await new EnvironmentManager({
    envFile: ENV_FILE,
    envExample: ENV_EXAMPLE,
    backupDir: BACKUPS,
    legacyBackupDir: broken,
  }).findBackups();

  const listed = backups.find((backup) => backup.file === name);
  assert.equal(listed?.path, path.join(broken, name));
  assert.equal(listed?.metadata, undefined);
  assert.ok(backups.some((backup) => path.dirname(backup.path) === BACKUPS));
});

await runSuite();
