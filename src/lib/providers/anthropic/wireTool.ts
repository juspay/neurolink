import type Anthropic from "@anthropic-ai/sdk";
import { toolSchemaOf } from "../rules/requestFields.js";

function isAnthropicTool(
  declaration: Record<string, unknown>,
): declaration is Record<string, unknown> & Anthropic.Messages.Tool {
  return (
    typeof declaration.name === "string" &&
    toolSchemaOf("anthropic", declaration) !== undefined
  );
}

/**
 * A tool declaration from `toolDeclaration("anthropic", …)` as the SDK's
 * tool type, checked: it must carry a name and a schema object.
 */
export function asAnthropicTool(
  declaration: Record<string, unknown>,
): Anthropic.Messages.Tool {
  if (!isAnthropicTool(declaration)) {
    throw new Error("Anthropic tool declaration has no name or no schema");
  }
  return declaration;
}
