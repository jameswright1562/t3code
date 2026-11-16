import * as Schema from "effect/Schema";

/**
 * Upstream authentication a shared MCP server may require.
 *
 * The configuration is deliberately a closed union with no header, token, scope or client
 * identifier fields: everything secret lives in the operating system keychain and is referenced
 * only by the server and server id. Adding a field here is a contract change, not a setting.
 */
const HarnessMcpAuthKind = Schema.Literals(["upstream-oauth"]);
export type HarnessMcpAuthKind = typeof HarnessMcpAuthKind.Type;

export const HarnessMcpAuthConfig = Schema.Struct({
  kind: HarnessMcpAuthKind,
});
export type HarnessMcpAuthConfig = typeof HarnessMcpAuthConfig.Type;

/**
 * How a configured server's stored credential stands right now.
 *
 * Only `signed_in` and `expired` imply a credential exists. `signed_in` means a credential is
 * present and its access token has not expired; it says nothing about whether the upstream is
 * reachable or healthy.
 */
const HarnessMcpAuthState = Schema.Literals([
  "not_configured",
  "signed_out",
  "needs_sign_in",
  "signed_in",
  "expired",
  "unsupported_platform",
  "keychain_unavailable",
]);
export type HarnessMcpAuthState = typeof HarnessMcpAuthState.Type;

/**
 * Status is environment-shared, not per user: one keychain credential serves everyone who can
 * reach this environment, so it never claims to describe the current actor.
 */
export const HarnessMcpAuthStatus = Schema.Struct({
  serverId: Schema.String,
  state: HarnessMcpAuthState,
  /** Authorization server the stored credential is bound to, when one is stored. */
  issuer: Schema.optionalKey(Schema.String),
  /** Protected resource the stored credential is bound to, when one is stored. */
  resource: Schema.optionalKey(Schema.String),
  /** ISO timestamp of access token expiry; absent without a stored access token. */
  expiresAt: Schema.optionalKey(Schema.String),
  hasRefreshToken: Schema.Boolean,
});
export type HarnessMcpAuthStatus = typeof HarnessMcpAuthStatus.Type;

export const HarnessMcpAuthStatusInput = Schema.Struct({
  serverId: Schema.String,
});
export type HarnessMcpAuthStatusInput = typeof HarnessMcpAuthStatusInput.Type;

export const HarnessMcpAuthStartInput = Schema.Struct({
  serverId: Schema.String,
  /**
   * Origin of the selected destination environment, not the UI's own origin. The server binds the
   * exact `<origin>/oauth/upstream/callback` redirect it derives from this value and refuses a
   * callback that arrives anywhere else.
   */
  redirectBaseUrl: Schema.String,
});
export type HarnessMcpAuthStartInput = typeof HarnessMcpAuthStartInput.Type;

export const HarnessMcpAuthStartResult = Schema.Struct({
  flowId: Schema.String,
  authorizationUrl: Schema.String,
});
export type HarnessMcpAuthStartResult = typeof HarnessMcpAuthStartResult.Type;

export const HarnessMcpAuthCancelInput = Schema.Struct({
  serverId: Schema.String,
  flowId: Schema.String,
});
export type HarnessMcpAuthCancelInput = typeof HarnessMcpAuthCancelInput.Type;

export const HarnessMcpAuthRevokeInput = Schema.Struct({
  serverId: Schema.String,
});
export type HarnessMcpAuthRevokeInput = typeof HarnessMcpAuthRevokeInput.Type;

/**
 * Every failure reason is fixed and already user-safe. Upstream and SDK text is never carried:
 * OAuth error bodies can echo tokens, so they are dropped at the boundary rather than redacted.
 */
export const HarnessMcpAuthFailureReason = Schema.Literals([
  "invalid_request",
  "not_configured",
  "unsupported_transport",
  "unsupported_callback_origin",
  "keychain_unavailable",
  "keychain_write_failed",
  "keychain_delete_failed",
  "discovery_failed",
  "registration_unsupported",
  "authorization_failed",
  "exchange_failed",
  "refresh_rejected",
  "issuer_mismatch",
  "resource_mismatch",
  "state_invalid",
  "flow_expired",
  "flow_cancelled",
  "flow_unknown",
]);
export type HarnessMcpAuthFailureReason = typeof HarnessMcpAuthFailureReason.Type;

export class HarnessMcpAuthError extends Schema.TaggedError<HarnessMcpAuthError>()(
  "HarnessMcpAuthError",
  {
    reason: HarnessMcpAuthFailureReason,
    message: Schema.String,
  },
) {}
