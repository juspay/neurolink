import type { DashboardEvaluateRequest } from "@nl-types";
import { indent, q, sh } from "$lib/utils/code";

/**
 * "Show as code" for Evaluate: `neurolink.evaluate(input, { pipeline | scorers, passThreshold })` and
 * the CLI's `neurolink evaluate run` / `run-pipeline` / `score <scorer>` with their real flags
 * (src/cli/commands/evaluate.ts: --input/-i, --output/-o, --context/-c, --ground-truth/-g,
 * --pipeline/-p, --scorer/-s, --preset, --threshold, --json, --verbose).
 */

export function evaluateSdkCode(request: DashboardEvaluateRequest): string {
  const input: Record<string, unknown> = { query: request.query, response: request.response };
  if (request.context?.length) input.context = request.context;
  if (request.groundTruth) input.groundTruth = request.groundTruth;
  const options: string[] = [];
  if (request.preset) options.push(`pipeline: ${q(request.preset)}`);
  else if (request.scorers?.length) options.push(`scorers: ${q(request.scorers)}`);
  if (request.passThreshold !== undefined) options.push(`passThreshold: ${request.passThreshold}`);
  if (request.executionMode) options.push(`executionMode: ${q(request.executionMode)}`);
  return [
    `import { NeuroLink } from "@juspay/neurolink";`,
    ``,
    `const neurolink = new NeuroLink();`,
    `const result = await neurolink.evaluate(`,
    `  ${indent(JSON.stringify(input, null, 2), 2)},`,
    `  { ${options.join(", ")} },`,
    `);`,
    ``,
    `// One ScoreResult per scorer, then the aggregate`,
    `for (const s of result.scores) console.log(s.scorerId, s.normalizedScore, s.passed, s.reasoning);`,
    `console.log(result.overallScore, result.passed, result.aggregationMethod);`,
  ].join("\n");
}

export function evaluateCliCode(request: DashboardEvaluateRequest): string {
  const lines: string[] = [];
  const common = [
    `  --input ${sh(request.query || "the question that was asked")}`,
    `  --output ${sh(request.response)}`,
  ];
  if (request.context?.length) common.push(`  --context ${sh(JSON.stringify(request.context))}`);
  if (request.groundTruth) common.push(`  --ground-truth ${sh(request.groundTruth)}`);

  if (request.preset) {
    lines.push(`neurolink evaluate run`, ...common, `  --pipeline ${request.preset}`);
  } else {
    lines.push(`neurolink evaluate run`, ...common);
    for (const id of request.scorers ?? []) lines.push(`  --scorer ${id}`);
  }
  lines.push(`  --json`);
  const run = lines.join(" \\\n");

  const single = request.scorers?.length === 1 ? request.scorers[0] : undefined;
  if (single) {
    return [
      run,
      `# or, one scorer on its own:`,
      [`neurolink evaluate score ${single}`, ...common].join(" \\\n"),
    ].join("\n\n");
  }
  if (request.preset && request.passThreshold !== undefined) {
    return [
      run,
      `# the preset runner takes the threshold directly:`,
      [
        `neurolink evaluate run-pipeline`,
        `  --preset ${request.preset}`,
        `  --query ${sh(request.query || "the question that was asked")}`,
        `  --input ${sh(request.response)}`,
        `  --threshold ${request.passThreshold}`,
        `  --format table`,
      ].join(" \\\n"),
    ].join("\n\n");
  }
  return run;
}
