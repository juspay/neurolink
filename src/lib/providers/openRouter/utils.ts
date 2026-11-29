import { getProviderModel } from "../../utils/providerConfig.js";
import { getDefaultModel } from "../rules/fallbackModel.js";

/** OPENROUTER_MODEL, else the defaultModel in rules/openrouter.json. */
export const getDefaultOpenRouterModel = (): string => {
  return getProviderModel("OPENROUTER_MODEL", getDefaultModel("openrouter"));
};
