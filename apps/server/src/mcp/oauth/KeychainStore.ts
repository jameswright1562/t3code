// @effect-diagnostics nodeBuiltinImport:off - The keychain account is a digest of the
// environment and server, which is not secret material and needs no Effect crypto service.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as NodeCrypto from "node:crypto";

/**
 * Service name for every shared-MCP upstream credential. Kept separate from the preview keychain
 * entries so revoking one feature never touches the other.
 */
const MCP_OAUTH_KEYCHAIN_SERVICE = "t3-code.mcp-oauth";

/** Stored record version. A mismatch is unreadable, never migrated silently. */
export const MCP_OAUTH_RECORD_VERSION = 1;

const StoredTokens = Schema.Struct({
  access_token: Schema.String,
  token_type: Schema.String,
  expires_in: Schema.optionalKey(Schema.Number),
  refresh_token: Schema.optionalKey(Schema.String),
  scope: Schema.optionalKey(Schema.String),
  /** The SDK stamps this so a refresh token is never presented to another issuer. */
  issuer: Schema.optionalKey(Schema.String),
  /**
   * Absolute expiry in epoch milliseconds, written once when the token was received. Recomputing
   * `expires_in` against the current clock would move the expiry forward on every read.
   */
  expiresAt: Schema.optionalKey(Schema.Number),
});
export type StoredTokens = typeof StoredTokens.Type;

const StoredClientInformation = Schema.Struct({
  client_id: Schema.String,
  client_secret: Schema.optionalKey(Schema.String),
  client_id_issued_at: Schema.optionalKey(Schema.Number),
  client_secret_expires_at: Schema.optionalKey(Schema.Number),
  issuer: Schema.optionalKey(Schema.String),
  redirect_uris: Schema.optionalKey(Schema.Array(Schema.String)),
  token_endpoint_auth_method: Schema.optionalKey(Schema.String),
  grant_types: Schema.optionalKey(Schema.Array(Schema.String)),
  response_types: Schema.optionalKey(Schema.Array(Schema.String)),
  client_name: Schema.optionalKey(Schema.String),
  scope: Schema.optionalKey(Schema.String),
});
export type StoredClientInformation = typeof StoredClientInformation.Type;

export const StoredAuthorizationServerMetadata = Schema.Struct({
  issuer: Schema.String,
  authorization_endpoint: Schema.String,
  token_endpoint: Schema.String,
  registration_endpoint: Schema.optionalKey(Schema.String),
  response_types_supported: Schema.optionalKey(Schema.Array(Schema.String)),
  code_challenge_methods_supported: Schema.optionalKey(Schema.Array(Schema.String)),
  token_endpoint_auth_methods_supported: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type StoredAuthorizationServerMetadata = typeof StoredAuthorizationServerMetadata.Type;

/**
 * One keychain item holds everything for a server: discovery identity, client registration, tokens
 * and the exact redirect the callback must arrive on. Writing it atomically is what keeps a rotated
 * client id from being persisted without its matching tokens.
 */
export const McpOAuthRecord = Schema.Struct({
  version: Schema.Literal(MCP_OAUTH_RECORD_VERSION),
  environmentId: Schema.String,
  serverId: Schema.String,
  /** Authorization server this record belongs to. Checked on every read. */
  issuer: Schema.String,
  /** Protected resource (audience) this record belongs to. Checked on every read. */
  resource: Schema.String,
  /** The configured server URL the record was created for. Checked on every read. */
  serverUrl: Schema.String,
  redirectUri: Schema.String,
  /**
   * Opaque identity of this credential set. Rotated on every write so a cache keyed on it retires
   * clients holding a superseded token, without exposing the token or a hash of it.
   */
  credentialGeneration: Schema.String,
  clientInformation: StoredClientInformation,
  tokenEndpointAuthMethods: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * The discovery record, kept so a refresh token is presented to the endpoint it was issued by
   * rather than a `/token` guess.
   */
  authorizationServerMetadata: Schema.optionalKey(StoredAuthorizationServerMetadata),
  tokens: StoredTokens,
  /** When the record was written, in epoch milliseconds. */
  savedAt: Schema.Number,
});
export type McpOAuthRecord = typeof McpOAuthRecord.Type;

const KEYCHAIN_FAILURE_REASONS = [
  "unsupportedPlatform",
  "unavailable",
  "readFailed",
  "writeFailed",
  "deleteFailed",
] as const;

export type KeychainFailureReason = (typeof KEYCHAIN_FAILURE_REASONS)[number];

export class KeychainFailure extends Schema.TaggedError<KeychainFailure>()("KeychainFailure", {
  reason: Schema.Literals(KEYCHAIN_FAILURE_REASONS),
  /**
   * Deliberately a fixed description rather than the native error. Keychain errors can name the
   * service and account, and a failed decode can echo the stored JSON, which holds tokens.
   */
  message: Schema.String,
}) {}

const isKeychainFailure = Schema.is(KeychainFailure);
const decodeFailureReason = Schema.decodeUnknownOption(Schema.Struct({ reason: Schema.String }));

const failure = (reason: KeychainFailureReason): KeychainFailure =>
  new KeychainFailure({
    reason,
    message: `Keychain ${reason === "writeFailed" ? "write" : reason === "deleteFailed" ? "delete" : "read"} failed.`,
  });

/** The narrow native surface this module needs, so tests can inject a fake. */
export interface KeychainBackend {
  readonly read: (service: string, account: string) => Promise<string | null>;
  readonly write: (service: string, account: string, value: string) => Promise<void>;
  readonly remove: (service: string, account: string) => Promise<void>;
}

const isMissingEntry = (cause: unknown): boolean =>
  /no (matching )?entry|not found/i.test(
    String((cause as { message?: unknown } | undefined)?.message ?? ""),
  );

/**
 * Loads `@napi-rs/keyring` only when a credential operation happens: importing the native binding at
 * startup can stop a non-macOS build from opening, so the platform check comes first.
 */
const nativeBackend = (platform: NodeJS.Platform): KeychainBackend => ({
  read: async (service, account) => {
    if (platform !== "darwin") throw failure("unsupportedPlatform");
    const Keyring = await import("@napi-rs/keyring");
    try {
      return (await new Keyring.AsyncEntry(service, account).getPassword()) ?? null;
    } catch (cause) {
      if (isMissingEntry(cause)) return null;
      throw failure("readFailed");
    }
  },
  write: async (service, account, value) => {
    if (platform !== "darwin") throw failure("unsupportedPlatform");
    const Keyring = await import("@napi-rs/keyring");
    try {
      await new Keyring.AsyncEntry(service, account).setPassword(value);
    } catch {
      throw failure("writeFailed");
    }
  },
  remove: async (service, account) => {
    if (platform !== "darwin") throw failure("unsupportedPlatform");
    const Keyring = await import("@napi-rs/keyring");
    try {
      await new Keyring.AsyncEntry(service, account).deletePassword();
    } catch (cause) {
      if (isMissingEntry(cause)) return;
      throw failure("deleteFailed");
    }
  },
});

/** The backend for one host platform, so tests can prove the non-macOS path without a keychain. */
export const keychainBackendForPlatform = (platform: NodeJS.Platform): KeychainBackend =>
  nativeBackend(platform);

/**
 * The account key is a digest of the canonical tuple. The native API takes a plain string, and a
 * separator character would let two different environments address one account.
 */
const mcpOAuthAccount = (environmentId: string, serverId: string): string =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify([MCP_OAUTH_KEYCHAIN_SERVICE, environmentId, serverId]))
    .digest("hex");

/** One codec for the stored envelope: decoding and encoding both fail with a typed error. */
const recordJson = Schema.fromJsonString(McpOAuthRecord);

/** Keeps the operation's own reason: a failed delete must not be reported as a failed read. */
const asFailure =
  (fallback: KeychainFailureReason) =>
  (cause: unknown): KeychainFailure => {
    if (isKeychainFailure(cause)) return cause;
    const reason = decodeFailureReason(cause);
    return Option.isSome(reason) && reason.value.reason === "unsupportedPlatform"
      ? failure("unsupportedPlatform")
      : failure(fallback);
  };

/**
 * Reads and writes the whole record as one JSON keychain value. There is no plaintext fallback: an
 * unavailable keychain fails closed so the gateway reports `needs_auth` instead of sending an
 * anonymous request.
 */
export const makeMcpOAuthKeychain = (backend: KeychainBackend) => ({
  read: Effect.fn("McpOAuthKeychain.read")(function* (environmentId: string, serverId: string) {
    const stored = yield* Effect.tryPromise({
      try: () => backend.read(MCP_OAUTH_KEYCHAIN_SERVICE, mcpOAuthAccount(environmentId, serverId)),
      catch: asFailure("readFailed"),
    });
    if (stored === null) return null;
    return yield* Schema.decodeEffect(recordJson)(stored).pipe(
      Effect.mapError(() => failure("readFailed")),
    );
  }),
  write: Effect.fn("McpOAuthKeychain.write")(function* (record: McpOAuthRecord) {
    const encoded = yield* Schema.encodeEffect(recordJson)(record).pipe(
      Effect.mapError(() => failure("writeFailed")),
    );
    yield* Effect.tryPromise({
      try: () =>
        backend.write(
          MCP_OAUTH_KEYCHAIN_SERVICE,
          mcpOAuthAccount(record.environmentId, record.serverId),
          encoded,
        ),
      catch: asFailure("writeFailed"),
    });
  }),
  remove: (environmentId: string, serverId: string) =>
    Effect.tryPromise({
      try: () =>
        backend.remove(MCP_OAUTH_KEYCHAIN_SERVICE, mcpOAuthAccount(environmentId, serverId)),
      catch: asFailure("deleteFailed"),
    }),
});

export type McpOAuthKeychainShape = ReturnType<typeof makeMcpOAuthKeychain>;
