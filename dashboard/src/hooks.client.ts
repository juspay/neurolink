import type { HandleClientError } from "@sveltejs/kit";

/** Messages browsers use when a code file of the app could not be fetched (a deploy replaced it). */
const STALE_CODE =
  /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS/i;
const RELOAD_KEY = "nl.reloadedForStaleCode";
const RELOAD_WINDOW_MS = 30_000;

/**
 * A tab opened before a deploy asks for code files the new release may not have. Instead of the
 * error page, load the page again once (not more than once per 30 s, so a real outage cannot loop).
 */
export const handleError: HandleClientError = ({ error }) => {
  const message = error instanceof Error ? error.message : String(error);
  if (STALE_CODE.test(message)) {
    let last = 0;
    try {
      last = Number(sessionStorage.getItem(RELOAD_KEY) ?? 0);
    } catch {
      last = 0;
    }
    if (Date.now() - last > RELOAD_WINDOW_MS) {
      try {
        sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
      } catch {
        // Storage blocked: reload anyway; the window check simply cannot apply.
      }
      location.reload();
    }
    return { message: "The dashboard was updated. Reload the page to continue." };
  }
  return { message: "Something went wrong on this page." };
};
