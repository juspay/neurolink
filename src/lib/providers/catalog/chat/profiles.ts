import type {
  CatalogChatId,
  CatalogChatProfile,
} from "../../../types/index.js";
import { loadCatalogChatProfile } from "../loader.js";
import azure from "./azure.json" with { type: "json" };
import cohere from "./cohere.json" with { type: "json" };
import litellm from "./litellm.json" with { type: "json" };
import llamacpp from "./llamacpp.json" with { type: "json" };
import lmStudio from "./lm-studio.json" with { type: "json" };
import nvidiaNim from "./nvidia-nim.json" with { type: "json" };
import ollama from "./ollama.json" with { type: "json" };
import openai from "./openai.json" with { type: "json" };
import openaiCompatible from "./openai-compatible.json" with { type: "json" };
import openrouter from "./openrouter.json" with { type: "json" };

const profiles = {
  azure,
  cohere,
  litellm,
  llamacpp,
  "lm-studio": lmStudio,
  "nvidia-nim": nvidiaNim,
  ollama,
  openai,
  "openai-compatible": openaiCompatible,
  openrouter,
} satisfies Record<CatalogChatId, unknown>;

// The loader returns deeply frozen data. Only credentials and environment
// resolution need to run for every instance.
const validated = new Map<CatalogChatId, CatalogChatProfile>();

export function getChatProfile(id: CatalogChatId) {
  let profile = validated.get(id);
  if (!profile) {
    profile = loadCatalogChatProfile(profiles[id], `chat/${id}.json`);
    validated.set(id, profile);
  }
  return profile;
}
