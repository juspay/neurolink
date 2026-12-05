[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / AgentExecuteRequestSchema

# Variable: AgentExecuteRequestSchema

> `const` **AgentExecuteRequestSchema**: `ZodObject`\<\{ `input`: `ZodUnion`\<readonly \[`ZodString`, `ZodObject`\<\{ `text`: `ZodString`; `images`: `ZodOptional`\<`ZodArray`\<`ZodString`\>\>; `files`: `ZodOptional`\<`ZodArray`\<`ZodString`\>\>; \}, `$strip`\>\]\>; `provider`: `ZodOptional`\<`ZodString`\>; `model`: `ZodOptional`\<`ZodString`\>; `systemPrompt`: `ZodOptional`\<`ZodString`\>; `temperature`: `ZodOptional`\<`ZodNumber`\>; `maxTokens`: `ZodOptional`\<`ZodNumber`\>; `tools`: `ZodOptional`\<`ZodArray`\<`ZodString`\>\>; `stream`: `ZodOptional`\<`ZodBoolean`\>; `sessionId`: `ZodOptional`\<`ZodString`\>; `userId`: `ZodOptional`\<`ZodString`\>; `thinkingConfig`: `ZodOptional`\<`ZodObject`\<\{ `thinkingLevel`: `ZodOptional`\<`ZodEnum`\<\{ `minimal`: `"minimal"`; `low`: `"low"`; `medium`: `"medium"`; `high`: `"high"`; \}\>\>; \}, `$strip`\>\>; `schema`: `ZodOptional`\<`ZodRecord`\<`ZodString`, `ZodUnknown`\>\>; `maxSteps`: `ZodOptional`\<`ZodNumber`\>; `toolChoice`: `ZodOptional`\<`ZodUnion`\<readonly \[`ZodEnum`\<\{ `auto`: `"auto"`; `none`: `"none"`; `required`: `"required"`; \}\>, `ZodObject`\<\{ `type`: `ZodLiteral`\<`"tool"`\>; `toolName`: `ZodString`; \}, `$strip`\>\]\>\>; `fallback`: `ZodOptional`\<`ZodArray`\<`ZodObject`\<\{ `provider`: `ZodString`; `model`: `ZodOptional`\<`ZodString`\>; \}, `$strip`\>\>\>; `timeout`: `ZodOptional`\<`ZodNumber`\>; `skills`: `ZodOptional`\<`ZodObject`\<\{ `preload`: `ZodOptional`\<`ZodArray`\<`ZodString`\>\>; \}, `$strip`\>\>; \}, `$strip`\>

Agent execute request schema
