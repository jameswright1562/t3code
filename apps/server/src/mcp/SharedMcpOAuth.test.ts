import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ServerSettingsError,
  type HarnessMcpServerConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as KeychainStore from "./oauth/KeychainStore.ts";
import * as SharedMcpOAuth from "./SharedMcpOAuth.ts";

const ENVIRONMENT_ID = EnvironmentId.make("env_upstream_oauth_test");
const SERVER_ID = "github";
const OTHER_SERVER_ID = "linear";
const SERVER_URL = "http://127.0.0.1:9999/mcp";
const ISSUER = "http://127.0.0.1:9999";
const REDIRECT_BASE = "http://127.0.0.1:3344";
const REDIRECT_URI = `${REDIRECT_BASE}/oauth/upstream/callback`;
const START_MS = Date.parse("2026-01-01T00:00:00.000Z");

const serverConfig = (overrides: Partial<HarnessMcpServerConfig> = {}): HarnessMcpServerConfig => ({
  name: "GitHub",
  enabled: true,
  transport: "http",
  url: SERVER_URL,
  command: "",
  args: [],
  cwd: "",
  providerInstanceIds: [],
  projectIds: [],
  allowedTools: ["search"],
  auth: { kind: "upstream-oauth" },
  ...overrides,
});

/** A promise pair a test drives by hand, so no test needs a sleep. */
const gate = () => {
  let release!: () => void;
  let enter!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    enter = resolve;
  });
  return { promise, started, enter, release };
};

interface FakeKeychain {
  readonly keychain: KeychainStore.McpOAuthKeychainShape;
  readonly records: Map<string, KeychainStore.McpOAuthRecord>;
  readonly writeCount: () => number;
  readonly removeCount: () => number;
}

/** In-memory keychain so no test reaches the real one. */
const fakeKeychain = (
  options: {
    readonly failWrite?: boolean;
    readonly failRemove?: boolean;
    readonly unsupported?: boolean;
    readonly seeds?: ReadonlyArray<KeychainStore.McpOAuthRecord>;
    /** When set, a write waits for the test to release it. */
    readonly writeGate?: ReturnType<typeof gate>;
  } = {},
): FakeKeychain => {
  const records = new Map<string, KeychainStore.McpOAuthRecord>();
  for (const seed of options.seeds ?? []) {
    records.set(`${seed.environmentId}:${seed.serverId}`, seed);
  }
  let writes = 0;
  let removes = 0;
  const unavailable = (reason: "unsupportedPlatform" | "writeFailed" | "deleteFailed") =>
    Effect.fail(
      new KeychainStore.KeychainFailure({ reason, message: `Keychain ${reason} in a test.` }),
    );
  const settleWrite = (record: KeychainStore.McpOAuthRecord) =>
    Effect.sync(() => {
      records.set(`${record.environmentId}:${record.serverId}`, record);
      writes += 1;
    });
  return {
    records,
    writeCount: () => writes,
    removeCount: () => removes,
    keychain: {
      read: (environmentId, serverId) =>
        options.unsupported === true
          ? unavailable("unsupportedPlatform")
          : Effect.sync(() => records.get(`${environmentId}:${serverId}`) ?? null),
      write: (record) => {
        if (options.unsupported === true) return unavailable("unsupportedPlatform");
        if (options.failWrite === true) return unavailable("writeFailed");
        if (options.writeGate === undefined) return settleWrite(record);
        return Effect.flatMap(
          Effect.sync(() => options.writeGate!.enter()),
          () =>
            Effect.flatMap(
              Effect.tryPromise({
                try: () => options.writeGate!.promise,
                catch: () =>
                  new KeychainStore.KeychainFailure({
                    reason: "writeFailed",
                    message: "The test gate failed.",
                  }),
              }),
              () => settleWrite(record),
            ),
        );
      },
      remove: (environmentId, serverId) => {
        if (options.failRemove === true) return unavailable("deleteFailed");
        return Effect.sync(() => {
          records.delete(`${environmentId}:${serverId}`);
          removes += 1;
        });
      },
    },
  };
};

interface FakeAuthorizationServer {
  readonly fetch: typeof fetch;
  readonly grants: ReadonlyArray<string>;
  readonly registrations: ReadonlyArray<string>;
}

/** A local stand-in for an authorization server, reached through an injected `fetch`. */
const makeAuthorizationServer = (
  options: {
    readonly resource?: string;
    readonly issuer?: string;
    readonly expiresIn?: number;
    readonly rotateRefresh?: boolean;
    readonly scopes?: ReadonlyArray<string>;
    /** When set, the token endpoint waits for the test to release it. */
    readonly tokenGate?: ReturnType<typeof gate>;
  } = {},
) => {
  const grants: string[] = [];
  const registrations: string[] = [];
  const issuer = options.issuer ?? ISSUER;
  const resource = options.resource ?? SERVER_URL;
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const method = (init?.method ?? "GET").toUpperCase();

    if (url.pathname.includes("oauth-protected-resource")) {
      return json({
        resource,
        authorization_servers: [issuer],
        scopes_supported: [...(options.scopes ?? ["mcp.read"])],
        bearer_methods_supported: ["header"],
      });
    }
    if (url.pathname.includes("oauth-authorization-server")) {
      return json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: [...(options.scopes ?? ["mcp.read"])],
      });
    }
    if (method === "POST" && url.pathname === "/register") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { redirect_uris?: string[] };
      registrations.push(...(body.redirect_uris ?? []));
      return json({ client_id: "client-abc", redirect_uris: body.redirect_uris ?? [] }, 201);
    }
    if (method === "POST" && url.pathname === "/token") {
      const params = new URLSearchParams(String(init?.body ?? ""));
      const grant = params.get("grant_type") ?? "unknown";
      grants.push(grant);
      if (options.tokenGate !== undefined) {
        options.tokenGate.enter();
        await options.tokenGate.promise;
      }
      if (grant === "refresh_token") {
        return json({
          access_token: "access-rotated",
          token_type: "Bearer",
          expires_in: options.expiresIn ?? 3600,
          ...(options.rotateRefresh === false ? {} : { refresh_token: "refresh-rotated" }),
        });
      }
      if (params.get("code") === undefined || params.get("code_verifier") === undefined) {
        return json({ error: "invalid_request" }, 400);
      }
      return json({
        access_token: "access-1",
        token_type: "Bearer",
        expires_in: options.expiresIn ?? 3600,
        refresh_token: "refresh-1",
        scope: "mcp.read",
      });
    }
    return json({ error: "not_found" }, 404);
  }) as typeof fetch;

  return { fetch: fetchFn, grants, registrations } satisfies FakeAuthorizationServer;
};

/** A credential already in the keychain, so a refresh test need not walk a whole sign-in. */
const storedRecord = (
  overrides: Partial<KeychainStore.McpOAuthRecord> = {},
): KeychainStore.McpOAuthRecord => ({
  version: 1,
  environmentId: ENVIRONMENT_ID,
  serverId: SERVER_ID,
  issuer: ISSUER,
  resource: SERVER_URL,
  serverUrl: SERVER_URL,
  redirectUri: REDIRECT_URI,
  credentialGeneration: "generation-1",
  clientInformation: { client_id: "client-abc", redirect_uris: [REDIRECT_URI] },
  tokens: {
    access_token: "access-1",
    token_type: "Bearer",
    expires_in: 3600,
    expiresAt: START_MS + 3_600_000,
    refresh_token: "refresh-1",
    issuer: ISSUER,
  },
  savedAt: START_MS,
  ...overrides,
});

interface Harness {
  readonly keychain: FakeKeychain;
  readonly server: FakeAuthorizationServer;
  readonly clock: { value: number };
  readonly run: <A, E>(
    body: (oauth: SharedMcpOAuth.SharedMcpOAuthShape) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | ServerSettingsError>;
}

const harness = (
  options: {
    readonly failWrite?: boolean;
    readonly failRemove?: boolean;
    readonly unsupported?: boolean;
    readonly seeds?: ReadonlyArray<KeychainStore.McpOAuthRecord>;
    readonly writeGate?: ReturnType<typeof gate>;
    readonly authorizationServer?: Parameters<typeof makeAuthorizationServer>[0];
    readonly servers?: Readonly<Record<string, HarnessMcpServerConfig>>;
  } = {},
): Harness => {
  const keychain = fakeKeychain({
    ...(options.failWrite === undefined ? {} : { failWrite: options.failWrite }),
    ...(options.failRemove === undefined ? {} : { failRemove: options.failRemove }),
    ...(options.unsupported === undefined ? {} : { unsupported: options.unsupported }),
    ...(options.seeds === undefined ? {} : { seeds: options.seeds }),
    ...(options.writeGate === undefined ? {} : { writeGate: options.writeGate }),
  });
  const server = makeAuthorizationServer(options.authorizationServer);
  const clock = { value: START_MS };
  const layer = SharedMcpOAuth.layerWithOptions({
    keychain: keychain.keychain,
    fetch: server.fetch,
    nowMs: Effect.sync(() => clock.value),
  }).pipe(
    Layer.provide(
      ServerSettings.layerTest({
        harnessMcpServers: options.servers ?? { [SERVER_ID]: serverConfig() },
      }),
    ),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(ENVIRONMENT_ID),
      }),
    ),
    Layer.provide(SecureRandom.layerWebCrypto),
  );
  return {
    keychain,
    server,
    clock,
    run: (body) =>
      Effect.gen(function* () {
        return yield* body(yield* SharedMcpOAuth.SharedMcpOAuth);
      }).pipe(Effect.provide(layer)),
  };
};

/** Starts a flow and returns its id and the state the callback will carry. */
const startFlow = (oauth: SharedMcpOAuth.SharedMcpOAuthShape) =>
  Effect.gen(function* () {
    const started = yield* oauth.start({ serverId: SERVER_ID, redirectBaseUrl: REDIRECT_BASE });
    const state = new URL(started.authorizationUrl).searchParams.get("state");
    if (state === null) throw new Error("startAuthorization did not set state");
    return { ...started, state };
  });

const signIn = (oauth: SharedMcpOAuth.SharedMcpOAuthShape) =>
  Effect.gen(function* () {
    const started = yield* startFlow(oauth);
    yield* oauth.complete({ state: started.state, code: "code-1", callbackOrigin: REDIRECT_BASE });
    return started;
  });

it.effect("reports not_configured for a server without upstream sign-in", () => {
  const test = harness({ servers: {} });
  return test.run((oauth) =>
    Effect.gen(function* () {
      const status = yield* oauth.status({ serverId: SERVER_ID });
      expect(status.state).toBe("not_configured");
      const authorization = yield* oauth.authorize({
        serverId: SERVER_ID,
        serverUrl: SERVER_URL,
      });
      // An unknown server is fail-closed, never an anonymous call.
      expect(authorization._tag).toBe("unavailable");
    }),
  );
});

it.effect("builds a PKCE authorization URL bound to the selected origin", () => {
  const test = harness();
  return test.run((oauth) =>
    Effect.gen(function* () {
      const started = yield* startFlow(oauth);
      const url = new URL(started.authorizationUrl);
      expect(url.searchParams.get("response_type")).toBe("code");
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      expect(url.searchParams.get("code_challenge")?.length).toBe(43);
      expect(url.searchParams.get("state")).toBe(started.state);
      expect(url.searchParams.get("redirect_uri")).toBe(REDIRECT_URI);
      expect(url.searchParams.get("resource")).toBe(SERVER_URL);
      // Only the one scope T3 needs, and only when the server advertises it.
      expect(url.searchParams.get("scope")).toBeNull();
      expect(started.authorizationUrl).not.toContain("access-1");
      expect(started.authorizationUrl).not.toContain("refresh-1");
    }),
  );
});

it.effect("refuses a redirect base a browser could not reach", () => {
  const test = harness();
  return test.run((oauth) =>
    Effect.gen(function* () {
      const failure = yield* oauth
        .start({ serverId: SERVER_ID, redirectBaseUrl: "http://mcp.example.com" })
        .pipe(Effect.result);
      expect(failure._tag).toBe("Failure");
      if (failure._tag === "Failure") {
        expect(failure.failure.reason).toBe("unsupported_callback_origin");
      }
      expect(test.keychain.writeCount()).toBe(0);
    }),
  );
});

it.effect("stores the credential and reports a signed-in server without leaking tokens", () => {
  const test = harness();
  return test.run((oauth) =>
    Effect.gen(function* () {
      yield* signIn(oauth);
      const status = yield* oauth.status({ serverId: SERVER_ID });
      expect(status.state).toBe("signed_in");
      expect(status.issuer).toBe(ISSUER);
      expect(status.resource).toBe(SERVER_URL);
      expect(status.hasRefreshToken).toBe(true);
      expect(JSON.stringify(status)).not.toContain("access-1");
      expect(JSON.stringify(status)).not.toContain("refresh-1");
      const record = test.keychain.records.get(`${ENVIRONMENT_ID}:${SERVER_ID}`);
      expect(record?.issuer).toBe(ISSUER);
      expect(record?.resource).toBe(SERVER_URL);
      expect(record?.redirectUri).toBe(REDIRECT_URI);
      expect(record?.clientInformation.issuer).toBe(ISSUER);
      expect(record?.tokens.issuer).toBe(ISSUER);
    }),
  );
});

it.effect("refuses a callback that arrives at another origin", () => {
  const test = harness();
  return test.run((oauth) =>
    Effect.gen(function* () {
      const started = yield* startFlow(oauth);
      const failure = yield* oauth
        .complete({ state: started.state, code: "code-1", callbackOrigin: "http://127.0.0.1:9998" })
        .pipe(Effect.result);
      expect(failure._tag).toBe("Failure");
      if (failure._tag === "Failure") {
        expect(failure.failure.reason).toBe("unsupported_callback_origin");
      }
      expect(test.keychain.writeCount()).toBe(0);
    }),
  );
});

it.effect("claims a callback once so a replay cannot write twice", () => {
  const test = harness();
  return test.run((oauth) =>
    Effect.gen(function* () {
      const started = yield* signIn(oauth);
      const replay = yield* oauth
        .complete({ state: started.state, code: "code-1", callbackOrigin: REDIRECT_BASE })
        .pipe(Effect.result);
      expect(replay._tag).toBe("Failure");
      if (replay._tag === "Failure") expect(replay.failure.reason).toBe("state_invalid");
      expect(test.keychain.writeCount()).toBe(1);
    }),
  );
});

it.effect("expires a flow that was left open", () => {
  const test = harness();
  return test.run((oauth) =>
    Effect.gen(function* () {
      const started = yield* startFlow(oauth);
      test.clock.value = START_MS + 11 * 60_000;
      const failure = yield* oauth
        .complete({ state: started.state, code: "code-1", callbackOrigin: REDIRECT_BASE })
        .pipe(Effect.result);
      expect(failure._tag).toBe("Failure");
      if (failure._tag === "Failure") expect(failure.failure.reason).toBe("flow_expired");
      expect(test.keychain.writeCount()).toBe(0);
    }),
  );
});

it.effect("cancelling a flow stops its callback from completing", () => {
  const test = harness();
  return test.run((oauth) =>
    Effect.gen(function* () {
      const started = yield* startFlow(oauth);
      const cancelled = yield* oauth.cancel({ serverId: SERVER_ID, flowId: started.flowId });
      expect(cancelled).toBe(true);
      const failure = yield* oauth
        .complete({ state: started.state, code: "code-1", callbackOrigin: REDIRECT_BASE })
        .pipe(Effect.result);
      expect(failure._tag).toBe("Failure");
      expect(test.keychain.writeCount()).toBe(0);
    }),
  );
});

it.effect("keeps the expiry fixed instead of moving it on every read", () => {
  const test = harness({ seeds: [storedRecord()] });
  return test.run((oauth) =>
    Effect.gen(function* () {
      // One second past the stored absolute expiry: the token must not look fresh again.
      test.clock.value = START_MS + 3_601_000;
      const expired = yield* oauth.status({ serverId: SERVER_ID });
      expect(expired.state).toBe("expired");

      const authorization = yield* oauth.authorize({
        serverId: SERVER_ID,
        serverUrl: SERVER_URL,
      });
      expect(authorization._tag).toBe("bearer");
      if (authorization._tag === "bearer") {
        expect(authorization.headerValue).toContain("access-rotated");
        expect(authorization.expiresAtMs).toBe(START_MS + 3_601_000 + 3_600_000);
      }
      expect(test.server.grants.filter((grant) => grant === "refresh_token")).toHaveLength(1);

      // The new expiry is stored, so a second call does not refresh again.
      const after = yield* oauth.status({ serverId: SERVER_ID });
      expect(after.state).toBe("signed_in");
      yield* oauth.authorize({ serverId: SERVER_ID, serverUrl: SERVER_URL });
      expect(test.server.grants.filter((grant) => grant === "refresh_token")).toHaveLength(1);
    }),
  );
});

it.effect("refreshes once when concurrent calls see the same expired token", () => {
  const test = harness({ seeds: [storedRecord()] });
  return test.run((oauth) =>
    Effect.gen(function* () {
      test.clock.value = START_MS + 3_601_000;
      const results = yield* Effect.all(
        [
          oauth.authorize({ serverId: SERVER_ID, serverUrl: SERVER_URL }),
          oauth.authorize({ serverId: SERVER_ID, serverUrl: SERVER_URL }),
        ],
        { concurrency: "unbounded" },
      );
      for (const result of results) expect(result._tag).toBe("bearer");
      expect(test.server.grants.filter((grant) => grant === "refresh_token")).toHaveLength(1);
      const record = test.keychain.records.get(`${ENVIRONMENT_ID}:${SERVER_ID}`);
      expect(record?.credentialGeneration).not.toBe("generation-1");
      expect(record?.tokens.refresh_token).toBe("refresh-rotated");
    }),
  );
});

it.effect("keeps the previous refresh token when the server does not rotate it", () => {
  const test = harness({
    seeds: [storedRecord()],
    authorizationServer: { rotateRefresh: false },
  });
  return test.run((oauth) =>
    Effect.gen(function* () {
      test.clock.value = START_MS + 3_601_000;
      yield* oauth.authorize({ serverId: SERVER_ID, serverUrl: SERVER_URL });
      expect(
        test.keychain.records.get(`${ENVIRONMENT_ID}:${SERVER_ID}`)?.tokens.refresh_token,
      ).toBe("refresh-1");
    }),
  );
});

it.effect("fails closed when the server has no credential", () => {
  const test = harness();
  return test.run((oauth) =>
    Effect.gen(function* () {
      const authorization = yield* oauth.authorize({
        serverId: SERVER_ID,
        serverUrl: SERVER_URL,
      });
      expect(authorization).toEqual({ _tag: "unavailable", reason: "needs_sign_in" });
    }),
  );
});

it.effect("ignores a credential written for another server", () => {
  const test = harness({
    seeds: [storedRecord({ serverUrl: "http://127.0.0.1:9999/other" })],
  });
  return test.run((oauth) =>
    Effect.gen(function* () {
      expect((yield* oauth.status({ serverId: SERVER_ID })).state).toBe("needs_sign_in");
      expect(yield* oauth.authorize({ serverId: SERVER_ID, serverUrl: SERVER_URL })).toEqual({
        _tag: "unavailable",
        reason: "needs_sign_in",
      });
    }),
  );
});

it.effect("ignores a credential written for another environment or server", () => {
  const test = harness({
    seeds: [storedRecord({ environmentId: EnvironmentId.make("env_other") })],
  });
  return test.run((oauth) =>
    Effect.gen(function* () {
      expect((yield* oauth.status({ serverId: SERVER_ID })).state).toBe("needs_sign_in");
    }),
  );
});

it.effect("ignores a credential whose token issuer does not match its record", () => {
  const test = harness({
    seeds: [
      storedRecord({
        tokens: {
          access_token: "access-1",
          token_type: "Bearer",
          expires_in: 3600,
          expiresAt: START_MS + 3_600_000,
          refresh_token: "refresh-1",
          issuer: "http://127.0.0.1:9997",
        },
      }),
    ],
  });
  return test.run((oauth) =>
    Effect.gen(function* () {
      expect((yield* oauth.status({ serverId: SERVER_ID })).state).toBe("needs_sign_in");
      expect(test.server.grants).toHaveLength(0);
    }),
  );
});

it.effect("fails closed when the keychain cannot store the credential", () => {
  const test = harness({ failWrite: true });
  return test.run((oauth) =>
    Effect.gen(function* () {
      const started = yield* startFlow(oauth);
      const failure = yield* oauth
        .complete({ state: started.state, code: "code-1", callbackOrigin: REDIRECT_BASE })
        .pipe(Effect.result);
      expect(failure._tag).toBe("Failure");
      if (failure._tag === "Failure") {
        expect(failure.failure.reason).toBe("keychain_write_failed");
        expect(failure.failure.message).not.toContain("access-1");
        expect(failure.failure.message).not.toContain("refresh-1");
      }
      expect((yield* oauth.status({ serverId: SERVER_ID })).state).toBe("needs_sign_in");
    }),
  );
});

it.effect("reports an unsupported keychain platform instead of signing in", () => {
  const test = harness({ unsupported: true });
  return test.run((oauth) =>
    Effect.gen(function* () {
      expect((yield* oauth.status({ serverId: SERVER_ID })).state).toBe("unsupported_platform");
      expect(yield* oauth.authorize({ serverId: SERVER_ID, serverUrl: SERVER_URL })).toEqual({
        _tag: "unavailable",
        reason: "unsupported_platform",
      });
    }),
  );
});

it.effect("signs out by removing the credential", () => {
  const test = harness({ seeds: [storedRecord()] });
  return test.run((oauth) =>
    Effect.gen(function* () {
      const status = yield* oauth.revoke({ serverId: SERVER_ID });
      expect(status.state).toBe("needs_sign_in");
      expect(test.keychain.records.size).toBe(0);
      expect(yield* oauth.authorize({ serverId: SERVER_ID, serverUrl: SERVER_URL })).toEqual({
        _tag: "unavailable",
        reason: "needs_sign_in",
      });
    }),
  );
});

it.effect("reports a failed keychain delete instead of pretending to sign out", () => {
  const test = harness({ seeds: [storedRecord()], failRemove: true });
  return test.run((oauth) =>
    Effect.gen(function* () {
      const failure = yield* oauth.revoke({ serverId: SERVER_ID }).pipe(Effect.result);
      expect(failure._tag).toBe("Failure");
      if (failure._tag === "Failure") {
        expect(failure.failure.reason).toBe("keychain_delete_failed");
      }
      // The credential is still there, so the reported state must still say signed in.
      expect(test.keychain.records.size).toBe(1);
      expect((yield* oauth.status({ serverId: SERVER_ID })).state).toBe("signed_in");
    }),
  );
});

it.effect("signs out only after an in-flight write finishes, leaving nothing behind", () => {
  const writeGate = gate();
  const test = harness({ writeGate });
  return test.run((oauth) =>
    Effect.gen(function* () {
      const flow = yield* startFlow(oauth);
      const completing = yield* Effect.forkChild(
        oauth
          .complete({ state: flow.state, code: "code-1", callbackOrigin: REDIRECT_BASE })
          .pipe(Effect.result),
      );
      // The exchange is done and the write is waiting for its permit; sign out now.
      yield* Effect.promise(() => writeGate.started);
      const revoking = yield* Effect.forkChild(
        oauth.revoke({ serverId: SERVER_ID }).pipe(Effect.result),
      );
      writeGate.release();
      const completed = yield* Fiber.join(completing);
      expect(completed._tag).toBe("Success");
      yield* Fiber.join(revoking);
      expect(test.keychain.records.size).toBe(0);
      expect((yield* oauth.status({ serverId: SERVER_ID })).state).toBe("needs_sign_in");
    }),
  );
});

it.effect("judges a refreshed token against the clock after the refresh", () => {
  const tokenGate = gate();
  const test = harness({
    authorizationServer: { expiresIn: 0, tokenGate },
    seeds: [
      storedRecord({
        tokens: {
          access_token: "access-1",
          token_type: "Bearer",
          expires_in: 0,
          refresh_token: "refresh-1",
          issuer: ISSUER,
        },
      }),
    ],
  });
  return test.run((oauth) =>
    Effect.gen(function* () {
      const refreshing = yield* Effect.forkChild(
        oauth.authorize({ serverId: SERVER_ID, serverUrl: SERVER_URL }),
      );
      yield* Effect.promise(() => tokenGate.started);
      // A slow token endpoint: the clock passes the skew while the refresh is still in flight, so
      // the pre-network clock would wrongly accept the dead token it returns.
      test.clock.value += 61_000;
      tokenGate.release();
      const grant = yield* Fiber.join(refreshing);
      expect(grant).toEqual({ _tag: "unavailable", reason: "expired" });
      expect(test.server.grants).toEqual(["refresh_token"]);
    }),
  );
});

it.effect("delivers a credential change published before anyone listens", () => {
  const test = harness({ seeds: [storedRecord()] });
  return test.run((oauth) =>
    Effect.gen(function* () {
      // Signing out publishes while no subscriber exists yet; the change must still be delivered.
      yield* oauth.revoke({ serverId: SERVER_ID });
      const collected = yield* oauth.changes.pipe(Stream.take(1), Stream.runCollect);
      expect([...collected]).toEqual([{ serverId: SERVER_ID, revision: 1 }]);
    }),
  );
});

it.effect("cancelling a claimed exchange stops it writing the credential", () => {
  const tokenGate = gate();
  const test = harness({ authorizationServer: { tokenGate } });
  return test.run((oauth) =>
    Effect.gen(function* () {
      const flow = yield* startFlow(oauth);
      const completing = yield* Effect.forkChild(
        oauth
          .complete({ state: flow.state, code: "code-1", callbackOrigin: REDIRECT_BASE })
          .pipe(Effect.result),
      );
      // The callback has been claimed; cancelling must still win.
      yield* Effect.promise(() => tokenGate.started);
      expect(yield* oauth.cancel({ serverId: SERVER_ID, flowId: flow.flowId })).toBe(true);
      tokenGate.release();
      const completed = yield* Fiber.join(completing);
      expect(completed._tag).toBe("Failure");
      if (completed._tag === "Failure") {
        expect(completed.failure.reason).toBe("flow_cancelled");
      }
      expect(test.keychain.writeCount()).toBe(0);
      expect(test.keychain.records.size).toBe(0);
    }),
  );
});

it.effect("signing out of one server leaves another server's credential alone", () => {
  const test = harness({
    servers: {
      [SERVER_ID]: serverConfig(),
      [OTHER_SERVER_ID]: serverConfig({ name: "Linear" }),
    },
    seeds: [
      storedRecord(),
      storedRecord({ serverId: OTHER_SERVER_ID, credentialGeneration: "generation-other" }),
    ],
  });
  return test.run((oauth) =>
    Effect.gen(function* () {
      yield* oauth.revoke({ serverId: SERVER_ID });
      expect(test.keychain.records.size).toBe(1);
      expect((yield* oauth.status({ serverId: OTHER_SERVER_ID })).state).toBe("signed_in");
    }),
  );
});

it.effect("registers again when the destination origin changed", () => {
  const test = harness({ seeds: [storedRecord()] });
  const newBase = "http://127.0.0.1:3355";
  return test.run((oauth) =>
    Effect.gen(function* () {
      const started = yield* oauth.start({
        serverId: SERVER_ID,
        redirectBaseUrl: newBase,
      });
      const url = new URL(started.authorizationUrl);
      expect(url.searchParams.get("redirect_uri")).toBe(`${newBase}/oauth/upstream/callback`);
      expect(test.server.registrations).toEqual([`${newBase}/oauth/upstream/callback`]);
    }),
  );
});

it.effect("asks for offline access only when the server advertises it", () => {
  const test = harness({ authorizationServer: { scopes: ["mcp.read", "offline_access"] } });
  return test.run((oauth) =>
    Effect.gen(function* () {
      const started = yield* oauth.start({ serverId: SERVER_ID, redirectBaseUrl: REDIRECT_BASE });
      const url = new URL(started.authorizationUrl);
      expect(url.searchParams.get("scope")).toBe("offline_access");
      expect(url.searchParams.get("prompt")).toBe("consent");
    }),
  );
});

it.effect("registers a fresh client when the authorization server moved", () => {
  // Same server and redirect, different issuer: the old client secret must not be presented.
  const test = harness({ seeds: [storedRecord({ issuer: "http://127.0.0.1:9998" })] });
  return test.run((oauth) =>
    Effect.gen(function* () {
      yield* signIn(oauth);
      expect(test.server.registrations).toEqual([REDIRECT_URI]);
      const status = yield* oauth.status({ serverId: SERVER_ID });
      expect(status.state).toBe("signed_in");
      expect(status.issuer).toBe(ISSUER);
    }),
  );
});

it.effect("releases a refused callback so it is not left in flight", () => {
  const test = harness();
  return test.run((oauth) =>
    Effect.gen(function* () {
      const started = yield* oauth.start({ serverId: SERVER_ID, redirectBaseUrl: REDIRECT_BASE });
      const state = new URL(started.authorizationUrl).searchParams.get("state");
      expect(state).not.toBeNull();

      const refused = yield* oauth
        .complete({ state: state ?? "", code: "code-1", callbackOrigin: "http://127.0.0.1:9998" })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("unsupported_callback_origin");

      // A flow still marked in flight would report itself as cancellable.
      const cancelled = yield* oauth.cancel({ serverId: SERVER_ID, flowId: started.flowId });
      expect(cancelled).toBe(false);
      expect(test.keychain.writeCount()).toBe(0);
    }),
  );
});

it.effect("treats a malformed stored expiry as expired", () => {
  const test = harness({
    seeds: [
      storedRecord({
        tokens: {
          access_token: "access-1",
          token_type: "Bearer",
          expiresAt: Number.NaN,
          refresh_token: "refresh-1",
          issuer: ISSUER,
        },
      }),
    ],
  });
  return test.run((oauth) =>
    Effect.gen(function* () {
      const status = yield* oauth.status({ serverId: SERVER_ID });
      expect(status.state).toBe("expired");
      expect(status.expiresAt).toBeUndefined();

      const grant = yield* oauth.authorize({ serverId: SERVER_ID, serverUrl: SERVER_URL });
      expect(grant._tag).toBe("bearer");
      expect(test.server.grants).toEqual(["refresh_token"]);
    }),
  );
});

it.effect("treats a malformed token expiry as already expired", () => {
  const test = harness({
    authorizationServer: { expiresIn: Number.NaN },
    servers: { [SERVER_ID]: serverConfig() },
  });
  return test.run((oauth) =>
    Effect.gen(function* () {
      yield* signIn(oauth);
      const status = yield* oauth.status({ serverId: SERVER_ID });
      expect(status.state).toBe("expired");
      expect(status.expiresAt).toBeUndefined();
    }),
  );
});

const refusesDeadRefresh = (expiresIn: number) => () => {
  const test = harness({
    authorizationServer: { expiresIn },
    servers: { [SERVER_ID]: serverConfig() },
  });
  return test.run((oauth) =>
    Effect.gen(function* () {
      yield* signIn(oauth);
      // The token endpoint answered with a dead lifetime; a refresh cannot make it usable.
      const grant = yield* oauth.authorize({ serverId: SERVER_ID, serverUrl: SERVER_URL });
      expect(grant).toEqual({ _tag: "unavailable", reason: "expired" });
      // Exactly one refresh attempt, never a retry loop.
      expect(test.server.grants).toEqual(["authorization_code", "refresh_token"]);
      const status = yield* oauth.status({ serverId: SERVER_ID });
      expect(status.state).toBe("expired");
    }),
  );
};

it.effect("refuses outbound access when a refreshed token lives 0 seconds", refusesDeadRefresh(0));
it.effect(
  "refuses outbound access when a refreshed token lives -60 seconds",
  refusesDeadRefresh(-60),
);

it.effect("refuses the native keychain off macOS without loading it", () => {
  const keychain = KeychainStore.makeMcpOAuthKeychain(
    KeychainStore.keychainBackendForPlatform("linux"),
  );
  return Effect.gen(function* () {
    const read = yield* keychain.read("env_test", SERVER_ID).pipe(Effect.flip);
    expect(read.reason).toBe("unsupportedPlatform");
    const write = yield* keychain.write(storedRecord()).pipe(Effect.flip);
    expect(write.reason).toBe("unsupportedPlatform");
  });
});

it.effect("refuses a stored lifetime that cannot outlive the moment it was written", () => {
  const test = harness({
    authorizationServer: { expiresIn: 0 },
    seeds: [
      storedRecord({
        tokens: {
          access_token: "access-1",
          token_type: "Bearer",
          expires_in: 0,
          refresh_token: "refresh-1",
          issuer: ISSUER,
        },
      }),
    ],
  });
  return test.run((oauth) =>
    Effect.gen(function* () {
      expect((yield* oauth.status({ serverId: SERVER_ID })).state).toBe("expired");
      const grant = yield* oauth.authorize({ serverId: SERVER_ID, serverUrl: SERVER_URL });
      expect(grant).toEqual({ _tag: "unavailable", reason: "expired" });
      expect(test.server.grants).toEqual(["refresh_token"]);
    }),
  );
});
