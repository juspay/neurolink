/**
 * Credential policy scope.
 *
 * A NeuroLink instance built with `strictCredentials: true` must never take a
 * provider key from the host: not from `process.env`, not from a
 * `~/.neurolink/*` credential file. The flag is held in an
 * `AsyncLocalStorage` scope entered at every public entry point, so the
 * layers underneath (provider constructors, media handlers, internal helper
 * instances) all read one answer.
 *
 * Use `credentialEnv(name)` wherever a key, secret, token or a base URL that
 * decides where a key is sent would otherwise be read from `process.env`.
 * Plain settings (model names, regions, timeouts, feature flags) keep reading
 * `process.env` directly.
 *
 * `AsyncLocalStorage` context is not carried into an async generator body that
 * a later consumer resumes, so anything handed back for lazy consumption is
 * bound with `bindAsyncIterableToCredentialPolicy` /
 * `bindProviderToCredentialPolicy` before it leaves the scope.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type {
  CredentialPolicy,
  CredentialRequirementSource,
  NeurolinkCredentials,
} from "../types/index.js";
import { ErrorCategory, ErrorSeverity } from "../constants/enums.js";
import { ERROR_CODES, ErrorFactory, NeuroLinkError } from "./errorHandling.js";

const policyStorage = new AsyncLocalStorage<CredentialPolicy>();

/**
 * Whether this runtime keeps a store across `run()`. The browser build's
 * AsyncLocalStorage is a stub that keeps nothing, so no credential scope can
 * be entered there: a caller that re-enters "until it owns the scope" would
 * never get there.
 */
const scopesSupported: boolean = policyStorage.run(
  { strict: false },
  () => policyStorage.getStore() !== undefined,
);

/** False where credential scopes cannot be kept (the browser build). */
export function credentialScopesSupported(): boolean {
  return scopesSupported;
}

/**
 * Run `fn` with `policy` in force for everything it starts.
 *
 * A `NeuroLink` built with `strictCredentials` enters its own policy at every
 * public method, so a host needs this only for code that has no instance:
 * `AIProviderFactory.createProvider(...)`, `ProviderFactory`, the static
 * media processors or `ProviderHealthChecker` called directly. Outside any
 * policy those read the host's environment, as they always have; wrapped in
 * `runWithCredentialPolicy({ strict: true, credentials }, () => ...)` they
 * take credentials only from `credentials`. A provider built inside the
 * scope stays bound to it, so its later `generate()` / `stream()` calls are
 * strict as well.
 */
export function runWithCredentialPolicy<T>(
  policy: CredentialPolicy,
  fn: () => T,
): T {
  return policyStorage.run(policy, fn);
}

/** The policy in force, or undefined outside any NeuroLink call. */
export function getCredentialPolicy(): CredentialPolicy | undefined {
  return policyStorage.getStore();
}

/** True inside a call made by a `strictCredentials` instance. */
export function isStrictCredentials(): boolean {
  return policyStorage.getStore()?.strict === true;
}

/** The caller's resolved credentials for the call in progress, if any. */
export function scopedCredentials(): NeurolinkCredentials | undefined {
  return policyStorage.getStore()?.credentials;
}

/**
 * Read a credential-bearing environment variable. Returns undefined in a
 * strict scope, whatever the host has set.
 */
export function credentialEnv(name: string): string | undefined {
  if (isStrictCredentials()) {
    return undefined;
  }
  return process.env[name];
}

/**
 * The environment as a credential source: `process.env`, or an empty map in a
 * strict scope. For helpers that take an env map instead of a name.
 */
export function credentialEnvSource(): NodeJS.ProcessEnv {
  return isStrictCredentials() ? {} : process.env;
}

/** The error for a credential that strict mode requires and did not get. */
export function missingCredentialError(
  provider: string,
  field: string,
): NeuroLinkError {
  return ErrorFactory.missingCredential(provider, field);
}

/**
 * The error for a call that names its own base URL without its own key. In
 * any mode the host's key must never be sent to an address the caller chose.
 * Carries the missing-credential code, so `isMissingCredentialError` holds.
 */
export function keyRequiredWithBaseURLError(
  provider: string,
  field: string,
): NeuroLinkError {
  return new NeuroLinkError({
    code: ERROR_CODES.MISSING_CREDENTIAL,
    message:
      `Provider "${provider}" was given a baseURL without ${field}. A call ` +
      `that sends its own base URL must send its own key too, so the ` +
      `host's key is never sent to an address the caller chose.`,
    category: ErrorCategory.CONFIGURATION,
    severity: ErrorSeverity.HIGH,
    retriable: false,
    context: { provider, field },
  });
}

/** Whether `error`, or anything on its cause chain, is that error. */
export function isMissingCredentialError(error: unknown): boolean {
  try {
    let current: unknown = error;
    for (let depth = 0; depth < 10 && current; depth += 1) {
      if (
        typeof current === "object" &&
        (current as { code?: unknown }).code === ERROR_CODES.MISSING_CREDENTIAL
      ) {
        return true;
      }
      current = (current as { cause?: unknown }).cause;
    }
  } catch {
    // A value whose property reads throw is not this error.
  }
  return false;
}

/** Find the missing-credential error on a cause chain, to rethrow it as is. */
export function findMissingCredentialError(
  error: unknown,
): NeuroLinkError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 10 && current; depth += 1) {
    if (
      current instanceof NeuroLinkError &&
      current.code === ERROR_CODES.MISSING_CREDENTIAL
    ) {
      return current;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

const isSet = (value: unknown): boolean =>
  typeof value === "string" ? value.trim() !== "" : value !== undefined;

/**
 * In a strict scope, throw unless `value` was supplied. `field` is the
 * caller-facing path (`credentials.openai.apiKey`).
 */
export function requireStrictCredential(
  provider: string,
  field: string,
  value: unknown,
): void {
  if (isStrictCredentials() && !isSet(value)) {
    throw missingCredentialError(provider, field);
  }
}

/**
 * Field sets that satisfy strict mode for providers whose credentials are not
 * a single `apiKey`. Any one inner list being fully present is enough.
 */
const STRICT_FIELD_ALTERNATIVES: Readonly<
  Record<string, readonly (readonly string[])[]>
> = {
  anthropic: [["apiKey"], ["oauthToken"]],
  vertex: [
    ["apiKey"],
    ["serviceAccountKey"],
    ["clientEmail", "privateKey", "projectId"],
  ],
  bedrock: [["accessKeyId", "secretAccessKey"]],
  sagemaker: [["accessKeyId", "secretAccessKey"]],
  azure: [
    ["apiKey", "endpoint"],
    ["apiKey", "resourceName"],
  ],
  typesafe: [["apiKey"], ["gatewayApiKey"]],
  openaiCompatible: [["apiKey", "baseURL"]],
  replicate: [["apiToken"], ["apiKey"]],
};

function requiredFieldAlternatives(
  source: CredentialRequirementSource,
  credentialsKey: string,
): readonly (readonly string[])[] {
  const special = STRICT_FIELD_ALTERNATIVES[credentialsKey];
  if (special) {
    return special;
  }
  const envVars = source.envVars;
  if (source.localRuntime || envVars?.optional || !envVars?.apiKey) {
    // A local runtime or a keyless gateway: the base URL is what decides
    // whose service the call reaches, so it is the thing that must be given.
    return [["baseURL"]];
  }
  const fields = ["apiKey"];
  for (const name of envVars.extraRequired ?? []) {
    const field =
      envVars.extraRequiredCredentialFields?.[name] ??
      (name === envVars.baseURL ? "baseURL" : undefined);
    if (field && !fields.includes(field)) {
      fields.push(field);
    }
  }
  return [fields];
}

/** Slice fields that name where a request goes. */
const DESTINATION_FIELDS = ["baseURL", "baseUrl", "endpoint", "resourceName"];

/**
 * The credential field a call's slice lacks when it names its own
 * destination (`baseURL`, `endpoint`, `resourceName`) without the key that
 * provider needs; undefined when the slice is fine. A local runtime or a
 * keyless gateway needs only its URL, so it is always fine.
 */
export function callerDestinationMissingKey(
  source: CredentialRequirementSource,
  slice: Record<string, unknown> | undefined,
): string | undefined {
  if (!slice || !DESTINATION_FIELDS.some((field) => isSet(slice[field]))) {
    return undefined;
  }
  const credentialsKey = source.credentialsKey ?? source.name;
  const alternatives = requiredFieldAlternatives(source, credentialsKey).map(
    (fields) => fields.filter((field) => !DESTINATION_FIELDS.includes(field)),
  );
  if (
    alternatives.some(
      (fields) =>
        fields.length === 0 || fields.every((field) => isSet(slice[field])),
    )
  ) {
    return undefined;
  }
  const first = alternatives[0] ?? ["apiKey"];
  return `credentials.${credentialsKey}.${first.find((field) => !isSet(slice[field])) ?? first[0]}`;
}

/**
 * Resolved credential slices whose destination came from a call that did not
 * bring the key for it, with the field it lacked. Merged over an instance's
 * slice (or left to the environment) such a slice would send someone else's
 * key to an address the caller chose, so a provider is never built from one.
 */
const callerDestinationWithoutKey = new WeakMap<object, string>();

/** Record that `slice` names a call's destination without the call's key. */
export function markCallerDestinationWithoutKey(
  slice: object,
  missingField: string,
): void {
  callerDestinationWithoutKey.set(slice, missingField);
}

/**
 * Throw, before a provider is built from `slice`, when the slice names a
 * destination its caller chose without the key for it (see
 * {@link markCallerDestinationWithoutKey}). Checked where a provider is
 * built, so a slice that is never used to build one (a decision provider
 * with its own guards, say) is not refused here.
 */
export function assertCallerKeyGoesWithDestination(
  providerName: string,
  slice: object | undefined,
): void {
  const missing = slice ? callerDestinationWithoutKey.get(slice) : undefined;
  if (missing !== undefined) {
    throw keyRequiredWithBaseURLError(providerName, missing);
  }
}

/**
 * The strict-mode gate for one provider: in a strict scope, throw the
 * missing-credential error unless the caller supplied that provider's slice
 * with the fields it needs. A no-op outside a strict scope.
 */
export function assertStrictProviderCredentials(
  source: CredentialRequirementSource,
  slice: Record<string, unknown> | undefined,
): void {
  if (!isStrictCredentials()) {
    return;
  }
  const credentialsKey = source.credentialsKey ?? source.name;
  const alternatives = requiredFieldAlternatives(source, credentialsKey);
  const satisfied = alternatives.some((fields) =>
    fields.every((field) => isSet(slice?.[field])),
  );
  if (satisfied) {
    return;
  }
  const first = alternatives[0] ?? ["apiKey"];
  const missing = first.find((field) => !isSet(slice?.[field])) ?? first[0];
  throw missingCredentialError(
    source.name,
    `credentials.${credentialsKey}.${missing}`,
  );
}

/**
 * Whether the caller supplied a usable slice for this provider. Auto-selection
 * uses this in strict mode in place of probing the environment.
 */
export function hasSuppliedCredentials(
  source: CredentialRequirementSource,
  credentials: NeurolinkCredentials | undefined,
): boolean {
  const credentialsKey = source.credentialsKey ?? source.name;
  const slice = (
    credentials as Record<string, Record<string, unknown> | undefined>
  )?.[credentialsKey];
  if (!slice) {
    return false;
  }
  return requiredFieldAlternatives(source, credentialsKey).some((fields) =>
    fields.every((field) => isSet(slice[field])),
  );
}

/** Bind a callback to the policy in force now, for later or detached runs. */
export function bindCredentialPolicy<A extends unknown[], R>(
  fn: (...args: A) => R,
): (...args: A) => R {
  const policy = policyStorage.getStore();
  if (!policy) {
    return fn;
  }
  return (...args: A) => policyStorage.run(policy, () => fn(...args));
}

/**
 * Bind an async iterable to a policy, so each step of its (lazily resumed)
 * body runs in the scope the call was made in, not the consumer's.
 */
export function bindAsyncIterableToCredentialPolicy<T>(
  source: AsyncIterable<T>,
  policy: CredentialPolicy | undefined = policyStorage.getStore(),
): AsyncIterable<T> {
  if (!policy) {
    return source;
  }
  return {
    [Symbol.asyncIterator](): AsyncIterator<T> {
      const iterator = policyStorage.run(policy, () =>
        source[Symbol.asyncIterator](),
      );
      const bound: AsyncIterator<T> = {
        next: (...args) =>
          policyStorage.run(policy, () => iterator.next(...args)),
      };
      if (iterator.return) {
        bound.return = (value) =>
          policyStorage.run(policy, () =>
            (iterator.return as NonNullable<typeof iterator.return>)(value),
          );
      }
      if (iterator.throw) {
        bound.throw = (error) =>
          policyStorage.run(policy, () =>
            (iterator.throw as NonNullable<typeof iterator.throw>)(error),
          );
      }
      return bound;
    },
  };
}

/**
 * Bind an async generator to a policy and return the same generator: its
 * `next`, `return` and `throw` (and so `for await`, manual iteration and
 * `Symbol.asyncDispose`) each run in the scope the call was made in, while
 * the caller still gets a generator, with every property it carried (such
 * as a cancel hook).
 */
export function bindAsyncGeneratorToCredentialPolicy<T, R, N>(
  source: AsyncGenerator<T, R, N>,
  policy: CredentialPolicy | undefined = policyStorage.getStore(),
): AsyncGenerator<T, R, N> {
  if (!policy) {
    return source;
  }
  const next = source.next.bind(source);
  const finish = source.return.bind(source);
  const raise = source.throw.bind(source);
  source.next = (...args) => policyStorage.run(policy, () => next(...args));
  source.return = (value) => policyStorage.run(policy, () => finish(value));
  source.throw = (error) => policyStorage.run(policy, () => raise(error));
  return source;
}

const PROVIDER_ENTRY_METHODS = [
  "generate",
  "gen",
  "stream",
  "embed",
  "embedMany",
] as const;

/**
 * Make a provider built in a strict scope stay strict: its entry methods
 * re-enter the policy, and a stream it returns is bound to it. A provider
 * that is cached, or called from a background loop outside the original
 * call, therefore cannot fall back to the host's environment.
 */
export function bindProviderToCredentialPolicy<T extends object>(
  provider: T,
  policy: CredentialPolicy | undefined = policyStorage.getStore(),
): T {
  if (!policy?.strict) {
    return provider;
  }
  const target = provider as Record<string, unknown>;
  for (const method of PROVIDER_ENTRY_METHODS) {
    const original = target[method];
    if (typeof original !== "function") {
      continue;
    }
    target[method] = (...args: unknown[]) => {
      const result = policyStorage.run(policy, () =>
        (original as (...a: unknown[]) => unknown).apply(provider, args),
      );
      if (method !== "stream" || !(result instanceof Promise)) {
        return result;
      }
      return result.then((value: unknown) => {
        const streamed = value as { stream?: unknown } | undefined;
        const inner = streamed?.stream as AsyncIterable<unknown> | undefined;
        if (
          streamed &&
          inner &&
          typeof inner[Symbol.asyncIterator] === "function"
        ) {
          try {
            streamed.stream = bindAsyncIterableToCredentialPolicy(
              inner,
              policy,
            );
          } catch {
            // A read-only `stream` accessor: the request itself was already
            // made in scope, so leave the iterable as it is.
          }
        }
        return value;
      });
    };
  }
  return provider;
}
