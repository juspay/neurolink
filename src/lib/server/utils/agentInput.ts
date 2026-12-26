/**
 * Moved to `utils/agentInput`. The proxy uses these helpers too, and the proxy
 * must not depend on the server tree. This path stays so existing imports keep
 * working.
 *
 * @module server/utils/agentInput
 */
export { AgentInputError, resolveAgentInput } from "../../utils/agentInput.js";
