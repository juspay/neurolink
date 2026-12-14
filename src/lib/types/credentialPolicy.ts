/**
 * Credential policy: where a NeuroLink call may take provider credentials from.
 *
 * The policy travels in an async scope (see `utils/credentialPolicy.ts`), so
 * every layer under a public entry point — provider construction, media
 * handlers, internal helper instances — reads the same answer without the
 * flag being threaded through each signature.
 */

import type { NeurolinkCredentials } from "./providers.js";

/** The credential policy in force for the current call. */
export type CredentialPolicy = {
  /**
   * When true, provider keys, secrets, tokens and credential-bearing base
   * URLs come only from `credentials`; the process environment and
   * `~/.neurolink/*` credential files are never consulted.
   */
  strict: boolean;
  /** The caller's resolved credentials (per-call merged over instance). */
  credentials?: NeurolinkCredentials;
};

/**
 * The slice of a provider descriptor that the strict-mode gate reads. Kept
 * structural so media and STT descriptors can be checked with the same code.
 */
export type CredentialRequirementSource = {
  name: string;
  credentialsKey?: string;
  localRuntime?: boolean;
  envVars?: {
    apiKey?: string;
    baseURL?: string;
    extraRequired?: readonly string[];
    extraRequiredCredentialFields?: Readonly<Record<string, string>>;
    optional?: boolean;
  };
};
