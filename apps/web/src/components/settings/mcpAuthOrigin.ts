import type { PreparedConnection } from "@t3tools/client-runtime/connection";

/**
 * The origin the browser must reach to finish sign-in. Relay and SSH routes serve no callback URL
 * the browser can open, so those report no base and the server refuses the flow instead of binding
 * a localhost address that would not come back.
 */
export const mcpAuthCallbackBaseUrl = (
  prepared: Pick<PreparedConnection, "target" | "httpBaseUrl">,
): string | null => {
  if (prepared.target._tag === "PrimaryConnectionTarget") return prepared.httpBaseUrl;
  return prepared.target._tag === "BearerConnectionTarget" ? prepared.httpBaseUrl : null;
};
