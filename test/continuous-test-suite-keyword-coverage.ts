#!/usr/bin/env tsx
/** Offline public SDK regression tests for per-request keyword coverage. */
import "./helpers/credentialFreeEnv.js";
import { createKeywordCoverageScorer } from "../dist/index.js";
import { defineSuite } from "./helpers/harness.js";
import { assertDistFresh } from "./helpers/distFreshness.js";

assertDistFresh();
const { test, runSuite } = defineSuite("Keyword coverage", { offline: true });
await test("Dynamic sources, weighting, concurrency and validation", async () => {
  const scorer = await createKeywordCoverageScorer({
    ruleCombination: "weighted",
    keywordWeights: { python: 3, rust: 1 },
    synonyms: { python: ["cpython"] },
  });
  const configuredScorer = await createKeywordCoverageScorer({
    keywords: ["rust"],
  });
  const cases = [
    {
      input: {
        query: "Compare",
        response: "java",
        custom: { keywords: ["python", "rust"] },
      },
      score: 0,
      found: [],
      missing: ["python", "rust"],
      weighted: 0,
    },
    {
      input: {
        query: "Compare",
        response: "Python",
        groundTruth: "Python Rust",
      },
      score: 7.5,
      found: ["python"],
      missing: ["rust"],
      weighted: 0.75,
    },
    {
      input: {
        query: "Compare",
        response: "rust",
        context: ["Python", "Rust"],
      },
      score: 2.5,
      found: ["rust"],
      missing: ["python"],
      weighted: 0.25,
    },
    {
      input: {
        query: "Compare",
        response: "cpython",
        custom: { keywords: ["python"] },
      },
      score: 9,
      found: ["python"],
      missing: [],
      weighted: 0.9,
    },
    {
      input: { query: "Compare", response: "rust", groundTruth: "python" },
      score: 0,
      found: [],
      missing: ["python"],
      weighted: 0,
    },
  ];
  const results = await Promise.all(
    cases.map(({ input }) => scorer.score(input)),
  );
  for (const [index, result] of results.entries()) {
    const expected = cases[index];
    const details = result.metadata?.coverageDetails;
    if (
      result.score !== expected.score ||
      result.metadata?.ruleCount !==
        expected.found.length + expected.missing.length ||
      !details ||
      typeof details !== "object" ||
      Array.isArray(details) ||
      details.totalKeywords !==
        expected.found.length + expected.missing.length ||
      JSON.stringify(details.foundKeywords) !==
        JSON.stringify(expected.found) ||
      JSON.stringify(details.missingKeywords) !==
        JSON.stringify(expected.missing) ||
      details.coverageRatio !==
        expected.found.length /
          (expected.found.length + expected.missing.length) ||
      typeof details.weightedCoverage !== "number" ||
      !Number.isFinite(details.weightedCoverage) ||
      Math.abs(details.weightedCoverage - expected.weighted) > 1e-10
    ) {
      throw new Error(
        `Incorrect score or coverage details in case ${index + 1}`,
      );
    }
  }
  const configured = await configuredScorer.score({
    query: "Compare",
    response: "rust",
    custom: { keywords: ["python"] },
  });
  const noKeywords = await scorer.score({ query: "Compare", response: "java" });
  if (
    scorer.getRules().length !== 0 ||
    configured.score !== 10 ||
    configured.metadata?.ruleCount !== 1 ||
    noKeywords.score !== 10 ||
    noKeywords.metadata?.noKeywordsConfigured !== true
  ) {
    throw new Error(
      "Configured rules, no-keyword fallback, or instance reuse changed",
    );
  }
  const directScorer = await createKeywordCoverageScorer({
    wordBoundary: false,
  });
  const missingResponse = {
    query: "Compare",
    response: "",
    custom: { keywords: ["python"] },
  };
  Reflect.deleteProperty(missingResponse, "response");
  const invalid = await directScorer.score(missingResponse);
  const valid = await directScorer.score({
    ...missingResponse,
    response: "python",
  });
  if (
    !invalid.error?.includes("Missing required input: response") ||
    valid.score !== 10
  ) {
    throw new Error("Direct scoring did not preserve input validation");
  }
});

await runSuite();
