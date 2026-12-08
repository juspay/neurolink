import type { DashboardDecideQuestion, DashboardDecideRequest } from "@nl-types";
import { indent, q, sh } from "$lib/utils/code";

/**
 * "Show as code" for a decision: the SDK call and the CLI command that make the same request. The
 * dashboard's flat question shape is shown in the SDK's own vocabulary (`instructions`, `criteria`,
 * `dtype`), which is what the server route sends — nothing is invented.
 */

/** The SDK's `DecisionQuestion` for a dashboard question. */
export function toSdkQuestion(question: DashboardDecideQuestion): Record<string, unknown> {
  switch (question.type) {
    case "boolean":
      return { type: "boolean", instructions: question.question };
    case "choice":
      return {
        type: "choice",
        instructions: question.question,
        criteria: Object.fromEntries(question.options.map((o) => [o, null])),
        ...(question.unknown ? { unknown: true } : {}),
      };
    case "score":
      return { type: "score", instructions: question.question, criteria: question.levels };
    case "value":
      return {
        type: "value",
        instructions: question.question,
        ...(question.valueType ? { dtype: question.valueType } : {}),
      };
  }
}

function sdkQuestions(questions: Record<string, DashboardDecideQuestion>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(questions).map(([k, v]) => [k, toSdkQuestion(v)]));
}

/** Indent every line but the first, so an object literal sits inside another. */
export function decideSdkCode(request: DashboardDecideRequest): string {
  const fields = [
    `  state: ${indent(JSON.stringify(request.state, null, 2), 2)}`,
    `  questions: ${indent(JSON.stringify(sdkQuestions(request.questions), null, 2), 2)}`,
  ];
  if (request.provider) fields.push(`  provider: ${q(request.provider)}`);
  if (request.model) fields.push(`  model: ${q(request.model)}`);
  return [
    `import { NeuroLink } from "@juspay/neurolink";`,
    ``,
    `const neurolink = new NeuroLink();`,
    `const result = await neurolink.decide({`,
    `${fields.join(",\n")},`,
    `});`,
    ``,
    `// One calibrated answer per question id: { type, probability | choice | score | value, … }`,
    `console.log(result.answers, result.model, result.latencyMs);`,
  ].join("\n");
}

export function decideCliCode(request: DashboardDecideRequest): string {
  const state = typeof request.state === "string" ? request.state : JSON.stringify(request.state);
  const lines = [`neurolink decide ${sh(state)}`];
  if (request.provider) lines.push(`  --provider ${request.provider}`);
  if (request.model) lines.push(`  --model ${request.model}`);
  lines.push(`  --questions ${sh(JSON.stringify(sdkQuestions(request.questions)))}`);
  return lines.join(" \\\n");
}
