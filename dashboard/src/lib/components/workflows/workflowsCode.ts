import type { DashboardWorkflowKindInfo, DashboardWorkflowRunRequest } from "@nl-types";
import { indent, q } from "$lib/utils/code";

/**
 * "Show as code" for a workflow run: the inline `WorkflowConfig` the request compiles to, handed to
 * `neurolink.generate({ workflowConfig })` — the same path the server route takes through
 * `runWorkflow()`. There is no `neurolink workflow` CLI command in the shipped CLI, so no CLI form.
 */

/** The `WorkflowConfig` for a request, as the route builds it. */
export function toWorkflowConfig(
  request: DashboardWorkflowRunRequest,
  info: DashboardWorkflowKindInfo | undefined,
): Record<string, unknown> {
  const sdkType = info?.sdkType ?? "ensemble";
  const models = request.candidates.map((c) => ({
    provider: c.provider,
    model: c.model,
    ...(c.label ? { label: c.label } : {}),
    ...(c.temperature !== undefined ? { temperature: c.temperature } : {}),
    ...(c.weight !== undefined ? { weight: c.weight } : {}),
  }));
  const judges = (request.judges ?? []).map((j) => ({
    provider: j.provider,
    model: j.model,
    criteria: j.criteria ?? ["accuracy", "clarity", "completeness"],
    outputFormat: j.outputFormat ?? (request.kind === "ensemble" ? "best" : "detailed"),
    includeReasoning: true,
    temperature: 0.1,
    ...(j.blindEvaluation ? { blindEvaluation: true } : {}),
    scoreScale: { min: 0, max: 100 },
  }));
  const config: Record<string, unknown> = {
    id: `dashboard-${request.kind}`,
    name: `${info?.name ?? request.kind} (dashboard)`,
    type: sdkType,
    models,
    ...(request.systemPrompt ? { defaultSystemPrompt: request.systemPrompt } : {}),
  };
  if (sdkType === "chain" || sdkType === "adaptive") {
    const names =
      sdkType === "chain"
        ? ["fast-tier", "mid-tier", "premium-tier"]
        : ["standard-tier", "premium-tier", "expert-tier"];
    config.modelGroups = models.map((m, i) => ({
      id: names[i] ?? `tier-${i + 1}`,
      models: [m],
      executionStrategy: "sequential",
      continueOnFailure: true,
      minSuccessful: 1,
    }));
  }
  if (judges.length === 1) config.judge = judges[0];
  if (judges.length > 1) config.judges = judges;
  config.execution = {
    timeout: request.timeout ?? 30000,
    parallelism: Math.max(1, models.length),
    minResponses: request.kind === "fallback" ? 1 : Math.min(2, models.length),
  };
  return config;
}

export function workflowSdkCode(
  request: DashboardWorkflowRunRequest,
  info: DashboardWorkflowKindInfo | undefined,
): string {
  const config = toWorkflowConfig(request, info);
  return [
    `import { NeuroLink } from "@juspay/neurolink";`,
    ``,
    `const neurolink = new NeuroLink();`,
    `const result = await neurolink.generate({`,
    `  input: { text: ${q(request.prompt)} },`,
    `  workflowConfig: ${indent(JSON.stringify(config, null, 2), 2)},`,
    `});`,
    ``,
    `// The chosen answer, then every candidate and the judge's scores`,
    `console.log(result.content, result.provider, result.model);`,
    `console.log(result.workflow?.ensembleResponses, result.workflow?.judgeScores);`,
    `// result.workflow?.metrics: { totalTime, ensembleTime, judgeTime }`,
  ].join("\n");
}
