import { findBuiltInDescriptor } from "../../factories/providerDescriptors.js";
import type { NativeDialectRoute } from "../../types/index.js";
import { inModelFamily } from "./modelFamilies.js";

/** Resolve the route after the host has applied its model defaults. */
export function resolveNativeDialect(
  provider: string,
  model: string,
): NativeDialectRoute | undefined {
  const policy = findBuiltInDescriptor(provider)?.native;
  if (!policy) {
    return undefined;
  }
  return (
    policy.overrides?.find((route) => inModelFamily(route.family, model)) ??
    policy
  );
}

export function nativeTransportMode<K extends "generate" | "stream">(
  route: NativeDialectRoute,
  operation: K,
): NativeDialectRoute[K] {
  return route[operation];
}
