import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  type HarnessMcpServerConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { McpSchema } from "effect/ai";

import * as ServerSettingsService from "../serverSettings.ts";
import * as SharedMcpClientCache from "./SharedMcpClientCache.ts";
import * as SharedMcpConnector from "./SharedMcpConnector.ts";
import * as SharedMcpFailure from "./SharedMcpFailure.ts";
import * as SharedMcpOAuth from "./SharedMcpOAuth.ts";

const SERVER_ID = "github";
const SERVER_URL = "https://mcp.example.org/mcp";

const server = (overrides: Partial<HarnessMcpServerConfig> = {}): HarnessMcpServerConfig => ({
  name: "GitHub",
  enabled: true,
  transport: "http",
  url: SERVER_URL,
  command: "",
  args: [],
  cwd: "",
  providerInstanceIds: [ProviderInstanceId.make("codex"), ProviderInstanceId.make("claudeAgent")],
  projectIds: [],
  allowedTools: ["search"],
  ...overrides,
});

const target = (credentialIdentity: string): SharedMcpConnector.SharedMcpTarget => ({
  serverId: SERVER_ID,
  transport: "http",
  url: SERVER_URL,
  command: "",
  args: [],
  cwd: "",
  credentialIdentity,
});

const fakeConnector = (input: { readonly closed?: Deferred.Deferred<void> } = {}) => {
  const opened: Array<{ closed: boolean }> = [];
  const closedIndexes: Array<number> = [];
  return {
    opened,
    closedIndexes,
    layer: Layer.succeed(
      SharedMcpConnector.SharedMcpConnector,
      SharedMcpConnector.SharedMcpConnector.of({
        connect: () =>
          Effect.acquireRelease(
            Effect.sync(() => {
              const record = { closed: false };
              opened.push(record);
              return { record, index: opened.length - 1 };
            }),
            (opened) =>
              Effect.sync(() => {
                opened.record.closed = true;
                closedIndexes.push(opened.index);
              }).pipe(
                Effect.andThen(
                  input.closed === undefined ? Effect.void : Deferred.succeed(input.closed, void 0),
                ),
              ),
          ).pipe(
            Effect.map(() => ({
              tools: () =>
                Effect.fail(
                  new SharedMcpFailure.SharedMcpFailure({
                    code: "upstream_failed",
                    message: "unused",
                  }),
                ),
              call: () => Effect.succeed({ content: [] } as McpSchema.CallToolResult),
            })),
          ),
      }),
    ),
  };
};

const cacheLayer = (input: {
  readonly changes: Queue.Queue<SharedMcpOAuth.CredentialChange>;
  readonly connector: ReturnType<typeof fakeConnector>;
}) =>
  SharedMcpClientCache.layer.pipe(
    Layer.provide(input.connector.layer),
    Layer.provide(
      Layer.mock(ServerSettingsService.ServerSettingsService)({
        getSettings: Effect.succeed({
          ...DEFAULT_SERVER_SETTINGS,
          harnessMcpServers: { [SERVER_ID]: server() },
        } satisfies ServerSettings),
        subscribeChanges: Effect.succeed(Stream.empty as Stream.Stream<ServerSettings>),
      }),
    ),
    Layer.provide(
      Layer.succeed(
        SharedMcpOAuth.SharedMcpOAuth,
        SharedMcpOAuth.SharedMcpOAuth.of({
          status: () => Effect.die("status is not expected in this test"),
          start: () => Effect.die("start is not expected in this test"),
          complete: () => Effect.die("complete is not expected in this test"),
          failPending: () => Effect.die("failPending is not expected in this test"),
          cancel: () => Effect.die("cancel is not expected in this test"),
          revoke: () => Effect.die("revoke is not expected in this test"),
          authorize: () => Effect.die("authorize is not expected in this test"),
          changes: Stream.fromQueue(input.changes),
        }),
      ),
    ),
  );

it.effect("a rotated credential retires the idle connection it replaces", () =>
  Effect.gen(function* () {
    const changes = yield* Queue.unbounded<SharedMcpOAuth.CredentialChange>();
    const closed = yield* Deferred.make<void>();
    const connector = fakeConnector({ closed });
    yield* Effect.gen(function* () {
      const cache = yield* SharedMcpClientCache.SharedMcpClientCache;
      yield* cache.withUpstream(target("generation-1"), "digest", () => Effect.void);
      expect(connector.opened).toHaveLength(1);

      yield* Queue.offer(changes, { serverId: SERVER_ID, revision: 2 });
      // The retirement is async; wait for it instead of guessing at scheduling.
      yield* Deferred.await(closed);
      expect(connector.closedIndexes).toEqual([0]);

      yield* cache.withUpstream(target("generation-2"), "digest", () => Effect.void);
      expect(connector.opened).toHaveLength(2);
      expect(connector.opened[1]?.closed).toBe(false);
    }).pipe(Effect.provide(cacheLayer({ changes, connector })));
  }),
);

it.effect("a credential change never closes a connection a call is still using", () =>
  Effect.gen(function* () {
    const changes = yield* Queue.unbounded<SharedMcpOAuth.CredentialChange>();
    const closed = yield* Deferred.make<void>();
    const connector = fakeConnector({ closed });
    yield* Effect.gen(function* () {
      const cache = yield* SharedMcpClientCache.SharedMcpClientCache;
      yield* cache.withUpstream(target("generation-1"), "digest", () =>
        Effect.gen(function* () {
          yield* Queue.offer(changes, { serverId: SERVER_ID, revision: 2 });
          // Retirement is pending, but the held slot keeps the connection open.
          expect(connector.opened[0]?.closed).toBe(false);
        }),
      );
      // Only once the call released its slot may the retired connection close.
      yield* Deferred.await(closed);
      expect(connector.closedIndexes).toEqual([0]);
    }).pipe(Effect.provide(cacheLayer({ changes, connector })));
  }),
);
