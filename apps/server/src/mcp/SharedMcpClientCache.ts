// @effect-diagnostics-next-line nodeBuiltinImport:off -- stable sha256 cache identity, not an Effect-managed resource
import * as NodeCrypto from "node:crypto";
import type { HarnessMcpServerConfig } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { validateHarnessMcpServer } from "@t3tools/shared/harnessMcp";

import * as ServerSettings from "../serverSettings.ts";
import * as SharedMcpConnector from "./SharedMcpConnector.ts";
import * as SharedMcpOAuth from "./SharedMcpOAuth.ts";
import type { SharedMcpFailure } from "./SharedMcpFailure.ts";

/** Idle connections close after this long without a call, or on shutdown. */
export const IDLE_TTL_MS = 5 * 60_000;

const sha256 = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

/**
 * The configured server alone: no per-thread cwd and no credential identity. The auth kind is
 * included, because turning sign-in on or off changes which credential the connection may use.
 */
export const configuredServerDigest = (serverId: string, server: HarnessMcpServerConfig) =>
  sha256(
    JSON.stringify([
      serverId,
      server.transport,
      server.url,
      server.command,
      [...server.args],
      server.cwd,
      server.auth?.kind ?? "none",
    ]),
  );

/** Exact config and credential identity, never just a server id. */
export const sharedMcpCacheKey = (target: SharedMcpConnector.SharedMcpTarget): string =>
  sha256(
    JSON.stringify([
      target.serverId,
      target.transport,
      target.url,
      target.command,
      [...target.args],
      target.cwd,
      target.credentialIdentity,
    ]),
  );

interface Entry {
  readonly key: string;
  readonly serverId: string;
  readonly configuredDigest: string;
  readonly scope: Scope.Closeable;
  readonly upstream: SharedMcpConnector.SharedMcpUpstream;
  readonly lastUsedAt: number;
  readonly inFlight: number;
  readonly retired: boolean;
}

export class SharedMcpClientCache extends Context.Service<
  SharedMcpClientCache,
  {
    /**
     * Runs `use` against one live connection. The entry stays open until it is
     * idle, retired, or the server layer shuts down.
     */
    readonly withUpstream: <A, E>(
      target: SharedMcpConnector.SharedMcpTarget,
      configuredDigest: string,
      use: (upstream: SharedMcpConnector.SharedMcpUpstream) => Effect.Effect<A, E>,
    ) => Effect.Effect<A, E | SharedMcpFailure>;
  }
>()("t3/mcp/SharedMcpClientCache") {}

const make = Effect.fn("SharedMcpClientCache.make")(function* () {
  const connector = yield* SharedMcpConnector.SharedMcpConnector;
  const settings = yield* ServerSettings.ServerSettingsService;
  const oauth = yield* SharedMcpOAuth.SharedMcpOAuth;
  const entries = yield* Ref.make<ReadonlyMap<string, Entry>>(new Map());
  const lock = yield* Semaphore.make(1);

  const close = Effect.fn("SharedMcpClientCache.close")(function* (entry: Entry) {
    yield* Ref.update(entries, (current) => {
      if (current.get(entry.key) !== entry) return current;
      const next = new Map(current);
      next.delete(entry.key);
      return next;
    });
    yield* Scope.close(entry.scope, Exit.void);
  });

  const update = (key: string, change: (entry: Entry) => Entry) =>
    Ref.update(entries, (current) => {
      const entry = current.get(key);
      if (entry === undefined) return current;
      const next = new Map(current);
      next.set(key, change(entry));
      return next;
    });

  const retireWhere = Effect.fn("SharedMcpClientCache.retireWhere")(
    function* (current: {
      readonly harnessMcpServers: Readonly<Record<string, HarnessMcpServerConfig>>;
    }) {
      const now = yield* Clock.currentTimeMillis;
      const live = new Map<string, Entry>();
      const retiring: Array<Entry> = [];
      for (const entry of (yield* Ref.get(entries)).values()) {
        const server = current.harnessMcpServers[entry.serverId];
        const configured =
          server !== undefined &&
          server.enabled &&
          validateHarnessMcpServer(entry.serverId, server) === null
            ? configuredServerDigest(entry.serverId, server)
            : undefined;
        if (configured !== entry.configuredDigest) {
          const retired = { ...entry, retired: true, lastUsedAt: now };
          live.set(entry.key, retired);
          if (retired.inFlight === 0) retiring.push(retired);
        } else {
          live.set(entry.key, entry);
        }
      }
      yield* Ref.set(entries, live);
      yield* Effect.forEach(retiring, close, { discard: true });
    },
    (effect) => effect.pipe(lock.withPermits(1)),
  );

  const sweep = Effect.fn("SharedMcpClientCache.sweep")(
    function* () {
      const now = yield* Clock.currentTimeMillis;
      const expired = [...(yield* Ref.get(entries)).values()].filter(
        (entry) => entry.inFlight === 0 && now - entry.lastUsedAt >= IDLE_TTL_MS,
      );
      yield* Effect.forEach(expired, close, { discard: true });
    },
    (effect) => effect.pipe(lock.withPermits(1)),
  );

  /**
   * A rotated or revoked credential retires every connection for that server. In-flight calls keep
   * their client until they finish, so a retirement never closes a connection under a caller.
   */
  const retireServer = Effect.fn("SharedMcpClientCache.retireServer")(
    function* (serverId: string) {
      const now = yield* Clock.currentTimeMillis;
      const live = new Map<string, Entry>();
      const retiring: Array<Entry> = [];
      for (const entry of (yield* Ref.get(entries)).values()) {
        if (entry.serverId !== serverId) {
          live.set(entry.key, entry);
          continue;
        }
        const retired = { ...entry, retired: true, lastUsedAt: now };
        live.set(entry.key, retired);
        if (retired.inFlight === 0) retiring.push(retired);
      }
      yield* Ref.set(entries, live);
      yield* Effect.forEach(retiring, close, { discard: true });
    },
    (effect) => effect.pipe(lock.withPermits(1)),
  );

  // The service buffers its changes from construction, so a rotation published during startup is
  // still delivered to this drain instead of being lost.
  yield* oauth.changes.pipe(
    Stream.runForEach((change) => retireServer(change.serverId)),
    Effect.forkScoped,
  );

  const changes = yield* settings.subscribeChanges;
  yield* changes.pipe(
    Stream.runForEach((current) => retireWhere(current)),
    Effect.forkScoped,
  );
  yield* Effect.sleep(IDLE_TTL_MS).pipe(Effect.andThen(sweep), Effect.forever, Effect.forkScoped);

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const all = [...(yield* Ref.get(entries)).values()];
      yield* Ref.set(entries, new Map());
      yield* Effect.forEach(all, (entry) => Scope.close(entry.scope, Exit.void), { discard: true });
    }).pipe(lock.withPermits(1)),
  );

  const acquire = Effect.fn("SharedMcpClientCache.acquire")(
    function* (target: SharedMcpConnector.SharedMcpTarget, configuredDigest: string) {
      const key = sharedMcpCacheKey(target);
      const now = yield* Clock.currentTimeMillis;
      const existing = (yield* Ref.get(entries)).get(key);
      if (existing !== undefined) {
        // A retired entry under this key is the same effective config, so reuse it.
        const touched = {
          ...existing,
          retired: false,
          inFlight: existing.inFlight + 1,
          lastUsedAt: now,
        };
        yield* update(key, () => touched);
        return touched;
      }

      const scope = yield* Scope.make();
      const upstream = yield* connector.connect(target).pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) ? Effect.void : Scope.close(scope, Exit.void),
        ),
      );
      const created: Entry = {
        key,
        serverId: target.serverId,
        configuredDigest,
        scope,
        upstream,
        lastUsedAt: now,
        inFlight: 1,
        retired: false,
      };
      yield* Ref.update(entries, (map) => {
        const next = new Map(map);
        next.set(key, created);
        return next;
      });
      return created;
    },
    (effect) => effect.pipe(lock.withPermits(1)),
  );

  const release = Effect.fn("SharedMcpClientCache.release")(
    function* (entry: Entry) {
      const now = yield* Clock.currentTimeMillis;
      const current = (yield* Ref.get(entries)).get(entry.key);
      if (current === undefined) return;
      const inFlight = Math.max(0, current.inFlight - 1);
      const idleExpired = now - current.lastUsedAt >= IDLE_TTL_MS;
      if ((current.retired || idleExpired) && inFlight === 0) {
        yield* close(current);
        return;
      }
      yield* update(entry.key, (live) => ({ ...live, inFlight, lastUsedAt: now }));
    },
    (effect) => effect.pipe(lock.withPermits(1)),
  );

  return SharedMcpClientCache.of({
    // Generic <A, E> cannot be expressed through Effect.fn's builder shape.
    // @effect-diagnostics-next-line effectFnOpportunity:off -- caller-typed result and error
    withUpstream: (target, configuredDigest, use) =>
      Effect.acquireUseRelease(
        acquire(target, configuredDigest),
        (entry) => use(entry.upstream),
        (entry) => release(entry),
      ),
  });
});

export const layer = Layer.effect(SharedMcpClientCache, make());
