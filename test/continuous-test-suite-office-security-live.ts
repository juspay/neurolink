#!/usr/bin/env tsx
/**
 * Continuous Test Suite: an ordinary Office document reaches a real model.
 *
 * Attaches an ordinary .docx and requires its text to come back through a
 * live `generate()`. The Office paths bound how far a zip member may inflate;
 * this case is what fails if that bound is ever tightened into refusing
 * legitimate documents. It needs provider credentials and skips without them,
 * which is why it is kept apart from the offline cases in
 * `continuous-test-suite-office-security.ts`.
 *
 * Run: npx tsx test/continuous-test-suite-office-security-live.ts
 */

import "dotenv/config";
import * as fs from "node:fs";
import * as path from "node:path";
import { defineSuite, assert, tempDir, Skip } from "./helpers/harness.js";
import { docxMembers, writeOfficeZip } from "./helpers/officeBombFixtures.js";
import { hasPackage } from "./helpers/officeFixtures.js";
import "./helpers/requireFreshDist.js";
import { NeuroLink } from "../dist/index.js";

const { test, runSuite } = defineSuite("Office document delivery (live)");

const dir = tempDir("neurolink-office-security-live-");

/** Hidden in the ordinary fixture; no prior, so it can only be read. */
const TOKEN = "84317";

const PROVIDER = process.env.MM_TEST_PROVIDER ?? "vertex";

function hasCredentials(): boolean {
  switch (PROVIDER) {
    case "vertex":
    case "google-vertex":
      return Boolean(
        process.env.GOOGLE_VERTEX_PROJECT ||
        process.env.GOOGLE_APPLICATION_CREDENTIALS,
      );
    case "openai":
      return Boolean(process.env.OPENAI_API_KEY);
    case "anthropic":
      return Boolean(process.env.ANTHROPIC_API_KEY);
    default:
      return false;
  }
}

/** mammoth is optional; without it the document never reaches a parser. */
async function requireExtractor(pkg: string): Promise<void> {
  if (!(await hasPackage(pkg))) {
    throw new Skip(
      `${pkg} is not installed — the document would never be extracted, so this test cannot prove anything`,
    );
  }
}

await test("an ordinary Word document still reaches the model through generate()", async () => {
  await requireExtractor("mammoth");
  if (!hasCredentials()) {
    throw new Skip(
      `no credentials for provider "${PROVIDER}" — skipping live assertion`,
    );
  }
  const fixture = await writeOfficeZip(
    path.join(dir, "ok.docx"),
    docxMembers(TOKEN),
  );
  const result = await new NeuroLink().generate({
    input: {
      text: "What is the access code in the attached document? Reply with only the digits.",
      files: [fixture],
    },
    provider: PROVIDER,
    maxTokens: 128,
    timeout: 120_000,
  });
  assert(
    (result.content ?? "").includes(TOKEN),
    "the document's contents reached the model and came back",
  );
});

try {
  fs.rmSync(dir, { recursive: true, force: true });
} catch {
  /* ignore */
}

await runSuite();
