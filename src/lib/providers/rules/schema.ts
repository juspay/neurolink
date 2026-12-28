/**
 * zod validator for provider rules files (`src/lib/providers/rules/*.json`).
 * Mirrors `ProviderRulesFile` in src/lib/types/providerRules.ts with strict
 * objects (an unknown key is an authoring mistake) plus the cross-field
 * checks the plain types cannot express.
 */
import { z } from "zod";
import {
  ambientKeyGuardSchema,
  decideLimitsSchema,
} from "../catalog/schema.js";
import modelFamiliesRules from "./model-families.json" with { type: "json" };

const hookName = z.string().regex(/^[a-z0-9-]+\.[A-Za-z]+$/);
const providerNames = z.array(z.string().min(1)).min(1);
const nativeRouteShape = {
  wire: z.enum(["bedrock-converse", "anthropic-messages", "gemini", "hf-tgi"]),
  generate: z.enum(["json", "stream"]),
  stream: z.enum(["stream", "stream-or-synthetic"]),
  system: z.enum(["system-blocks", "system", "systemInstruction", "inputs"]),
  transportHook: hookName,
  historyHook: hookName,
};

const nativePolicySchema = z
  .strictObject({
    ...nativeRouteShape,
    overrides: z
      .array(
        z.strictObject({
          ...nativeRouteShape,
          family: z
            .string()
            .min(1)
            .refine(
              (name) => Object.hasOwn(modelFamiliesRules.modelFamilies, name),
              "native override must name a known model family",
            ),
        }),
      )
      .min(1)
      .optional(),
  })
  .refine((policy) => {
    const families = policy.overrides?.map((route) => route.family) ?? [];
    return new Set(families).size === families.length;
  }, "native overrides must name distinct model families")
  .refine((policy) => {
    const placement = {
      "bedrock-converse": "system-blocks",
      "anthropic-messages": "system",
      gemini: "systemInstruction",
      "hf-tgi": "inputs",
    };
    return [policy, ...(policy.overrides ?? [])].every(
      (route) =>
        route.system === placement[route.wire] &&
        (route.stream !== "stream-or-synthetic" || route.wire === "hf-tgi"),
    );
  }, "native system placement and stream fallback must match the wire");

const descriptorSchema = z.strictObject({
  name: z.string().min(1),
  aliases: z.array(z.string().min(1)),
  inferenceKinds: z
    .array(z.enum(["generate", "stream", "decide", "transcribe"]))
    .optional(),
  credentialsKey: z.string().min(1),
  envVars: z.strictObject({
    apiKey: z.string().min(1).optional(),
    fallbacks: z.array(z.string().min(1)).optional(),
    baseURL: z.string().min(1).optional(),
    baseURLFallbacks: z.array(z.string().min(1)).optional(),
    model: z.string().min(1).optional(),
    modelFallbacks: z.array(z.string().min(1)).optional(),
    extraRequired: z.array(z.string().min(1)).optional(),
    extraRequiredFallbacks: z
      .array(z.union([z.string().min(1), z.array(z.string().min(1))]))
      .optional(),
    extraRequiredCredentialFields: z
      .record(z.string().min(1), z.string().min(1))
      .optional(),
    optional: z.boolean().optional(),
  }),
  defaultModel: z.string().optional(),
  defaultModelFrom: z.string().min(1).optional(),
  toolSupport: z.enum(["native", "prompt-only", "none", "model-dependent"]),
  wire: z.literal("openai-chat").optional(),
  native: nativePolicySchema.optional(),
  localRuntime: z.boolean(),
  healthCheck: z.enum(["env-only", "models-probe", "live-generate"]),
  defaultHealthSweepPriority: z.number().int().optional(),
  excludeFromHealthSweep: z.literal(true).optional(),
  autoSelectPreference: z.number().int().optional(),
  setupUrl: z.string().url().optional(),
  timeouts: z
    .strictObject({
      generateMs: z.number().int().positive().optional(),
      streamMs: z.number().int().positive().optional(),
      decideMs: z.number().int().positive().optional(),
      decideMsPerKStateTokens: z.number().int().positive().optional(),
    })
    .optional(),
  decisionLimits: decideLimitsSchema.optional(),
  decideOrder: z.number().int().optional(),
  ambientKeyGuard: ambientKeyGuardSchema.optional(),
  autoSelectPriority: z.number().int().optional(),
  apiKeyFormat: z.string().min(1).optional(),
  credentialsResolvedExternally: z.boolean().optional(),
  hooks: z.array(hookName).optional(),
  availabilityProbe: z.literal("service").optional(),
  liveStatusCheck: z.literal(false).optional(),
  notes: z.record(z.string().min(1), z.string().min(1)).optional(),
});

const retryPolicySchema = z.strictObject({
  maxAttempts: z.number().int().positive(),
  baseDelay: z.number().int().nonnegative(),
  maxDelay: z.number().int().positive(),
  multiplier: z.number().positive(),
});

const errorClass = z.enum([
  "authentication",
  "rate-limit",
  "invalid-model",
  "network",
  "provider",
]);

const oneOrMany = <T extends z.ZodTypeAny>(item: T) =>
  z.union([item, z.array(item).min(1)]);

const httpStatus = z.number().int().min(100).max(599);

function compiles(source: string): boolean {
  try {
    new RegExp(source);
    return true;
  } catch {
    return false;
  }
}

const regex = z
  .string()
  .min(1)
  .refine(compiles, "must compile as a regular expression");

const errorRuleSchema = z
  .strictObject({
    status: oneOrMany(httpStatus).optional(),
    statusRange: z.tuple([httpStatus, httpStatus]).optional(),
    messageStatus: oneOrMany(httpStatus).optional(),
    errorName: oneOrMany(z.string().min(1)).optional(),
    errorCode: oneOrMany(z.string().min(1)).optional(),
    bodyErrorType: oneOrMany(z.string().min(1)).optional(),
    always: z.literal(true).optional(),
    pattern: regex.optional(),
    allPatterns: z.array(regex).min(1).optional(),
    notPattern: regex.optional(),
    caseSensitive: z.boolean().optional(),
    searchResponseBody: z.boolean().optional(),
    patternStatuses: z.array(httpStatus).min(1).optional(),
    patternWhenNoStatus: z.boolean().optional(),
    class: errorClass,
    message: z.string().min(1).optional(),
    messageWhen: z
      .array(z.strictObject({ pattern: regex, message: z.string().min(1) }))
      .min(1)
      .optional(),
    messageHook: z.string().min(1).optional(),
  })
  .superRefine((rule, ctx) => {
    const triggers = [
      rule.status,
      rule.statusRange,
      rule.messageStatus,
      rule.errorName,
      rule.errorCode,
      rule.bodyErrorType,
      rule.always,
      rule.pattern,
      rule.allPatterns,
    ].filter((value) => value !== undefined);
    if (triggers.length === 0) {
      ctx.addIssue({ code: "custom", message: "rule has no trigger" });
    }
    if (rule.always && triggers.length > 1) {
      ctx.addIssue({
        code: "custom",
        message: "an `always` rule takes no other trigger",
      });
    }
    if (rule.message === undefined && rule.messageHook === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "rule needs `message` or `messageHook`",
      });
    }
    const hasPattern =
      rule.pattern !== undefined || rule.allPatterns !== undefined;
    for (const key of [
      "notPattern",
      "patternStatuses",
      "patternWhenNoStatus",
      "searchResponseBody",
      "caseSensitive",
    ] as const) {
      if (rule[key] !== undefined && !hasPattern) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `\`${key}\` needs \`pattern\` or \`allPatterns\``,
        });
      }
    }
    if (
      rule.statusRange !== undefined &&
      rule.statusRange[0] > rule.statusRange[1]
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["statusRange"],
        message: "statusRange must be [low, high]",
      });
    }
  });

const errorsSchema = z.strictObject({
  statusFrom: z.enum(["cause-chain", "top-level"]).optional(),
  messageFrom: z.enum(["composed", "top-level"]).optional(),
  timeout: z
    .strictObject({ class: errorClass, message: z.string().min(1) })
    .optional(),
  useDefaults: z.boolean().optional(),
  rules: z.array(errorRuleSchema).min(1),
});

const finishValue = z.string().min(1).nullable();

const finishReasonMapSchema = z
  .strictObject({
    map: z.record(z.string(), finishValue),
    default: finishValue,
    whenAbsent: finishValue.optional(),
    defaultAtToolCap: z.string().min(1).optional(),
    passthroughUnknown: z.boolean().optional(),
    lowercase: z.boolean().optional(),
  })
  .superRefine((table, ctx) => {
    if (table.lowercase) {
      for (const key of Object.keys(table.map)) {
        if (key !== key.toLowerCase()) {
          ctx.addIssue({
            code: "custom",
            path: ["map", key],
            message: "a `lowercase` table can only list lower-case reasons",
          });
        }
      }
    }
  });

const usagePath = z
  .string()
  .regex(
    /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/,
    "must be a dotted field path",
  );

const wireUsageSchema = z.strictObject({
  input: usagePath,
  output: usagePath,
  total: usagePath.optional(),
  cacheRead: usagePath.optional(),
  reasoning: usagePath.optional(),
  reasoningInOutput: z.boolean(),
});

const usageCountDialectSchema = z.strictObject({
  input: z.array(usagePath).min(1),
  output: z.array(usagePath).min(1),
  total: z.array(usagePath).min(1),
  pick: z.enum(["truthy", "defined"]),
});

const usageFieldSchema = z.strictObject({
  paths: z.array(usagePath).min(1),
  positiveOnly: z.boolean().optional(),
});

const usageFieldsSchema = z.strictObject({
  input: usageFieldSchema,
  output: usageFieldSchema,
  total: usageFieldSchema,
  reasoning: usageFieldSchema,
  cacheCreation: usageFieldSchema,
  cacheRead: usageFieldSchema,
  cacheReadIncludedInInput: usageFieldSchema,
});

const usageRebaseSchema = z.strictObject({
  whenAnyPresent: z.array(usagePath).min(1),
  unlessAnyPresent: z.array(usagePath).min(1),
  uncachedInput: usagePath,
  cacheWrite: usagePath,
});

const jsonValue: z.ZodType<unknown> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValue),
    z.record(z.string(), jsonValue),
  ]),
);

const toolChoiceMapSchema = z.strictObject({
  modes: z.strictObject({
    auto: jsonValue.optional(),
    none: jsonValue.optional(),
    required: jsonValue.optional(),
  }),
  acceptStrings: z.boolean(),
  acceptModeObjects: z.boolean(),
  tool: jsonValue,
  toolRequiresName: z.boolean(),
  passthroughStrings: z.boolean().optional(),
  fallback: jsonValue,
});

const charClass = z
  .string()
  .min(1)
  .refine((body) => {
    try {
      new RegExp(`[${body}]`);
      return !body.includes("]");
    } catch {
      return false;
    }
  }, "must be a regex character-class body");

const toolNameRulesSchema = z.strictObject({
  firstChars: charClass,
  allowedChars: charClass,
  maxLength: z.number().int().min(2),
});

const positiveInt = z.number().int().positive();
const budgetRange = z
  .strictObject({ min: z.number().int().nonnegative(), max: positiveInt })
  .refine((range) => range.min <= range.max, "min must not exceed max");

const reasoningSchema = z.strictObject({
  defaultLevel: z.string().min(1),
  defaultBudgetTokens: positiveInt,
  levelFractions: z.record(z.string().min(1), z.number().min(0).max(1)),
  maxBudgetTokens: z.strictObject({
    rules: z.array(z.strictObject({ match: regex, value: positiveInt })),
    default: positiveInt,
  }),
  budgetRanges: z.strictObject({
    rules: z.array(
      z.strictObject({
        match: regex,
        min: z.number().int().nonnegative(),
        max: positiveInt,
      }),
    ),
    fallback: budgetRange,
  }),
  restrictedOutputTokenLimit: positiveInt,
  unrequestedThinkingHeadroomTokens: positiveInt.optional(),
  unrequestedThinkingHeadroomBelowMaxTokens: positiveInt.optional(),
});

/** Alias lists by provider, then by model id. */
const aliasListsSchema = z.record(
  z.string().min(1),
  z.record(z.string().min(1), z.array(z.string().min(1))),
);

export const providerRulesFileSchema = z.strictObject({
  $schema: z.string().optional(),
  id: z
    .string()
    .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/, "id must be kebab-case"),
  errors: errorsSchema.optional(),
  finishReasons: z.record(z.string().min(1), finishReasonMapSchema).optional(),
  usage: wireUsageSchema.optional(),
  usageDialects: z
    .record(z.string().min(1), usageCountDialectSchema)
    .optional(),
  usageFields: usageFieldsSchema.optional(),
  contextWindows: z
    .record(
      z.string().min(1),
      z.record(z.string().min(1), z.number().int().positive()),
    )
    .optional(),
  contextWindowNotes: z
    .record(z.string().min(1), z.record(z.string().min(1), z.string().min(1)))
    .optional(),
  providerAliases: z
    .record(z.string().regex(/^[a-z]+$/), z.string().min(1))
    .optional(),
  outputTokenLimits: z
    .strictObject({
      tables: z.record(
        z.string().regex(/^[A-Z][A-Z_]*$/),
        z
          .record(z.string().min(1), z.number().int().positive())
          .refine((table) => "default" in table, "a table needs a default"),
      ),
      default: z.number().int().positive(),
      providerTables: z.record(z.string().regex(/^[a-z]+$/), z.string().min(1)),
      inferenceProfileTables: z.array(z.string().min(1)).optional(),
    })
    .refine(
      (limits) =>
        [
          ...Object.values(limits.providerTables),
          ...(limits.inferenceProfileTables ?? []),
        ].every((name) => name in limits.tables),
      "every providerTables and inferenceProfileTables entry must name a table",
    )
    .optional(),
  outputTokenLimitNotes: z
    .record(z.string().min(1), z.string().min(1))
    .optional(),
  providerMaxTokens: z
    .strictObject({
      default: positiveInt,
      providers: z.record(
        z.string().min(1),
        z.strictObject({
          default: positiveInt,
          models: z.record(z.string().min(1), positiveInt),
        }),
      ),
    })
    .optional(),
  providerMaxTokenNotes: z
    .record(z.string().min(1), z.string().min(1))
    .optional(),
  modelAliases: aliasListsSchema.optional(),
  manifestAliases: aliasListsSchema.optional(),
  aliasPrecedence: z.record(z.string().min(1), z.string().min(1)).optional(),
  shorthandAliases: z
    .record(z.string().regex(/^[A-Z][A-Z_]*$/), z.string().min(1))
    .optional(),
  extraAliases: z.record(z.string().min(1), z.string().min(1)).optional(),
  modelAliasNotes: z.record(z.string().min(1), z.string().min(1)).optional(),
  descriptors: z
    .array(descriptorSchema)
    .refine(
      (list) =>
        list.every(
          (entry) =>
            (entry.defaultModel === undefined) !==
            (entry.defaultModelFrom === undefined),
        ),
      "each descriptor sets exactly one of defaultModel and defaultModelFrom",
    )
    .refine(
      (list) => list.every((entry) => !entry.wire || !entry.native),
      "a descriptor cannot select both Chat Completions and a native wire",
    )
    .optional(),
  descriptorNotes: z.record(z.string().min(1), z.string().min(1)).optional(),
  modelEnvGroups: z
    .array(
      z.strictObject({
        match: z.array(z.string().regex(/^[a-z0-9-]+$/)).min(1),
        label: z.string().min(1),
        vars: z.array(z.string().regex(/^[A-Z][A-Z0-9_]*$/)).min(1),
      }),
    )
    .min(1)
    .optional(),
  traitLists: z
    .strictObject({
      costEfficient: z.array(z.string().min(1)).optional(),
      openWeights: z.array(z.string().min(1)).optional(),
      noTextOutput: z.array(z.string().min(1)).optional(),
      geminiSchemaExclusion: providerNames.optional(),
      geminiSchemaUnlessClaude: providerNames.optional(),
      nativeMessagesSchemaExclusion: providerNames.optional(),
      healthKeyBypass: providerNames.optional(),
      canonicalLimitLookup: providerNames.optional(),
      stripAnthropicPricingPrefix: providerNames.optional(),
      geminiPricingFallback: providerNames.optional(),
      openaiImageDataUri: providerNames.optional(),
      googleImageBase64: providerNames.optional(),
      anthropicImageBase64: providerNames.optional(),
      vertexImageBase64: providerNames.optional(),
      familyImageLimits: providerNames.optional(),
      proxyVisionBypass: providerNames.optional(),
      handVisionModels: providerNames.optional(),
      conversePdf: providerNames.optional(),
      studioVideo: providerNames.optional(),
      vertexVideo: providerNames.optional(),
      defaultVeoModel: providerNames.optional(),
      perplexityAttribution: providerNames.optional(),
      trustedRouterAttribution: providerNames.optional(),
      proxyMessages: providerNames.optional(),
      nativeResponseSchema: providerNames.optional(),
      noToolHistory: providerNames.optional(),
      replaysThoughtSignature: providerNames.optional(),
      proxyVertex: providerNames.optional(),
      proxyCodex: providerNames.optional(),
      proxyOmitThinking: providerNames.optional(),
      proxyGeminiThinkingOnly: providerNames.optional(),
      proxyDropOpenLargeImages: providerNames.optional(),
      handSetup: providerNames.optional(),
      setupHandlers: providerNames.optional(),
      configHandlers: providerNames.optional(),
      setupAnthropicHint: providerNames.optional(),
      setupHuggingFaceHint: providerNames.optional(),
      subscriptionLogin: providerNames.optional(),
      anthropicLogin: providerNames.optional(),
      grokMessages: providerNames.optional(),
      grokVertex: providerNames.optional(),
      grokOpenAI: providerNames.optional(),
    })
    .optional(),
  retryPolicies: z
    .strictObject({
      tables: z.record(z.string().regex(/^[A-Z][A-Z_]*$/), retryPolicySchema),
      default: retryPolicySchema,
      providerTables: z.record(z.string().regex(/^[a-z]+$/), z.string()),
    })
    .refine(
      (policies) =>
        Object.values(policies.providerTables).every(
          (name) => name in policies.tables,
        ),
      "every providerTables entry must name a table",
    )
    .optional(),
  retryPolicyNotes: z.record(z.string().min(1), z.string().min(1)).optional(),
  credentialChecks: z
    .record(
      z.string().min(1),
      z.enum([
        "aws",
        "vertex",
        "openai",
        "anthropic",
        "azure",
        "google-ai",
        "huggingface",
        "mistral",
        "none",
      ]),
    )
    .optional(),
  modelTokenLimits: z
    .record(
      z.string().min(1),
      z.strictObject({
        input: z.number().int().positive(),
        output: z.number().int().positive(),
      }),
    )
    .optional(),
  usageRebase: usageRebaseSchema.optional(),
  toolChoices: z.record(z.string().min(1), toolChoiceMapSchema).optional(),
  toolNames: toolNameRulesSchema.optional(),
  modelFamilies: z.record(z.string().min(1), z.array(regex).min(1)).optional(),
  caseSensitiveFamilies: z.array(z.string().min(1)).optional(),
  modelFamilyNotes: z.record(z.string().min(1), z.string().min(1)).optional(),
  imageLimits: z
    .record(
      z.string().min(1),
      z.union([
        z.number().int().positive(),
        z.record(z.string().min(1), z.number().int().positive()),
      ]),
    )
    .optional(),
  imageLimitDefault: z.number().int().positive().optional(),
  imageLimitNotes: z.record(z.string().min(1), z.string().min(1)).optional(),
  proxyProviders: z.array(z.string().min(1)).optional(),
  visionModels: z
    .record(z.string().min(1), z.array(z.string().min(1)))
    .optional(),
  visionModelNotes: z
    .record(z.string().min(1), z.record(z.string().min(1), z.string().min(1)))
    .optional(),
  visionFamilies: z.record(z.string().min(1), z.string().min(1)).optional(),
  modelFamilyLabels: z
    .strictObject({
      rules: z.array(
        z.strictObject({ match: regex, label: z.string().min(1) }),
      ),
      default: z.string().min(1),
    })
    .optional(),
  modelLists: z
    .record(z.string().min(1), z.array(z.string().min(1)).min(1))
    .optional(),
  modelListNotes: z.record(z.string().min(1), z.string().min(1)).optional(),
  outputTokenCeilings: z
    .strictObject({
      rules: z.array(z.strictObject({ match: regex, value: positiveInt })),
      default: positiveInt,
    })
    .optional(),
  outputTokenCeilingNotes: z
    .record(z.string().min(1), z.string().min(1))
    .optional(),
  reasoning: reasoningSchema.optional(),
  reasoningNotes: z.record(z.string().min(1), z.string().min(1)).optional(),
  apiKeyFormats: z.record(z.string().min(1), regex).optional(),
  apiKeyLengths: z
    .record(z.string().min(1), z.number().int().positive())
    .optional(),
  oauthTokenFormats: z.record(z.string().min(1), regex).optional(),
  credentialFormatNotes: z
    .record(z.string().min(1), z.string().min(1))
    .optional(),
  thinkingLimits: z
    .strictObject({
      minBudgetTokens: positiveInt,
      answerReserveTokens: positiveInt,
    })
    .optional(),
  thinkingLimitNotes: z.record(z.string().min(1), z.string().min(1)).optional(),
  defaultModel: z.string().min(1).optional(),
  defaultModelNote: z.string().min(1).optional(),
  registryDefaultModel: z.string().min(1).optional(),
  registryDefaultModelNote: z.string().min(1).optional(),
  factoryDefaultModel: z.string().min(1).optional(),
  factoryDefaultModelNote: z.string().min(1).optional(),
  fallbackModel: z.string().min(1).optional(),
  fallbackModelNote: z.string().min(1).optional(),
  familyDefaultModels: z
    .record(z.string().min(1), z.string().min(1))
    .optional(),
  familyDefaultModelNotes: z
    .record(z.string().min(1), z.string().min(1))
    .optional(),
  errorSignals: z.record(z.string().min(1), z.array(regex).min(1)).optional(),
  errorSignalNotes: z.record(z.string().min(1), z.string().min(1)).optional(),
  requestDefaults: z
    .strictObject({
      temperature: z.number().min(0).max(2).optional(),
      topP: z.number().min(0).max(1).optional(),
      systemPrompt: z.string().min(1).optional(),
      largeOutputThresholdTokens: positiveInt.optional(),
      largeOutputTimeoutFloorMs: positiveInt.optional(),
      clientTimeoutMs: positiveInt.optional(),
      finalizationMinTokens: positiveInt.optional(),
      finalizationHeadroomTokens: positiveInt.optional(),
    })
    .optional(),
  requestDefaultNotes: z
    .record(z.string().min(1), z.string().min(1))
    .optional(),
  requestFields: z
    .strictObject({
      maxTokens: z.string().min(1),
      temperature: z.string().min(1),
      topP: z.string().min(1),
      stopSequences: z.string().min(1),
      presencePenalty: z.string().min(1).optional(),
      frequencyPenalty: z.string().min(1).optional(),
      seed: z.string().min(1).optional(),
      maxCompletionTokens: z.string().min(1).optional(),
      reasoningEffort: z.string().min(1).optional(),
      toolSchema: z.string().min(1).optional(),
    })
    .optional(),
  requestFieldRules: z
    .strictObject({
      omitWhileThinking: z
        .array(
          z.enum([
            "maxTokens",
            "temperature",
            "topP",
            "presencePenalty",
            "frequencyPenalty",
            "seed",
            "stopSequences",
          ]),
        )
        .optional(),
    })
    .optional(),
  requestFieldNotes: z.record(z.string().min(1), z.string().min(1)).optional(),
  toolResults: z
    .strictObject({
      errorTemplate: z.string().includes("{error}"),
      errorFlag: z.string().min(1),
    })
    .optional(),
  contextTexts: z.strictObject({ elisionNote: z.string().min(1) }).optional(),
  finalResultTool: z
    .strictObject({
      name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]*$/),
      description: z.string().min(1),
      instructions: z.strictObject({
        mustCall: z.string().includes("{tool}"),
        callWhenReady: z.string().includes("{tool}"),
        noLongerAvailable: z.string().includes("{tool}"),
      }),
    })
    .optional(),
  finalResultToolNotes: z
    .record(z.string().min(1), z.string().min(1))
    .optional(),
  topicNotes: z.record(z.string().min(1), z.string().min(1)).optional(),
  transport: z
    .record(
      z.string().min(1),
      z.strictObject({
        defaultBaseURL: z.string().url().optional(),
        auth: z
          .strictObject({
            scheme: z.enum(["bearer", "header"]),
            header: z.string().min(1).optional(),
            clear: z.array(z.string().min(1)).min(1).optional(),
          })
          .refine((auth) => auth.scheme !== "header" || !!auth.header, {
            message: "a header auth scheme names its header",
          })
          .optional(),
      }),
    )
    .optional(),
  vertexHosts: z
    .strictObject({
      global: z.string().url(),
      regional: z.string().includes("{location}"),
    })
    .optional(),
  healthCheckModels: z
    .record(z.string().min(1), z.array(z.string().min(1)).min(1))
    .optional(),
  healthCheckModelEnv: z
    .record(z.string().min(1), z.string().min(1))
    .optional(),
  cacheDurationsMs: z
    .record(z.string().min(1), z.number().int().positive())
    .optional(),
  anthropicCacheBreakpoints: z
    .strictObject({ max: z.number().int().positive() })
    .optional(),
  toolSupportFallback: z
    .record(z.string().min(1), z.array(z.string().min(1)).min(1))
    .optional(),
  vertexLocation: z
    .strictObject({
      globalEnv: z.string().min(1),
      imageEnv: z.string().min(1),
      global: z.string().min(1),
    })
    .optional(),
  vertexMaxTokensIssues: z.array(z.string().min(1)).min(1).optional(),
  imageModels: z
    .record(
      z.string().min(1),
      z.array(
        z.strictObject({
          match: regex,
          maxN: z.number().int().positive(),
          sizes: z.record(z.string().min(1), z.string().min(1)).optional(),
        }),
      ),
    )
    .optional(),
  imageModelDefaults: z
    .record(
      z.string().min(1),
      z.strictObject({
        maxN: z.number().int().positive(),
        size: z.string().min(1),
      }),
    )
    .optional(),
  imagePaths: z
    .record(
      z.string().min(1),
      z.array(z.strictObject({ match: regex, path: z.string().min(1) })),
    )
    .optional(),
  embeddingKinds: z
    .record(
      z.string().min(1),
      z.strictObject({
        novaMultimodal: z.strictObject({
          allOf: z.array(z.string().min(1)).min(1),
        }),
        multimodal: z.strictObject({
          anyOf: z.array(z.string().min(1)).min(1),
          exact: z.array(z.string().min(1)),
        }),
      }),
    )
    .optional(),
  modelProviderGuess: z
    .record(z.string().min(1), z.array(regex).min(1))
    .optional(),
  contextOverflowPatterns: z
    .array(
      z.strictObject({
        provider: z.string().min(1),
        patterns: z.array(regex).min(1),
      }),
    )
    .optional(),
  contextOverflowRefit: z
    .strictObject({ marginTokens: z.number().int().nonnegative() })
    .optional(),
  recover: z
    .record(
      z.string().min(1),
      z.array(
        z.strictObject({
          onSignals: z.array(z.string().min(1)).min(1),
          action: z.enum(["schemaInSystemPrompt", "schemalessJson"]),
        }),
      ),
    )
    .optional(),
  fieldRejection: z
    .record(
      z.string().min(1),
      z.strictObject({
        fields: z.array(z.string().min(1)).min(1),
        keywords: z.array(z.string().min(1)).min(1),
        windowChars: z.number().int().positive(),
      }),
    )
    .optional(),
  bedrockInferenceProfiles: z
    .strictObject({
      geo: z.array(z.strictObject({ match: regex, prefix: z.string().min(1) })),
      fallback: z.string().min(1),
    })
    .optional(),
});
