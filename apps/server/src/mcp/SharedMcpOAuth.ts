import {
  discoverOAuthServerInfo,
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
  selectResourceURL,
  startAuthorization,
  type OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js";
import {
  OAuthMetadataSchema,
  type AuthorizationServerMetadata,
  type OAuthClientInformationMixed,
  type OAuthClientMetadata,
  type OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  HarnessMcpAuthError,
  type HarnessMcpAuthFailureReason,
  type HarnessMcpAuthStatus,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { ServerSettings as ServerSettingsSettings } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  MCP_OAUTH_RECORD_VERSION,
  keychainBackendForPlatform,
  makeMcpOAuthKeychain,
  type KeychainFailure,
  type McpOAuthKeychainShape,
  type McpOAuthRecord,
  type StoredAuthorizationServerMetadata,
} from "./oauth/KeychainStore.ts";
import { MCP_UPSTREAM_CALLBACK_PATH } from "./oauth/paths.ts";

/** A manual sign-in has to be finished promptly; an abandoned flow must not linger in memory. */
const FLOW_TTL_MS = 10 * 60_000;
const MAX_PENDING_FLOWS = 8;
/** Cancelled flow ids are remembered so an exchange already in flight cannot persist a credential. */
const MAX_CANCELLED_FLOWS = 32;
/** Access tokens are treated as expired slightly early so a call cannot race the expiry. */
const EXPIRY_SKEW_MS = 60_000;
/** `offline_access` is the one scope T3 asks for, and only when the server advertises it. */
const OFFLINE_SCOPE = "offline_access";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const failure = (reason: HarnessMcpAuthFailureReason, message: string): HarnessMcpAuthError =>
  new HarnessMcpAuthError({ reason, message });

const isoOf = (millis: number): string => DateTime.formatIso(DateTime.makeUnsafe(millis));

/**
 * Where the destination environment is reachable from the browser. Only the origin survives: the
 * server appends the one callback path it serves, so a client cannot choose an arbitrary target.
 */
const normalizeRedirectBaseUrl = (value: string): Effect.Effect<string, HarnessMcpAuthError> =>
  Effect.suspend(() => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return Effect.fail(
        failure(
          "unsupported_callback_origin",
          "That address is not a URL this environment can use.",
        ),
      );
    }
    const loopback = LOOPBACK_HOSTS.has(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
      return Effect.fail(
        failure(
          "unsupported_callback_origin",
          "Sign-in has to return to this environment over HTTPS, or over HTTP on the same machine.",
        ),
      );
    }
    if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
      return Effect.fail(
        failure("unsupported_callback_origin", "That address carries parts a sign-in cannot use."),
      );
    }
    return Effect.succeed(url.origin);
  });

const mcpUpstreamRedirectUri = (origin: string): string => `${origin}${MCP_UPSTREAM_CALLBACK_PATH}`;

type PendingFlow = {
  readonly flowId: string;
  readonly serverId: string;
  readonly state: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly issuer: string;
  readonly resource: string;
  readonly serverUrl: string;
  readonly metadata: AuthorizationServerMetadata | undefined;
  readonly clientInformation: OAuthClientInformationMixed;
  readonly expiresAtMs: number;
  readonly generation: number;
};

/**
 * What the gateway needs to authorize one upstream request. `none` means no authentication is
 * configured, so an anonymous call is correct. `unavailable` is fail-closed: the server is
 * configured for OAuth with no usable credential, so the call must never be sent anonymously.
 */
export type UpstreamAuthorization =
  | { readonly _tag: "none" }
  | {
      readonly _tag: "bearer";
      readonly headerValue: string;
      readonly credentialGeneration: string;
      readonly expiresAtMs: number;
    }
  | {
      readonly _tag: "unavailable";
      readonly reason:
        | "needs_sign_in"
        | "expired"
        | "keychain_unavailable"
        | "unsupported_platform";
    };

/** Emitted after a credential appears, is replaced, or is removed. */
export type CredentialChange = { readonly serverId: string; readonly revision: number };

/** One keychain read, already classified. A failure is never treated as "no credential". */
type ReadOutcome =
  | { readonly _tag: "failed"; readonly error: KeychainFailure }
  | { readonly _tag: "empty" }
  | { readonly _tag: "other_server" }
  | { readonly _tag: "mismatch" }
  | { readonly _tag: "record"; readonly record: McpOAuthRecord };

const metadataOf = (metadata: AuthorizationServerMetadata): StoredAuthorizationServerMetadata => ({
  issuer: metadata.issuer,
  authorization_endpoint: metadata.authorization_endpoint,
  token_endpoint: metadata.token_endpoint,
  ...(metadata.registration_endpoint === undefined
    ? {}
    : { registration_endpoint: metadata.registration_endpoint }),
  ...(metadata.response_types_supported === undefined
    ? {}
    : { response_types_supported: [...metadata.response_types_supported] }),
  ...(metadata.code_challenge_methods_supported === undefined
    ? {}
    : { code_challenge_methods_supported: [...metadata.code_challenge_methods_supported] }),
  ...(metadata.token_endpoint_auth_methods_supported === undefined
    ? {}
    : {
        token_endpoint_auth_methods_supported: [...metadata.token_endpoint_auth_methods_supported],
      }),
});

/**
 * Widens the stored metadata back to the SDK type through the SDK's own schema, so a record that
 * was hand-edited or written by an older version cannot drive a refresh at a guessed endpoint.
 */
const asAuthorizationServerMetadata = (
  stored: StoredAuthorizationServerMetadata,
): Effect.Effect<AuthorizationServerMetadata, HarnessMcpAuthError> =>
  Effect.try({
    try: () => OAuthMetadataSchema.parse(stored),
    catch: () => failure("refresh_rejected", "The stored sign-in endpoint is unreadable."),
  });

const clientMetadataFor = (redirectUri: string): OAuthClientMetadata => ({
  client_name: "T3 Code",
  redirect_uris: [redirectUri],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
});

/**
 * `selectResourceURL` only reads `validateResourceURL` off the provider, but the parameter is the
 * whole interface. The unused members fail loudly rather than pretending to store anything.
 */
const resourceOnlyProvider = (redirectUri: string): OAuthClientProvider => {
  const unsupported = () => {
    throw new Error("Resource selection does not use this member.");
  };
  return {
    get redirectUrl() {
      return redirectUri;
    },
    clientMetadata: clientMetadataFor(redirectUri),
    clientInformation: unsupported,
    saveClientInformation: unsupported,
    tokens: unsupported,
    saveTokens: unsupported,
    redirectToAuthorization: unsupported,
    saveCodeVerifier: unsupported,
    codeVerifier: unsupported,
  };
};

/** The SDK stamps `issuer` onto client information at runtime; the type does not declare it. */
const ClientInformationIssuer = Schema.Struct({ issuer: Schema.optionalKey(Schema.String) });
const decodeClientInformationIssuer = Schema.decodeUnknownOption(ClientInformationIssuer);

const clientIssuerOf = (value: unknown): string | undefined => {
  const decoded = decodeClientInformationIssuer(value);
  return Option.isSome(decoded) ? decoded.value.issuer : undefined;
};

const asRecord = (
  clientInformation: OAuthClientInformationMixed,
): McpOAuthRecord["clientInformation"] => {
  const issuer = clientIssuerOf(clientInformation);
  return {
    client_id: clientInformation.client_id,
    ...("client_secret" in clientInformation && clientInformation.client_secret !== undefined
      ? { client_secret: clientInformation.client_secret }
      : {}),
    ...(clientInformation.client_id_issued_at === undefined
      ? {}
      : { client_id_issued_at: clientInformation.client_id_issued_at }),
    ...(clientInformation.client_secret_expires_at === undefined
      ? {}
      : { client_secret_expires_at: clientInformation.client_secret_expires_at }),
    ...("redirect_uris" in clientInformation && clientInformation.redirect_uris !== undefined
      ? { redirect_uris: [...clientInformation.redirect_uris] }
      : {}),
    ...("token_endpoint_auth_method" in clientInformation &&
    clientInformation.token_endpoint_auth_method !== undefined
      ? { token_endpoint_auth_method: clientInformation.token_endpoint_auth_method }
      : {}),
    ...("grant_types" in clientInformation && clientInformation.grant_types !== undefined
      ? { grant_types: [...clientInformation.grant_types] }
      : {}),
    ...("response_types" in clientInformation && clientInformation.response_types !== undefined
      ? { response_types: [...clientInformation.response_types] }
      : {}),
    ...("client_name" in clientInformation && typeof clientInformation.client_name === "string"
      ? { client_name: clientInformation.client_name }
      : {}),
    ...("scope" in clientInformation && typeof clientInformation.scope === "string"
      ? { scope: clientInformation.scope }
      : {}),
    ...(issuer === undefined ? {} : { issuer }),
  };
};

/**
 * The stored client is structurally an SDK client, but its `issuer` stamp is not part of the
 * declared mixed type, so it is widened as an opaque client rather than asserted to a subtype.
 */
const asClientInformation = (
  stored: McpOAuthRecord["clientInformation"],
): OAuthClientInformationMixed => ({
  client_id: stored.client_id,
  ...(stored.client_secret === undefined ? {} : { client_secret: stored.client_secret }),
});

/**
 * A stored client is only reusable for the same server, the same authorization server and a
 * redirect it was registered for. A moved authorization server must never receive the old
 * `client_secret`, and a changed destination origin would send a `redirect_uri` it never saw.
 */
const reusableClientInformation = (
  record: McpOAuthRecord | null,
  serverUrl: string,
  redirectUri: string,
  issuer: string,
): OAuthClientInformationMixed | undefined => {
  if (record === null) return undefined;
  if (record.serverUrl !== serverUrl) return undefined;
  if (record.issuer !== issuer) return undefined;
  if (record.redirectUri !== redirectUri) return undefined;
  if (record.clientInformation.redirect_uris?.includes(redirectUri) !== true) return undefined;
  return asClientInformation(record.clientInformation);
};

/**
 * The absolute expiry persisted with the token. A stored `expires_in` is only a hint from the
 * moment it was received, so it is converted once, at write time, and never recomputed against the
 * current clock.
 */
const expiryOf = (record: McpOAuthRecord): number | undefined => {
  const stored = record.tokens.expiresAt;
  // An unusable expiry fails closed: it reads as already expired, never as "never expires".
  if (stored !== undefined) return Number.isFinite(stored) && stored > 0 ? stored : 0;
  if (record.tokens.expires_in === undefined) return undefined;
  if (!Number.isFinite(record.tokens.expires_in) || record.tokens.expires_in <= 0) return 0;
  if (!Number.isFinite(record.savedAt)) return 0;
  const computed = record.savedAt + record.tokens.expires_in * 1_000;
  return Number.isFinite(computed) && computed > 0 ? computed : 0;
};

/**
 * Persisted expiry from a token response, or absent when the server did not say. A malformed
 * `expires_in` is written as expired now so it fails closed instead of never expiring.
 */
const expiryFromTokens = (tokens: OAuthTokens, nowMs: number): { readonly expiresAt?: number } => {
  if (tokens.expires_in === undefined) return {};
  if (!Number.isFinite(tokens.expires_in) || tokens.expires_in <= 0) return { expiresAt: nowMs };
  const computed = nowMs + tokens.expires_in * 1_000;
  return Number.isFinite(computed) ? { expiresAt: computed } : { expiresAt: nowMs };
};

/**
 * Only the scope the server advertises is requested. Asking for every advertised scope would grant
 * T3 more access than the single sign-in it needs.
 */
const scopesToRequest = (advertised: ReadonlyArray<string> | undefined): string | undefined =>
  advertised?.includes(OFFLINE_SCOPE) === true ? OFFLINE_SCOPE : undefined;

export interface SharedMcpOAuthShape {
  readonly status: (input: {
    readonly serverId: string;
  }) => Effect.Effect<HarnessMcpAuthStatus, HarnessMcpAuthError>;
  readonly start: (input: {
    readonly serverId: string;
    readonly redirectBaseUrl: string;
  }) => Effect.Effect<{ flowId: string; authorizationUrl: string }, HarnessMcpAuthError>;
  /**
   * Consumes a callback. `callbackOrigin` is the origin the browser actually reached, which has to
   * be the origin bound when the flow started; a callback that arrives anywhere else is refused.
   */
  readonly complete: (input: {
    readonly state: string;
    readonly code: string;
    readonly callbackOrigin: string;
  }) => Effect.Effect<{ serverId: string }, HarnessMcpAuthError>;
  readonly failPending: (input: {
    readonly state: string;
    readonly reason: HarnessMcpAuthFailureReason;
  }) => Effect.Effect<void>;
  readonly cancel: (input: {
    readonly serverId: string;
    readonly flowId: string;
  }) => Effect.Effect<boolean, HarnessMcpAuthError>;
  readonly revoke: (input: {
    readonly serverId: string;
  }) => Effect.Effect<HarnessMcpAuthStatus, HarnessMcpAuthError>;
  readonly authorize: (input: {
    readonly serverId: string;
    readonly serverUrl: string;
  }) => Effect.Effect<UpstreamAuthorization>;
  /** Buffered for the single gateway cache, including changes published before it starts. */
  readonly changes: Stream.Stream<CredentialChange>;
}

export class SharedMcpOAuth extends Context.Service<SharedMcpOAuth, SharedMcpOAuthShape>()(
  "t3/mcp/SharedMcpOAuth",
) {}

export interface SharedMcpOAuthOptions {
  readonly keychain?: McpOAuthKeychainShape;
  /** Injected in tests so a fake authorization server can be reached without a network. */
  readonly fetch?: typeof fetch;
  readonly nowMs?: Effect.Effect<number>;
}

const make = Effect.fn("SharedMcpOAuth.make")(function* (options: SharedMcpOAuthOptions = {}) {
  const settings = yield* ServerSettings.ServerSettingsService;
  const identity = yield* ServerEnvironmentIdentity;
  const random = yield* SecureRandom.SecureRandom;
  const keychain =
    options.keychain ??
    makeMcpOAuthKeychain(keychainBackendForPlatform(yield* HostProcess.Platform));
  const fetchFn = options.fetch;
  const nowMs = options.nowMs ?? Clock.currentTimeMillis;
  const currentEnvironmentId = Effect.map(identity.getEnvironmentId, (id) => id as string);

  const randomToken = () =>
    Effect.map(random.randomBytes(32), (bytes) => Buffer.from(bytes).toString("base64url"));

  const pending = yield* Ref.make<ReadonlyArray<PendingFlow>>([]);
  const cancelledFlows = yield* Ref.make<ReadonlyArray<string>>([]);
  /** Flow ids whose callback has been claimed and whose exchange may still be running. */
  const inflight = yield* Ref.make<ReadonlySet<string>>(new Set());
  const bufferedChanges = yield* Queue.unbounded<CredentialChange>();
  const revision = yield* Ref.make(0);
  /** Bumped per server by sign-out, so only that server's credentials are fenced. */
  const generations = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  const locks = yield* Ref.make<ReadonlyMap<string, Semaphore.Semaphore>>(new Map());

  const publish = Effect.fn("SharedMcpOAuth.publish")(function* (serverId: string) {
    const next = yield* Ref.updateAndGet(revision, (value) => value + 1);
    yield* Queue.offer(bufferedChanges, { serverId, revision: next });
  });

  const lockFor = Effect.fn("SharedMcpOAuth.lockFor")(function* (serverId: string) {
    const current = yield* Ref.get(locks);
    const existing = current.get(serverId);
    if (existing !== undefined) return existing;
    const created = yield* Semaphore.make(1);
    yield* Ref.update(locks, (map) => new Map(map).set(serverId, created));
    return created;
  });

  /** Serializes every credential commit and removal for one server. */
  const withServerLock = <A, E, R>(serverId: string, effect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(lockFor(serverId), (semaphore) => semaphore.withPermits(1)(effect));

  const generationOf = (serverId: string) =>
    Effect.map(Ref.get(generations), (map) => map.get(serverId) ?? 0);

  const bumpGeneration = (serverId: string) =>
    Ref.update(generations, (map) => new Map(map).set(serverId, (map.get(serverId) ?? 0) + 1));

  const isCancelled = (flowId: string) =>
    Effect.map(Ref.get(cancelledFlows), (flows) => flows.includes(flowId));

  const rememberCancelled = (flowId: string) =>
    Ref.update(cancelledFlows, (flows) => [...flows, flowId].slice(-MAX_CANCELLED_FLOWS));

  const serverOf = (serverId: string) =>
    Effect.map(
      settings.getSettings,
      (current: ServerSettingsSettings) => current.harnessMcpServers[serverId],
    ).pipe(
      Effect.mapError(() =>
        failure("invalid_request", "This environment's settings could not be read."),
      ),
    );

  /** Reads a record and refuses one written for a different environment, server, issuer or audience. */
  const readBound = (
    serverId: string,
    environmentId: string,
    expected: { readonly serverUrl: string },
  ): Effect.Effect<ReadOutcome> =>
    keychain.read(environmentId, serverId).pipe(
      Effect.map((record): ReadOutcome => {
        if (record === null) return { _tag: "empty" };
        if (record.environmentId !== environmentId || record.serverId !== serverId) {
          return { _tag: "other_server" };
        }
        if (record.serverUrl !== expected.serverUrl) return { _tag: "mismatch" };
        if (record.tokens.issuer !== undefined && record.tokens.issuer !== record.issuer) {
          return { _tag: "mismatch" };
        }
        const clientIssuer = clientIssuerOf(record.clientInformation);
        if (clientIssuer !== undefined && clientIssuer !== record.issuer) {
          return { _tag: "mismatch" };
        }
        return { _tag: "record", record };
      }),
      Effect.catchTags({
        KeychainFailure: (error) => Effect.succeed<ReadOutcome>({ _tag: "failed", error }),
      }),
    );

  const unavailableFor = (outcome: ReadOutcome): UpstreamAuthorization | undefined => {
    switch (outcome._tag) {
      case "failed":
        return {
          _tag: "unavailable",
          reason:
            outcome.error.reason === "unsupportedPlatform"
              ? "unsupported_platform"
              : "keychain_unavailable",
        };
      case "empty":
      case "other_server":
      case "mismatch":
        return { _tag: "unavailable", reason: "needs_sign_in" };
      case "record":
        return undefined;
    }
  };

  const status: SharedMcpOAuthShape["status"] = Effect.fn("SharedMcpOAuth.status")(
    function* (input) {
      const server = yield* serverOf(input.serverId);
      if (server === undefined || server.auth === undefined || server.transport !== "http") {
        return {
          serverId: input.serverId,
          state: "not_configured",
          hasRefreshToken: false,
        } satisfies HarnessMcpAuthStatus;
      }
      const environmentId = yield* currentEnvironmentId;
      const outcome = yield* readBound(input.serverId, environmentId, { serverUrl: server.url });
      if (outcome._tag === "failed") {
        return {
          serverId: input.serverId,
          state:
            outcome.error.reason === "unsupportedPlatform"
              ? "unsupported_platform"
              : "keychain_unavailable",
          hasRefreshToken: false,
        } satisfies HarnessMcpAuthStatus;
      }
      if (outcome._tag !== "record") {
        return {
          serverId: input.serverId,
          state: "needs_sign_in",
          hasRefreshToken: false,
        } satisfies HarnessMcpAuthStatus;
      }
      const record = outcome.record;
      const now = yield* nowMs;
      const expiresAt = expiryOf(record);
      const live = expiresAt === undefined || now + EXPIRY_SKEW_MS < expiresAt;
      const state = live
        ? "signed_in"
        : record.tokens.refresh_token === undefined
          ? "signed_out"
          : "expired";
      return {
        serverId: input.serverId,
        state,
        issuer: record.issuer,
        resource: record.resource,
        ...(expiresAt === undefined || state !== "signed_in"
          ? {}
          : { expiresAt: isoOf(expiresAt) }),
        hasRefreshToken: record.tokens.refresh_token !== undefined,
      } satisfies HarnessMcpAuthStatus;
    },
  );

  const start: SharedMcpOAuthShape["start"] = Effect.fn("SharedMcpOAuth.start")(function* (input) {
    const server = yield* serverOf(input.serverId);
    if (server === undefined || server.auth === undefined) {
      return yield* failure("not_configured", "That server does not use upstream sign-in.");
    }
    if (server.transport !== "http") {
      return yield* failure(
        "unsupported_transport",
        "Upstream sign-in only applies to HTTP MCP servers.",
      );
    }
    const origin = yield* normalizeRedirectBaseUrl(input.redirectBaseUrl);
    const redirectUri = mcpUpstreamRedirectUri(origin);
    const environmentId = yield* currentEnvironmentId;

    const info = yield* Effect.tryPromise({
      try: () => discoverOAuthServerInfo(server.url, fetchFn === undefined ? {} : { fetchFn }),
      catch: () =>
        failure(
          "discovery_failed",
          "This server did not describe how to sign in. Check the server address.",
        ),
    });
    const issuer = info.authorizationServerUrl;
    const metadata = info.authorizationServerMetadata;

    const resource = yield* Effect.tryPromise({
      try: () =>
        selectResourceURL(server.url, resourceOnlyProvider(redirectUri), info.resourceMetadata),
      catch: () =>
        failure("resource_mismatch", "This server's sign-in names a different resource."),
    });

    const existing = yield* keychain
      .read(environmentId, input.serverId)
      .pipe(Effect.orElseSucceed(() => null));
    const reusable = reusableClientInformation(existing, server.url, redirectUri, issuer);

    const clientInformation =
      reusable ??
      (yield* Effect.tryPromise({
        try: () =>
          registerClient(issuer, {
            clientMetadata: clientMetadataFor(redirectUri),
            ...(metadata === undefined ? {} : { metadata }),
            ...(fetchFn === undefined ? {} : { fetchFn }),
          }),
        catch: () =>
          failure(
            "registration_unsupported",
            "This server does not allow T3 Code to register for sign-in.",
          ),
      }));

    const state = yield* randomToken();
    const scope = scopesToRequest([
      ...(info.resourceMetadata?.scopes_supported ?? []),
      ...(metadata?.scopes_supported ?? []),
    ]);

    const authorization = yield* Effect.tryPromise({
      try: () =>
        startAuthorization(issuer, {
          clientInformation,
          redirectUrl: redirectUri,
          state,
          ...(metadata === undefined ? {} : { metadata }),
          ...(scope === undefined ? {} : { scope }),
          ...(resource === undefined ? {} : { resource }),
        }),
      catch: () => failure("authorization_failed", "This server's sign-in could not be prepared."),
    });

    const flowId = yield* randomToken();
    const now = yield* nowMs;
    const flow: PendingFlow = {
      flowId,
      serverId: input.serverId,
      state,
      codeVerifier: authorization.codeVerifier,
      redirectUri,
      issuer,
      resource: resource === undefined ? server.url : resource.toString(),
      serverUrl: server.url,
      metadata,
      clientInformation,
      expiresAtMs: now + FLOW_TTL_MS,
      generation: yield* generationOf(input.serverId),
    };
    yield* Ref.update(pending, (flows) => [...flows.slice(-(MAX_PENDING_FLOWS - 1)), flow]);

    return { flowId, authorizationUrl: authorization.authorizationUrl.toString() };
  });

  /** Removes a flow by state so it can be claimed exactly once, even if the exchange later fails. */
  const claim = (state: string) =>
    Ref.modify(pending, (flows) => {
      const found = flows.find((flow) => flow.state === state);
      return found === undefined
        ? [undefined, flows]
        : [found, flows.filter((flow) => flow.state !== state)];
    });

  const persist = (flow: PendingFlow, tokens: OAuthTokens, environmentId: string) =>
    withServerLock(
      flow.serverId,
      Effect.gen(function* () {
        if ((yield* generationOf(flow.serverId)) !== flow.generation) {
          return yield* failure("flow_cancelled", "That sign-in was cancelled before it finished.");
        }
        if (yield* isCancelled(flow.flowId)) {
          return yield* failure("flow_cancelled", "That sign-in was cancelled before it finished.");
        }
        const now = yield* nowMs;
        const record: McpOAuthRecord = {
          version: MCP_OAUTH_RECORD_VERSION,
          environmentId,
          serverId: flow.serverId,
          issuer: flow.issuer,
          resource: flow.resource,
          serverUrl: flow.serverUrl,
          redirectUri: flow.redirectUri,
          credentialGeneration: yield* randomToken(),
          clientInformation: {
            ...asRecord(flow.clientInformation),
            issuer: clientIssuerOf(flow.clientInformation) ?? flow.issuer,
          },
          ...(flow.metadata?.token_endpoint_auth_methods_supported === undefined
            ? {}
            : {
                tokenEndpointAuthMethods: [...flow.metadata.token_endpoint_auth_methods_supported],
              }),
          ...(flow.metadata === undefined
            ? {}
            : { authorizationServerMetadata: metadataOf(flow.metadata) }),
          tokens: {
            access_token: tokens.access_token,
            token_type: tokens.token_type,
            ...(tokens.expires_in === undefined ? {} : { expires_in: tokens.expires_in }),
            ...expiryFromTokens(tokens, now),
            ...(tokens.refresh_token === undefined ? {} : { refresh_token: tokens.refresh_token }),
            ...(tokens.scope === undefined ? {} : { scope: tokens.scope }),
            issuer: flow.issuer,
          },
          savedAt: now,
        };
        yield* keychain
          .write(record)
          .pipe(
            Effect.mapError(() =>
              failure(
                "keychain_write_failed",
                "The credential could not be saved to the keychain.",
              ),
            ),
          );
        yield* publish(flow.serverId);
        return { serverId: flow.serverId };
      }),
    );

  const complete: SharedMcpOAuthShape["complete"] = Effect.fn("SharedMcpOAuth.complete")(
    function* (input) {
      const flow = yield* claim(input.state);
      if (flow === undefined) {
        return yield* failure("state_invalid", "That sign-in is no longer active. Start again.");
      }
      yield* Ref.update(inflight, (flows) => new Set(flows).add(flow.flowId));
      const now = yield* nowMs;
      // The claimed flow is released on every exit, including a refused origin or an expired
      // callback, so a rejected callback cannot leave the flow looking in flight forever.
      return yield* Effect.gen(function* () {
        if (now > flow.expiresAtMs) {
          return yield* failure("flow_expired", "That sign-in took too long. Start again.");
        }
        if (mcpUpstreamRedirectUri(input.callbackOrigin) !== flow.redirectUri) {
          return yield* failure(
            "unsupported_callback_origin",
            "That sign-in came back to a different address. Start again.",
          );
        }
        const environmentId = yield* currentEnvironmentId;
        const exchanged = yield* Effect.tryPromise({
          try: () =>
            exchangeAuthorization(flow.issuer, {
              clientInformation: flow.clientInformation,
              authorizationCode: input.code,
              codeVerifier: flow.codeVerifier,
              redirectUri: flow.redirectUri,
              resource: flow.resource,
              ...(flow.metadata === undefined ? {} : { metadata: flow.metadata }),
              ...(fetchFn === undefined ? {} : { fetchFn }),
            }),
          catch: () =>
            failure("exchange_failed", "This server did not accept the sign-in. Start again."),
        });
        return yield* persist(flow, exchanged, environmentId);
      }).pipe(
        Effect.ensuring(
          Ref.update(inflight, (flows) => {
            const next = new Set(flows);
            next.delete(flow.flowId);
            return next;
          }),
        ),
      );
    },
  );

  const failPending: SharedMcpOAuthShape["failPending"] = Effect.fn("SharedMcpOAuth.failPending")(
    function* (input) {
      const flows = yield* Ref.get(pending);
      const found = flows.find((flow) => flow.state === input.state);
      if (found === undefined) return;
      yield* claim(input.state);
      yield* Effect.logDebug("Shared MCP sign-in was refused.", {
        serverId: found.serverId,
        reason: input.reason,
      });
    },
  );

  const cancel: SharedMcpOAuthShape["cancel"] = Effect.fn("SharedMcpOAuth.cancel")(
    function* (input) {
      const flows = yield* Ref.get(pending);
      const found = flows.find(
        (flow) => flow.serverId === input.serverId && flow.flowId === input.flowId,
      );
      const settled = yield* Ref.get(inflight);
      // Remember the id even when the callback was already claimed: the exchange it started must
      // not write a credential the person has just cancelled.
      yield* rememberCancelled(input.flowId);
      if (found === undefined) return settled.has(input.flowId);
      yield* Ref.set(
        pending,
        flows.filter((flow) => flow.flowId !== input.flowId),
      );
      return true;
    },
  );

  const revoke: SharedMcpOAuthShape["revoke"] = Effect.fn("SharedMcpOAuth.revoke")(
    function* (input) {
      const environmentId = yield* currentEnvironmentId;
      yield* withServerLock(
        input.serverId,
        Effect.gen(function* () {
          // Fence every exchange and refresh for this server, then drop its pending flows so a
          // callback arriving afterwards cannot write the credential back.
          yield* bumpGeneration(input.serverId);
          yield* Ref.update(pending, (flows) =>
            flows.filter((flow) => flow.serverId !== input.serverId),
          );
          yield* keychain
            .remove(environmentId, input.serverId)
            .pipe(
              Effect.mapError(() =>
                failure(
                  "keychain_delete_failed",
                  "The stored credential could not be removed from the keychain.",
                ),
              ),
            );
        }),
      );
      yield* publish(input.serverId);
      return yield* status({ serverId: input.serverId });
    },
  );

  const refreshRecord = Effect.fn("SharedMcpOAuth.refreshRecord")(function* (
    serverId: string,
    serverUrl: string,
    record: McpOAuthRecord,
  ) {
    const fence = yield* generationOf(serverId);
    const metadata =
      record.authorizationServerMetadata === undefined
        ? undefined
        : yield* asAuthorizationServerMetadata(record.authorizationServerMetadata);
    const tokens = yield* Effect.tryPromise({
      try: () =>
        refreshAuthorization(record.issuer, {
          clientInformation: asClientInformation(record.clientInformation),
          refreshToken: record.tokens.refresh_token ?? "",
          resource: record.resource,
          ...(metadata === undefined ? {} : { metadata }),
          ...(fetchFn === undefined ? {} : { fetchFn }),
        }),
      catch: () => failure("refresh_rejected", "The stored sign-in was rejected."),
    });
    if ((yield* generationOf(serverId)) !== fence) {
      return yield* failure("flow_cancelled", "That sign-in was cancelled while refreshing.");
    }
    if (record.serverUrl !== serverUrl) {
      return yield* failure("resource_mismatch", "The stored sign-in belongs to another server.");
    }
    const now = yield* nowMs;
    const next: McpOAuthRecord = {
      ...record,
      credentialGeneration: yield* randomToken(),
      tokens: {
        access_token: tokens.access_token,
        token_type: tokens.token_type,
        ...(tokens.expires_in === undefined ? {} : { expires_in: tokens.expires_in }),
        ...expiryFromTokens(tokens, now),
        // The SDK preserves the previous refresh token when the server does not rotate it.
        ...(tokens.refresh_token === undefined ? {} : { refresh_token: tokens.refresh_token }),
        ...(tokens.scope === undefined ? {} : { scope: tokens.scope }),
        issuer: record.issuer,
      },
      savedAt: now,
    };
    yield* keychain
      .write(next)
      .pipe(
        Effect.mapError(() =>
          failure("keychain_write_failed", "The refreshed credential could not be saved."),
        ),
      );
    yield* publish(serverId);
    return next;
  });

  const authorize: SharedMcpOAuthShape["authorize"] = Effect.fn("SharedMcpOAuth.authorize")(
    function* (input) {
      const server = yield* serverOf(input.serverId).pipe(Effect.orElseSucceed(() => undefined));
      // An absent or unreadable configuration is treated as fail-closed, never as anonymous.
      if (server === undefined) return { _tag: "unavailable", reason: "needs_sign_in" } as const;
      if (server.auth === undefined || server.transport !== "http") {
        return { _tag: "none" } as const;
      }
      const environmentId = yield* currentEnvironmentId;
      const outcome = yield* readBound(input.serverId, environmentId, {
        serverUrl: input.serverUrl,
      });
      const refused = unavailableFor(outcome);
      if (refused !== undefined) return refused;
      if (outcome._tag !== "record") {
        return { _tag: "unavailable", reason: "needs_sign_in" } as const;
      }

      return yield* withServerLock(
        input.serverId,
        Effect.gen(function* () {
          // Re-read inside the lock: a sign-out or refresh may have finished while this waited.
          const current = yield* readBound(input.serverId, environmentId, {
            serverUrl: input.serverUrl,
          });
          const reassessed = unavailableFor(current);
          if (reassessed !== undefined) return reassessed;
          if (current._tag !== "record") {
            return { _tag: "unavailable", reason: "needs_sign_in" } as const;
          }
          const record = current.record;
          const now = yield* nowMs;
          const expiresAt = expiryOf(record);
          if (expiresAt !== undefined && now + EXPIRY_SKEW_MS >= expiresAt) {
            if (record.tokens.refresh_token === undefined) {
              return { _tag: "unavailable", reason: "expired" } as const;
            }
            const refreshed = yield* refreshRecord(input.serverId, input.serverUrl, record).pipe(
              Effect.result,
            );
            if (refreshed._tag === "Failure") {
              return { _tag: "unavailable", reason: "needs_sign_in" } as const;
            }
            const next = refreshed.success;
            const refreshedExpiry = expiryOf(next);
            // The refresh took time; judge the new token against the clock after it, not before.
            const afterRefresh = yield* nowMs;
            // A token endpoint can answer with an already-dead lifetime; never grant a connection
            // on it, and never retry into a loop.
            if (refreshedExpiry !== undefined && afterRefresh + EXPIRY_SKEW_MS >= refreshedExpiry) {
              return { _tag: "unavailable", reason: "expired" } as const;
            }
            return {
              _tag: "bearer",
              headerValue: `${next.tokens.token_type || "Bearer"} ${next.tokens.access_token}`,
              credentialGeneration: next.credentialGeneration,
              expiresAtMs: refreshedExpiry ?? Number.MAX_SAFE_INTEGER,
            } as const;
          }
          return {
            _tag: "bearer",
            headerValue: `${record.tokens.token_type || "Bearer"} ${record.tokens.access_token}`,
            credentialGeneration: record.credentialGeneration,
            expiresAtMs: expiresAt ?? Number.MAX_SAFE_INTEGER,
          } as const;
        }),
      );
    },
  );

  return SharedMcpOAuth.of({
    status,
    start,
    complete,
    failPending,
    cancel,
    revoke,
    authorize,
    changes: Stream.fromQueue(bufferedChanges),
  });
});

export const layerWithOptions = (options: SharedMcpOAuthOptions = {}) =>
  Layer.effect(SharedMcpOAuth, make(options));

export const layer = Layer.effect(SharedMcpOAuth, make({}));
