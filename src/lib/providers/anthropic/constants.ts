// The Messages API version NeuroLink speaks. The SDK picks its own default per
// release (1.x moved to 2026-10-21), so a version bump must not move the wire
// version with it: the client sets this one explicitly.
export const ANTHROPIC_API_VERSION = "2023-06-01";

// Vertex pins the Anthropic API version in the request body, not in a header.
// The Vertex SDK copies its default into the body when none is set, so this is
// handed over explicitly for the same reason.
export const VERTEX_ANTHROPIC_VERSION = "vertex-2023-10-16";

/**
 * Beta headers for direct API-key traffic (no proxy base URL).
 * `claude-code-20250219` is a subscription beta that plain API keys can be
 * refused for, so it is not sent here.
 */
export const ANTHROPIC_BETA_HEADERS = {
  "anthropic-beta": "fine-grained-tool-streaming-2025-05-14",
};
