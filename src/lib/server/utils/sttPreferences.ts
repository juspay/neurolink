/**
 * Calls a server's language-preference hook on behalf of one transcription,
 * bounded in time and failing open, so a slow or broken store can never delay
 * or fail a request.
 */

import type {
  ServerSTTLanguagePreferences,
  ServerSTTPreferenceDecision,
  ServerSTTPreferenceRequest,
} from "../../types/index.js";

/** How long a stream waits for its preferences before it goes without them. */
const PREFERENCE_RESOLVE_MS = 300;

/** The hook's decision, or `undefined` on a rejection or after `PREFERENCE_RESOLVE_MS`. */
export async function resolvePreferences(
  hook: ServerSTTLanguagePreferences,
  request: ServerSTTPreferenceRequest,
): Promise<ServerSTTPreferenceDecision | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      hook.resolve(request).catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), PREFERENCE_RESOLVE_MS);
        timer.unref?.();
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
