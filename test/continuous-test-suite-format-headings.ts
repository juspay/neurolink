#!/usr/bin/env tsx
/** Offline regression coverage for Markdown heading bounds in the public SDK. */
import "./helpers/credentialFreeEnv.js";
import { createFormatScorer, FormatScorerPresets } from "../dist/index.js";
import { assertDistFresh } from "./helpers/distFreshness.js";
import { assertEqual, defineSuite } from "./helpers/harness.js";

assertDistFresh();
const { test, runSuite } = defineSuite("Markdown heading levels", {
  offline: true,
});

await test("The headings preset accepts H1 through H3", async () => {
  const scorer = FormatScorerPresets.markdownWithHeadings();
  const result = await scorer.score({
    query: "Outline",
    response: "# Overview\n## Details\n### Example",
  });
  assertEqual(result.score, 10, "Expected full credit for H1 through H3");
  assertEqual(result.passed, true, "Valid outline failed");
});

const cases = [
  [
    "upper bound applies to later headings",
    { maxHeadingLevel: 3 },
    "## Intro\n#### Detail",
    false,
  ],
  [
    "lower bound applies to every heading",
    { minHeadingLevel: 2 },
    "# Intro\n## Detail",
    false,
  ],
  [
    "lower bound is inclusive",
    { minHeadingLevel: 2 },
    "## Intro\n###### Detail",
    true,
  ],
  [
    "exact level accepts a tab separator",
    { minHeadingLevel: 2, maxHeadingLevel: 2 },
    "##\tIntro",
    true,
  ],
  ["a bound requires a heading", { maxHeadingLevel: 3 }, "**Intro**", false],
  [
    "heading markers must be followed by whitespace",
    { minHeadingLevel: 1 },
    "**Intro**\n##Detail",
    false,
  ],
] as const;

for (const [name, markdownRequirements, response, expected] of cases) {
  await test(name, async () => {
    const scorer = await createFormatScorer({
      expectedFormat: "markdown",
      markdownRequirements,
    });
    const result = await scorer.score({ query: "Outline", response });
    assertEqual(
      result.passed,
      expected,
      "Unexpected heading validation result",
    );
  });
}

await runSuite();
