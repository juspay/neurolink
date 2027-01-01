#!/usr/bin/env tsx
/** Offline public SDK regression tests for Unicode text similarity. */
import "./helpers/credentialFreeEnv.js";
import { createContentSimilarityScorer } from "../dist/index.js";
import { assertEqual, defineSuite } from "./helpers/harness.js";
import { assertDistFresh } from "./helpers/distFreshness.js";

assertDistFresh();
const { test, runSuite } = defineSuite("Content similarity", { offline: true });
const cases = [
  [{}, "दिल्ली", "मुंबई", 0],
  [{}, "猫", "犬", 0],
  [{}, "कल", "काल", 0],
  [{}, "東京 ２０２６", "東京 ２０２７", 3.33],
  [{}, "café", "cafe\u0301", 10],
  [{}, "Hello, WORLD_1!", "hello world_1", 10],
  [{ normalizeText: false }, "café", "cafe\u0301", 0],
  [{ metric: "levenshtein" }, "a𠀀", "b𠀁", 0],
  [{ metric: "levenshtein" }, "a𠀀", "a𠀁", 5],
  [{ tokenLevel: "character" }, "a𠀀", "b𠀁", 0],
  [{ tokenLevel: "character" }, "a𠀀", "a𠀁", 3.33],
  [{ tokenLevel: "ngram", ngramSize: 2 }, "a𠀀", "a𠀁", 0],
  [{ metric: "levenshtein" }, "𠀀".repeat(5001), "𠀁".repeat(5001), 0],
  [{}, "great ❤️", "great ❤", 10],
  [{}, "I love it ❤️", "I love it", 10],
  [{}, "1️⃣ go", "1 go", 10],
  [{ tokenLevel: "ngram", ngramSize: 2, normalizeText: false }, "𠀀", "𠀁", 0],
  [{ tokenLevel: "ngram", ngramSize: 2 }, "猫", "犬", 0],
  [{ tokenLevel: "ngram", ngramSize: 2 }, "猫", "猫", 10],
] as const;

for (const [
  index,
  [config, response, groundTruth, expected],
] of cases.entries()) {
  await test(`Unicode similarity case ${index + 1}`, async () => {
    const scorer = await createContentSimilarityScorer(config);
    const result = await scorer.score({
      query: "Compare",
      response,
      groundTruth,
    });
    assertEqual(result.score, expected, "Incorrect similarity score");
  });
}

await runSuite();
