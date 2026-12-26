/**
 * Per-call credentials for the media handlers (TTS, realtime, music, avatar).
 *
 * The handlers in each processor's registry are process-wide singletons built
 * from the host's environment. A call that brings its own credentials, or any
 * call under `strictCredentials`, must not use them: it gets a handler built
 * for that call from the caller's slice. This module holds the part every
 * processor shares: which slice a provider reads, and when a call-owned
 * handler is needed.
 *
 * The same pattern STT uses (`createSTTHandler(provider, credentials)`).
 */

import type {
  MediaCredentialFactory,
  MediaCredentialKind,
  MediaCredentialSlice,
  MediaCredentialsCarrier,
  MediaReplicateCredentialSlice,
} from "../types/index.js";
import {
  credentialEnv,
  isMissingCredentialError,
  isStrictCredentials,
  keyRequiredWithBaseURLError,
  missingCredentialError,
  runWithCredentialPolicy,
  scopedCredentials,
} from "./credentialPolicy.js";

const isSet = (value: unknown): boolean =>
  typeof value === "string" ? value.trim() !== "" : value !== undefined;

/**
 * `isMissingCredentialError` for a value a handler threw. A handler can
 * throw anything, including an object whose property reads throw; such a
 * value is not the missing-credential error, and asking must not throw.
 */
export function isMissingCredentialFailure(error: unknown): boolean {
  try {
    return isMissingCredentialError(error);
  } catch {
    return false;
  }
}

/**
 * The credentials a media call should use: the ones passed to it, else the
 * resolved credentials of the NeuroLink call in progress (which already merge
 * per-call over instance).
 */
export function resolveMediaCredentials(
  explicit?: MediaCredentialsCarrier,
): MediaCredentialsCarrier | undefined {
  return explicit ?? scopedCredentials();
}

function sliceOf(
  kind: MediaCredentialKind,
  sliceKey: string,
  credentials: MediaCredentialsCarrier | undefined,
): Record<string, unknown> | undefined {
  const group = credentials?.[kind] as
    | Record<string, Record<string, unknown> | undefined>
    | undefined;
  const own = group?.[sliceKey];
  if (own) {
    return own;
  }
  // One Replicate account serves every Replicate-hosted model.
  if (sliceKey === "replicate" && (kind === "music" || kind === "avatar")) {
    return credentials?.replicate;
  }
  return undefined;
}

/**
 * Per-kind table of credential-aware handler constructors, keyed by provider
 * name and alias. A processor asks it for a call-owned handler before it
 * falls back to its shared registry.
 */
export class MediaCredentialFactories<THandler> {
  private readonly factories = new Map<
    string,
    MediaCredentialFactory<THandler>
  >();

  /**
   * Handlers already built for a slice, so one call that synthesizes many
   * segments, or an instance whose credentials do not change, reuses one
   * handler as the shared registry would. Keyed by the slice object and
   * checked against its contents, so a slice mutated in place (a rotated
   * key) gets a new handler.
   */
  private readonly built = new WeakMap<
    object,
    Map<string, { fingerprint: string; handler: THandler }>
  >();

  /**
   * @param kind - The `credentials.<kind>` group these providers read.
   * @param reuse - Whether a handler may serve more than one call. False for
   *   handlers that hold a session (realtime).
   */
  constructor(
    private readonly kind: MediaCredentialKind,
    private readonly reuse = true,
  ) {}

  private build(
    provider: string,
    factory: MediaCredentialFactory<THandler>,
    supplied: Record<string, unknown> | undefined,
    slice: Record<string, unknown> | undefined,
  ): THandler {
    if (!this.reuse || !supplied) {
      return factory.create(slice);
    }
    const fingerprint = JSON.stringify(slice);
    // Strictness is part of the key: a handler built outside strict mode may
    // hold a base URL (or other setting) read from the host's environment,
    // which a strict call must never reuse.
    const key = `${provider.toLowerCase()}|${isStrictCredentials() ? "strict" : "host"}`;
    let perSlice = this.built.get(supplied);
    const cached = perSlice?.get(key);
    if (cached && cached.fingerprint === fingerprint) {
      return cached.handler;
    }
    const handler = factory.create(slice);
    if (!perSlice) {
      perSlice = new Map();
      this.built.set(supplied, perSlice);
    }
    perSlice.set(key, { fingerprint, handler });
    return handler;
  }

  register(
    names: readonly string[],
    factory: MediaCredentialFactory<THandler>,
  ): void {
    for (const name of names) {
      this.factories.set(name.toLowerCase(), factory);
    }
  }

  has(provider: string): boolean {
    return this.factories.has(provider.toLowerCase());
  }

  /**
   * An identity for the credentials a call brings for this provider: the
   * slice it would be built from, as JSON. Undefined when it brings none.
   */
  sliceFingerprint(
    provider: string,
    credentials?: MediaCredentialsCarrier,
    override?: Record<string, unknown>,
  ): string | undefined {
    const factory = this.factories.get(provider.toLowerCase());
    if (!factory) {
      return undefined;
    }
    const supplied = sliceOf(
      this.kind,
      factory.sliceKey,
      resolveMediaCredentials(credentials),
    );
    const slice =
      override && Object.values(override).some(isSet)
        ? { ...supplied, ...override }
        : supplied;
    return slice && Object.values(slice).some(isSet)
      ? JSON.stringify(slice)
      : undefined;
  }

  /** Whether the caller supplied a slice for this provider. */
  hasSuppliedSlice(
    provider: string,
    credentials?: MediaCredentialsCarrier,
  ): boolean {
    const factory = this.factories.get(provider.toLowerCase());
    if (!factory) {
      return false;
    }
    const slice = sliceOf(
      this.kind,
      factory.sliceKey,
      resolveMediaCredentials(credentials),
    );
    return slice !== undefined && Object.values(slice).some(isSet);
  }

  /**
   * A handler built for this call, or undefined when the shared registry
   * handler is the right one (no slice supplied and not strict, or a provider
   * this table does not know, such as a handler the host registered itself).
   *
   * Under `strictCredentials` a known provider always gets a call-owned
   * handler, and a slice that lacks a required field is the
   * missing-credential error, thrown before any request.
   */
  resolve(
    provider: string,
    credentials?: MediaCredentialsCarrier,
    override?: Record<string, unknown>,
  ): THandler | undefined {
    const factory = this.factories.get(provider.toLowerCase());
    if (!factory) {
      return undefined;
    }
    const supplied = sliceOf(
      this.kind,
      factory.sliceKey,
      resolveMediaCredentials(credentials),
    );
    // `override` carries fields the call named directly (a realtime
    // session's `config.apiKey`); they win over the slice.
    const slice =
      override && Object.values(override).some(isSet)
        ? { ...supplied, ...override }
        : supplied;
    if (isStrictCredentials()) {
      const alternatives = factory.required ?? [["apiKey"]];
      const satisfied = alternatives.some((fields) =>
        fields.every((field) => isSet(slice?.[field])),
      );
      if (!satisfied) {
        const first = alternatives[0] ?? ["apiKey"];
        const missing =
          first.find((field) => !isSet(slice?.[field])) ?? first[0];
        throw missingCredentialError(
          provider,
          `credentials.${this.kind}.${factory.sliceKey}.${missing}`,
        );
      }
      return this.build(provider, factory, supplied, slice);
    }
    if (slice && Object.values(slice).some(isSet)) {
      // A slice that names its own base URL must carry its own key: the
      // handlers fall back to the environment for a key the slice lacks,
      // and that key must not be sent to an address the caller chose.
      const alternatives = factory.required ?? [["apiKey"]];
      if (
        (isSet(slice.baseURL) || isSet(slice.baseUrl)) &&
        alternatives.length > 0 &&
        !alternatives.some((fields) =>
          fields.every((field) => isSet(slice[field])),
        )
      ) {
        throw keyRequiredWithBaseURLError(
          provider,
          `credentials.${this.kind}.${factory.sliceKey}.${alternatives[0]?.[0] ?? "apiKey"}`,
        );
      }
      return this.build(provider, factory, supplied, slice);
    }
    return undefined;
  }
}

/**
 * Build the shared, environment-configured handlers. Registration can be
 * triggered from inside a strict call (the first call a process makes), and
 * the registry it fills is shared by every instance, so it always runs
 * outside the strict policy; strict calls never use these handlers.
 */
export function withHostCredentialEnv<T>(fn: () => T): T {
  return runWithCredentialPolicy({ strict: false }, fn);
}

/**
 * A handler constructor's first argument: the legacy bare API key, or a
 * credential slice.
 */
export function toMediaSlice<T extends MediaCredentialSlice>(
  input: string | T | undefined,
): Partial<T> {
  if (typeof input === "string") {
    return { apiKey: input } as Partial<T>;
  }
  return input ?? {};
}

/** A trimmed key from the slice, else the first set env var, else null. */
export function resolveMediaApiKey(
  explicit: string | undefined,
  envNames: readonly string[],
): string | null {
  if (explicit !== undefined) {
    const trimmed = explicit.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  for (const name of envNames) {
    const value = credentialEnv(name);
    if (value !== undefined) {
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
  }
  return null;
}

/**
 * The base URL a key is sent to: the slice's, else the env var's (never read
 * under `strictCredentials`), else the provider default.
 */
export function resolveMediaBaseURL(
  explicit: string | undefined,
  envNames: readonly string[],
  fallback: string,
): string {
  if (explicit?.trim()) {
    return explicit.trim();
  }
  for (const name of envNames) {
    const value = credentialEnv(name);
    if (value !== undefined) {
      return value;
    }
  }
  return fallback;
}

/** Both spellings of a Replicate slice, as the auth helper's override. */
export function toReplicateOverride(
  slice: MediaReplicateCredentialSlice | undefined,
): { apiToken?: string; baseUrl?: string } | undefined {
  if (!slice) {
    return undefined;
  }
  const apiToken = slice.apiToken?.trim() || slice.apiKey?.trim() || undefined;
  const baseUrl = slice.baseUrl?.trim() || slice.baseURL?.trim() || undefined;
  return { apiToken, baseUrl };
}
