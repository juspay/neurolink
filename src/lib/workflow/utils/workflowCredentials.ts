/**
 * workflow/utils/workflowCredentials.ts
 *
 * Credential scope for workflow stages. Ensemble models, judges and the
 * conditioner each build their own provider, so each must be handed the
 * caller's credentials rather than fall back to the host environment.
 *
 * A stage takes `credentials` (and `strictCredentials`) as options, enters
 * the credential policy scope with them, and its provider-creation site reads
 * them back with `workflowCredentials()` to pass to the factory explicitly.
 * When a stage is given none, the ambient scope (the `generate()` /
 * `stream()` call the workflow runs under) applies unchanged.
 */

import type {
  CredentialPolicy,
  NeurolinkCredentials,
} from "../../types/index.js";
import {
  getCredentialPolicy,
  runWithCredentialPolicy,
  scopedCredentials,
} from "../../utils/credentialPolicy.js";

/**
 * The policy a workflow stage runs under, or undefined when the options add
 * nothing to the ambient scope. `strictCredentials` can only tighten: a stage
 * inside a strict call stays strict whatever it is passed.
 */
export function resolveWorkflowCredentialPolicy(options: {
  credentials?: NeurolinkCredentials;
  strictCredentials?: boolean;
}): CredentialPolicy | undefined {
  if (
    options.credentials === undefined &&
    options.strictCredentials === undefined
  ) {
    return undefined;
  }
  const ambient = getCredentialPolicy();
  return {
    strict: ambient?.strict === true || options.strictCredentials === true,
    credentials: options.credentials ?? ambient?.credentials,
  };
}

/** Run a workflow stage under the credentials it was given. */
export function withWorkflowCredentials<T>(
  options: { credentials?: NeurolinkCredentials; strictCredentials?: boolean },
  fn: () => T,
): T {
  const policy = resolveWorkflowCredentialPolicy(options);
  return policy ? runWithCredentialPolicy(policy, fn) : fn();
}

/** The credentials a workflow stage passes to the provider factory. */
export function workflowCredentials(): NeurolinkCredentials | undefined {
  return scopedCredentials();
}

/**
 * Drive an async generator with every step inside `policy`. A generator body
 * runs in the async context of whoever calls `next()`, so a stream handed to
 * a later consumer would otherwise leave the scope its call was made in.
 */
export async function* inCredentialPolicy<T>(
  inner: AsyncGenerator<T, void, undefined>,
  policy: CredentialPolicy,
): AsyncGenerator<T, void, undefined> {
  try {
    while (true) {
      const step = await runWithCredentialPolicy(policy, () => inner.next());
      if (step.done) {
        return;
      }
      yield step.value;
    }
  } finally {
    await runWithCredentialPolicy(policy, () => inner.return(undefined));
  }
}
