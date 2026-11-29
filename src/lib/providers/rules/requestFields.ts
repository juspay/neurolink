/**
 * Request-building rules from `src/lib/providers/rules/<id>.json`: the wire
 * names of request parameters (`requestFields`), how a failed tool call is
 * reported (`toolResults`) and fixed conversation texts
 * (`contextTexts`).
 */
import type {
  ProviderContextTexts,
  ProviderRequestFields,
  ProviderToolDeclarationParts,
  ProviderToolResultRules,
  ProviderWireParamValues,
} from "../../types/index.js";
import { getProviderRules } from "./registry.js";

function required<T>(id: string, key: string, value: T | undefined): T {
  if (value === undefined) {
    throw new Error(`Provider rules file "${id}.json" has no ${key}`);
  }
  return value;
}

/** The provider's request field names; throws when its rules file has none. */
export function getRequestFields(id: string): ProviderRequestFields {
  return required(id, "requestFields", getProviderRules(id).requestFields);
}

/**
 * Request parameters under the provider's wire names. Unset values and empty
 * lists are left out, as every request builder did by hand, and so is any
 * parameter the rules file omits while extended thinking is on.
 */
export function toWireParams(
  id: string,
  values: ProviderWireParamValues,
  context: { thinkingOn?: boolean } = {},
): Record<string, unknown> {
  const names = getRequestFields(id);
  const omitted = new Set(
    context.thinkingOn
      ? (getProviderRules(id).requestFieldRules?.omitWhileThinking ?? [])
      : [],
  );
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(values) as Array<
    keyof ProviderWireParamValues
  >) {
    const value = values[key];
    if (value === undefined || value === null || omitted.has(key)) {
      continue;
    }
    if (Array.isArray(value) && value.length === 0) {
      continue;
    }
    const name = names[key];
    if (name === undefined) {
      throw new Error(
        `Provider rules file "${id}.json" has no requestFields.${key}`,
      );
    }
    out[name] = value;
  }
  return out;
}

/**
 * The two output budget field names a provider's wire accepts: the ordinary
 * one and the one some models take in its place.
 */
export function getOutputBudgetFields(id: string): {
  maxTokens: string;
  maxCompletionTokens: string;
} {
  const names = getRequestFields(id);
  return {
    maxTokens: names.maxTokens,
    maxCompletionTokens: required(
      id,
      "requestFields.maxCompletionTokens",
      names.maxCompletionTokens,
    ),
  };
}

/**
 * Moves a request's output budget from the ordinary field to the field some
 * models take in its place. The value moves to the end of the body; a body
 * with no budget comes back without either field.
 */
export function moveToCompletionBudgetField<T extends object>(
  id: string,
  body: T,
): T {
  const { maxTokens, maxCompletionTokens } = getOutputBudgetFields(id);
  const { [maxTokens]: budget, ...rest } = body as Record<string, unknown>;
  return (
    budget === undefined ? rest : { ...rest, [maxCompletionTokens]: budget }
  ) as T;
}

function toolSchemaField(id: string): string {
  return required(
    id,
    "requestFields.toolSchema",
    getRequestFields(id).toolSchema,
  );
}

/**
 * A tool declaration under the provider's wire names: the name, the
 * description when there is one, the schema, then any extra fields.
 */
export function toolDeclaration(
  id: string,
  parts: ProviderToolDeclarationParts,
): Record<string, unknown> {
  return {
    name: parts.name,
    ...(parts.description !== undefined
      ? { description: parts.description }
      : {}),
    [toolSchemaField(id)]: parts.schema,
    ...parts.extra,
  };
}

/** The JSON Schema a tool declaration carries, read by the wire name. */
export function toolSchemaOf(
  id: string,
  declaration: object,
): Record<string, unknown> | undefined {
  const schema = (declaration as Record<string, unknown>)[toolSchemaField(id)];
  return schema !== null && typeof schema === "object"
    ? (schema as Record<string, unknown>)
    : undefined;
}

/** How a failed tool call is reported back to the model. */
export function getToolResultRules(id: string): ProviderToolResultRules {
  return required(id, "toolResults", getProviderRules(id).toolResults);
}

/** Fixed texts inserted into the conversation. */
export function getContextTexts(id: string): ProviderContextTexts {
  return required(id, "contextTexts", getProviderRules(id).contextTexts);
}
