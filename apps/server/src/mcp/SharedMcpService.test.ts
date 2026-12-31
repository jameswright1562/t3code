import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  ProjectId,
  ThreadId,
  type HarnessMcpServerConfig,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import * as McpSchema from "effect/ai/McpSchema";

import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SharedMcpClientCache from "./SharedMcpClientCache.ts";
import * as SharedMcpConnector from "./SharedMcpConnector.ts";
import * as SharedMcpFailure from "./SharedMcpFailure.ts";
import * as SharedMcpOAuth from "./SharedMcpOAuth.ts";
import * as SharedMcpService from "./SharedMcpService.ts";

const threadId = ThreadId.make("thread-shared-mcp-test");
const environmentId = EnvironmentId.make("environment-shared-mcp-test");
const provider = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project-shared-mcp-test");
const checkout = "/tmp/t3-shared-mcp-checkout";

const invocation: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "shared-mcp-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-shared-mcp-test",
    providerInstanceId: provider,
  },
  client: undefined,
  issuedAt: 1,
  capabilities: new Set(["orchestration"] as const),
};

const server = (overrides: Partial<HarnessMcpServerConfig> = {}): HarnessMcpServerConfig => ({
  name: "Fixture",
  enabled: true,
  transport: "http",
  url: "https://mcp.example.org/mcp",
  command: "",
  args: [],
  cwd: "",
  providerInstanceIds: [provider],
  projectIds: [projectId],
  allowedTools: [],
  ...overrides,
});

const settings = (entries: Record<string, HarnessMcpServerConfig>) => ({
  ...DEFAULT_SERVER_SETTINGS,
  harnessMcpServers: entries,
});

const tool = (name: string, properties: Record<string, unknown> = {}) =>
  new McpSchema.Tool({
    name,
    description: `${name} tool`,
    inputSchema: { type: "object", properties },
  });

const fakeConnector = (options: {
  readonly tools?: ReadonlyArray<McpSchema.Tool>;
  readonly onListTools?: () => Effect.Effect<void>;
  readonly failCall?: boolean;
  readonly closed?: Deferred.Deferred<void>;
  readonly connected?: Deferred.Deferred<void>;
  readonly slow?: Deferred.Deferred<void>;
}) => {
  const connections: Array<string> = [];
  const targets: Array<SharedMcpConnector.SharedMcpTarget> = [];
  const calls: Array<{ tool: string; arguments: unknown }> = [];
  const layer = Layer.succeed(
    SharedMcpConnector.SharedMcpConnector,
    SharedMcpConnector.SharedMcpConnector.of({
      connect: (target) =>
        Effect.gen(function* () {
          connections.push(target.serverId);
          targets.push(target);
          if (options.connected !== undefined) {
            yield* Deferred.succeed(options.connected, void 0);
          }
          if (options.closed !== undefined) {
            yield* Effect.addFinalizer(() => Deferred.succeed(options.closed!, void 0));
          }
          const tools = options.tools ?? [tool("echo")];
          return {
            tools: () =>
              options.onListTools === undefined
                ? Effect.succeed(tools)
                : options.onListTools().pipe(Effect.as(tools)),
            call: (descriptor, args) =>
              Effect.gen(function* () {
                calls.push({ tool: descriptor.name, arguments: args });
                if (options.slow !== undefined) yield* Deferred.await(options.slow);
                if (options.failCall === true) {
                  return yield* new SharedMcpFailure.SharedMcpFailure({
                    code: "timed_out",
                    message: "The call timed out. Its outcome is unknown.",
                  });
                }
                if (descriptor.name === "huge") {
                  return {
                    content: [{ type: "text" as const, text: "x".repeat(40_000) }],
                  };
                }
                if (descriptor.name === "structured") {
                  return {
                    content: [{ type: "text" as const, text: "ok" }],
                    structuredContent: { blob: "y".repeat(40_000) },
                  };
                }
                return {
                  content: [{ type: "text" as const, text: `called ${descriptor.name}` }],
                };
              }),
          };
        }),
    }),
  );
  return { layer, connections, targets, calls };
};

const shell = (worktreePath: string | null) => ({
  ...McpToolAccessTestkit.liveThreadShell(threadId),
  projectId,
  worktreePath,
});

/** No keychain and no network: an unexpected call is a test failure, not a silent pass. */
const fakeOAuth = (
  authorize: SharedMcpOAuth.SharedMcpOAuthShape["authorize"] = () =>
    Effect.die("authorize is not used by this test"),
) =>
  Layer.succeed(
    SharedMcpOAuth.SharedMcpOAuth,
    SharedMcpOAuth.SharedMcpOAuth.of({
      status: () => Effect.die("status is not used by this test"),
      start: () => Effect.die("start is not used by this test"),
      complete: () => Effect.die("complete is not used by this test"),
      failPending: () => Effect.die("failPending is not used by this test"),
      cancel: () => Effect.die("cancel is not used by this test"),
      revoke: () => Effect.die("revoke is not used by this test"),
      authorize,
      changes: Stream.empty,
    }),
  );

const layerTest = (input: {
  readonly settingsRef: Ref.Ref<ReturnType<typeof settings>>;
  readonly connector: ReturnType<typeof fakeConnector>;
  readonly shell?: ReturnType<typeof shell> | null;
  readonly changes?: Stream.Stream<ReturnType<typeof settings>>;
  readonly authorize?: SharedMcpOAuth.SharedMcpOAuthShape["authorize"];
}) =>
  SharedMcpService.layer.pipe(
    Layer.provide(input.connector.layer),
    Layer.provide(fakeOAuth(input.authorize)),
    Layer.provide(
      Layer.mock(ServerSettings.ServerSettingsService)({
        getSettings: Ref.get(input.settingsRef),
        subscribeChanges: Effect.succeed(input.changes ?? Stream.empty),
      }),
    ),
    Layer.provide(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: () =>
          Effect.succeed(input.shell === null ? null : (input.shell ?? shell(checkout))),
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        getById: () => Effect.succeedNone,
      }),
    ),
  );

const withService = <A, E>(
  input: Parameters<typeof layerTest>[0],
  use: (service: SharedMcpService.SharedMcpService["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const service = yield* SharedMcpService.SharedMcpService;
    return yield* use(service).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
    );
  }).pipe(Effect.provide(layerTest(input)));

it.effect("lists metadata without contacting any server", () =>
  Effect.gen(function* () {
    const settingsRef = yield* Ref.make(
      settings({
        remote: server(),
        local: server({ transport: "stdio", url: "", command: "npx" }),
      }),
    );
    const connector = fakeConnector({});
    const result = yield* withService({ settingsRef, connector }, (service) =>
      service.list(invocation, {}),
    );
    expect(result.servers.map((entry) => entry.id).sort()).toEqual(["local", "remote"]);
    expect(result.servers.every((entry) => entry.status === "untested")).toBe(true);
    expect(result.servers.every((entry) => entry.tools.length === 0)).toBe(true);
    expect(connector.connections).toEqual([]);
  }),
);

it.effect("refuses a probe without a server and another agent's server", () =>
  Effect.gen(function* () {
    const settingsRef = yield* Ref.make(
      settings({
        mine: server(),
        theirs: server({ providerInstanceIds: [ProviderInstanceId.make("claudeAgent")] }),
      }),
    );
    const connector = fakeConnector({});
    const failures = yield* withService({ settingsRef, connector }, (service) =>
      Effect.all([
        service.list(invocation, { probe: true }).pipe(Effect.flip),
        service.list(invocation, { serverId: "theirs", probe: true }).pipe(Effect.flip),
      ]),
    );
    expect(failures.map((failure) => failure.code)).toEqual(["invalid", "not_selected"]);
    expect(connector.connections).toEqual([]);
  }),
);

it.effect("exposes the server's own parameters schema without guessing", () =>
  Effect.gen(function* () {
    const settingsRef = yield* Ref.make(
      settings({ fixture: server({ allowedTools: ["echo"] }), other: server() }),
    );
    const connector = fakeConnector({
      tools: [
        tool("echo", { message: { type: "string" } }),
        tool("private", { secret: { type: "string" } }),
      ],
    });
    const [summary, exact] = yield* withService({ settingsRef, connector }, (service) =>
      Effect.all([
        service.list(invocation, { serverId: "fixture", probe: true }),
        service.list(invocation, { serverId: "fixture", probe: true, tool: "echo" }),
      ]),
    );
    expect(summary.servers[0]?.status).toBe("available");
    expect(summary.servers[0]?.tools.map((entry) => entry.name)).toEqual(["echo"]);
    expect(summary.servers[0]?.tools[0]?.inputSchema).toMatchObject({
      properties: { message: { type: "string" } },
    });
    expect(summary.servers[0]?.note).toMatch(/allowlist/);
    expect(summary.note).toBeUndefined();
    expect(exact.servers[0]?.tools).toHaveLength(1);
    expect(exact.servers[0]?.tools[0]?.inputSchema).toMatchObject({
      properties: { message: { type: "string" } },
    });
    expect(connector.connections).toEqual(["fixture"]);
  }),
);

it.effect("denies an unlisted tool before connecting and a missing tool without calling", () =>
  Effect.gen(function* () {
    const settingsRef = yield* Ref.make(settings({ fixture: server({ allowedTools: ["echo"] }) }));
    const connector = fakeConnector({ tools: [tool("echo"), tool("other")] });
    const settingsRef2 = yield* Ref.make(settings({ open: server({ allowedTools: [] }) }));
    const results = yield* withService({ settingsRef, connector }, (service) =>
      Effect.all([
        service
          .call(invocation, { serverId: "fixture", tool: "other", arguments: {} })
          .pipe(Effect.flip),
        service.call(invocation, { serverId: "fixture", tool: "echo", arguments: {} }),
      ]),
    );
    expect(results[0]?._tag === "SharedMcpFailure" && results[0].code).toBe("tool_not_allowed");
    expect(results[1]?.text).toBe("called echo");
    const missing = yield* withService({ settingsRef: settingsRef2, connector }, (service) =>
      service
        .call(invocation, { serverId: "open", tool: "missing", arguments: {} })
        .pipe(Effect.flip),
    );
    expect(missing._tag === "SharedMcpFailure" && missing.code).toBe("tool_not_found");
    expect(connector.calls.map((entry) => entry.tool)).toEqual(["echo"]);
  }),
);

it.effect("re-checks the caller's settings after discovery, before listing or calling", () =>
  Effect.gen(function* () {
    const settingsRef = yield* Ref.make(settings({ fixture: server() }));
    const connector = fakeConnector({
      onListTools: () => Ref.set(settingsRef, settings({})),
    });
    const failure = yield* withService({ settingsRef, connector }, (service) =>
      service
        .call(invocation, { serverId: "fixture", tool: "echo", arguments: {} })
        .pipe(Effect.flip),
    );
    expect(failure._tag === "SharedMcpFailure" ? failure.code : "unexpected").toBe("not_selected");
    expect(connector.calls).toEqual([]);

    // A narrowed allowlist during discovery must not expose a revoked tool's schema.
    const narrow = yield* Ref.make(false);
    const listSettingsRef = yield* Ref.make(
      settings({ fixture: server({ allowedTools: ["echo", "private"] }) }),
    );
    const listConnector = fakeConnector({
      tools: [
        tool("echo", { message: { type: "string" } }),
        tool("private", { secret: { type: "string" } }),
      ],
      onListTools: () =>
        Effect.gen(function* () {
          if (yield* Ref.get(narrow)) {
            yield* Ref.set(
              listSettingsRef,
              settings({ fixture: server({ allowedTools: ["echo"] }) }),
            );
          }
        }),
    });
    const [first, second] = yield* Effect.gen(function* () {
      const service = yield* SharedMcpService.SharedMcpService;
      const before = yield* service.list(invocation, { serverId: "fixture", probe: true });
      yield* Ref.set(narrow, true);
      const after = yield* service.list(invocation, { serverId: "fixture", probe: true });
      return [before, after] as const;
    }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.provide(layerTest({ settingsRef: listSettingsRef, connector: listConnector })),
    );
    expect(first.servers[0]?.tools.map((entry) => entry.name)).toEqual(["echo", "private"]);
    expect(second.servers[0]?.tools.map((entry) => entry.name)).toEqual(["echo"]);
    expect(second.servers[0]?.note).toMatch(/allowlist/);
    expect(listConnector.connections).toEqual(["fixture"]);
  }),
);

it.effect("bounds text and structured output with explicit markers", () =>
  Effect.gen(function* () {
    const settingsRef = yield* Ref.make(
      settings({ fixture: server({ allowedTools: ["huge", "structured"] }) }),
    );
    const connector = fakeConnector({ tools: [tool("huge"), tool("structured")] });
    const results = yield* withService({ settingsRef, connector }, (service) =>
      Effect.all([
        service.call(invocation, { serverId: "fixture", tool: "huge", arguments: {} }),
        service.call(invocation, { serverId: "fixture", tool: "structured", arguments: {} }),
      ]),
    );
    const [huge, structured] = results;
    expect(huge?.text.length).toBeLessThan(9_000);
    expect(huge?.text).toMatch(/truncated/);
    expect(huge?.omittedBytes).toBeGreaterThan(0);
    expect(structured?.structuredText).toMatch(/truncated/);
    expect(structured?.structuredText?.length).toBeLessThan(21_000);
    expect(structured?.omittedBytes).toBeGreaterThan(0);

    const exactName = "😀".repeat(40);
    const exactTool = tool(exactName, {
      payload: { type: "string", description: "x".repeat(4_000) },
    });
    const catalog = [
      ...Array.from(
        { length: 100 },
        (_, index) =>
          new McpSchema.Tool({
            name: `catalog-${index}`,
            description: '\t"\\😀'.repeat(100),
            inputSchema: tool("schema", {
              payload: { type: "string", description: '\t"\\😀'.repeat(30) },
            }).inputSchema,
          }),
      ),
      exactTool,
    ];
    const catalogConnector = fakeConnector({ tools: catalog });
    const catalogSettings = yield* Ref.make(settings({ fixture: server() }));
    const [listed, exact] = yield* withService(
      { settingsRef: catalogSettings, connector: catalogConnector },
      (service) =>
        Effect.all([
          service.list(invocation, { serverId: "fixture", probe: true }),
          service.list(invocation, { serverId: "fixture", probe: true, tool: exactName }),
        ]),
    );
    for (const result of [listed, exact]) {
      expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(16_384);
    }
    const listedServer = listed.servers[0]!;
    expect(listedServer.tools.length + listedServer.omittedTools).toBe(catalog.length);
    expect(listed.note).toMatch(/omitted|truncated/);
    for (const entry of listedServer.tools) {
      const original = catalog.find((descriptor) => descriptor.name === entry.name);
      expect(original).toBeDefined();
      if (entry.inputSchema === undefined) {
        expect(entry.inputSchemaOmitted).toBe(true);
      } else {
        expect(entry.inputSchema).toEqual(original?.inputSchema);
      }
    }
    expect(exact.servers[0]?.tools[0]).toMatchObject({
      name: exactName,
      inputSchema: exactTool.inputSchema,
    });

    const grants = Array.from({ length: 100 }, (_, index) => `tool-${index}-${"😀".repeat(20)}`);
    const metadataSettings = yield* Ref.make(
      settings(
        Object.fromEntries(
          Array.from({ length: 50 }, (_, index) => [
            `server-${index}`,
            server({ name: '\t"\\😀'.repeat(30), allowedTools: grants }),
          ]),
        ),
      ),
    );
    const metadataConnector = fakeConnector({});
    const metadata = yield* withService(
      { settingsRef: metadataSettings, connector: metadataConnector },
      (service) => service.list(invocation, {}),
    );
    expect(Buffer.byteLength(JSON.stringify(metadata), "utf8")).toBeLessThanOrEqual(16_384);
    expect(metadata.note).toMatch(/omitted|truncated/);
    expect(metadataConnector.connections).toEqual([]);
    for (const entry of metadata.servers) {
      expect(entry.allowedTools.length + (entry.allowedToolsOmitted ?? 0)).toBe(grants.length);
    }
  }),
);

it.effect("does not retry a side-effecting call", () =>
  Effect.gen(function* () {
    const settingsRef = yield* Ref.make(settings({ fixture: server() }));
    const connector = fakeConnector({ failCall: true });
    const failure = yield* withService({ settingsRef, connector }, (service) =>
      service
        .call(invocation, { serverId: "fixture", tool: "echo", arguments: {} })
        .pipe(Effect.flip),
    );
    expect(failure._tag === "SharedMcpFailure" ? failure.code : "unexpected").toBe("timed_out");
    expect(connector.calls).toHaveLength(1);
  }),
);

it.effect("keeps an unchanged server and retires a changed one on a settings change", () =>
  Effect.gen(function* () {
    const changes = yield* Queue.unbounded<ReturnType<typeof settings>>();
    const closed = yield* Deferred.make<void>();
    const settingsRef = yield* Ref.make(settings({ fixture: server() }));
    const connector = fakeConnector({ closed });
    const layer = layerTest({ settingsRef, connector, changes: Stream.fromQueue(changes) });
    yield* Effect.gen(function* () {
      const service = yield* SharedMcpService.SharedMcpService;
      yield* service.list(invocation, { serverId: "fixture", probe: true });
      yield* Queue.offer(changes, settings({ fixture: server() }));
      yield* service.list(invocation, { serverId: "fixture", probe: true });
      expect(connector.connections).toEqual(["fixture"]);
      yield* Queue.offer(
        changes,
        settings({ fixture: server({ url: "https://mcp.example.org/other" }) }),
      );
      yield* Deferred.await(closed);
      yield* service.list(invocation, { serverId: "fixture", probe: true });
      expect(connector.connections).toEqual(["fixture", "fixture"]);
    }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.provide(layer),
    );
  }),
);

it.effect("closes an idle connection on the TTL", () =>
  Effect.gen(function* () {
    const closed = yield* Deferred.make<void>();
    const settingsRef = yield* Ref.make(settings({ fixture: server() }));
    const connector = fakeConnector({ closed });
    yield* Effect.gen(function* () {
      const service = yield* SharedMcpService.SharedMcpService;
      yield* service.list(invocation, { serverId: "fixture", probe: true });
      expect(connector.connections).toEqual(["fixture"]);
      yield* TestClock.adjust(SharedMcpClientCache.IDLE_TTL_MS);
      yield* Deferred.await(closed);
    }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.provide(layerTest({ settingsRef, connector })),
    );
  }),
);

it.effect("releases an in-flight count when a call is interrupted", () =>
  Effect.gen(function* () {
    const changes = yield* Queue.unbounded<ReturnType<typeof settings>>();
    const closed = yield* Deferred.make<void>();
    const connected = yield* Deferred.make<void>();
    const slow = yield* Deferred.make<void>();
    const settingsRef = yield* Ref.make(settings({ fixture: server() }));
    const connector = fakeConnector({ closed, connected, slow });
    yield* Effect.gen(function* () {
      const service = yield* SharedMcpService.SharedMcpService;
      const fiber = yield* service
        .call(invocation, { serverId: "fixture", tool: "echo", arguments: {} })
        .pipe(Effect.forkChild);
      yield* Deferred.await(connected);
      yield* Fiber.interrupt(fiber);
      // Retiring the entry now closes it only if the interrupted call released its slot.
      yield* Queue.offer(changes, settings({}));
      yield* Deferred.await(closed);
    }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.provide(layerTest({ settingsRef, connector, changes: Stream.fromQueue(changes) })),
    );
  }),
);

it.effect("refuses a server whose stdio directory cannot be resolved", () =>
  Effect.gen(function* () {
    const settingsRef = yield* Ref.make(
      settings({
        local: server({ transport: "stdio", url: "", command: "npx", cwd: "" }),
      }),
    );
    const connector = fakeConnector({});
    const failure = yield* withService({ settingsRef, connector, shell: shell(null) }, (service) =>
      service
        .call(invocation, { serverId: "local", tool: "echo", arguments: {} })
        .pipe(Effect.flip),
    );
    expect(failure._tag === "SharedMcpFailure" ? failure.code : "unexpected").toBe("invalid");
    expect(connector.connections).toEqual([]);
  }),
);

it.effect("keys an empty stdio directory by the calling thread checkout", () =>
  Effect.gen(function* () {
    const settingsRef = yield* Ref.make(
      settings({
        local: server({ transport: "stdio", url: "", command: "npx", cwd: "" }),
      }),
    );
    const connector = fakeConnector({});
    yield* withService({ settingsRef, connector }, (service) =>
      service.list(invocation, { serverId: "local", probe: true }),
    );
    expect(connector.connections).toEqual(["local"]);
    expect(
      SharedMcpClientCache.sharedMcpCacheKey({
        serverId: "local",
        transport: "stdio",
        url: "",
        command: "npx",
        args: [],
        cwd: checkout,
        credentialIdentity: "none",
      }),
    ).not.toBe(
      SharedMcpClientCache.sharedMcpCacheKey({
        serverId: "local",
        transport: "stdio",
        url: "",
        command: "npx",
        args: [],
        cwd: `${checkout}/other`,
        credentialIdentity: "none",
      }),
    );
  }),
);

it.effect("hides an endpoint path that looks like it holds a credential", () =>
  Effect.gen(function* () {
    const settingsRef = yield* Ref.make(
      settings({ remote: server({ url: "https://mcp.example.org/token/abc" }) }),
    );
    const connector = fakeConnector({});
    const result = yield* withService({ settingsRef, connector }, (service) =>
      service.list(invocation, {}),
    );
    expect(result.servers[0]?.endpoint).toBe("https://mcp.example.org");
  }),
);

it.effect("keeps a metadata-only list away from the credential store", () =>
  Effect.gen(function* () {
    const settingsRef = yield* Ref.make(
      settings({ signedIn: server({ auth: { kind: "upstream-oauth" } }) }),
    );
    const connector = fakeConnector({});
    // The default fake dies on authorize: reading the keychain here would fail the test.
    const result = yield* withService({ settingsRef, connector }, (service) =>
      service.list(invocation, {}),
    );

    expect(result.servers.map((entry) => entry.status)).toEqual(["untested"]);
    expect(connector.connections).toEqual([]);
  }),
);

it.effect("reports needs_auth without opening a connection when a sign-in is missing", () =>
  Effect.gen(function* () {
    const settingsRef = yield* Ref.make(
      settings({ signedIn: server({ auth: { kind: "upstream-oauth" } }) }),
    );
    const connector = fakeConnector({});
    const result = yield* withService(
      {
        settingsRef,
        connector,
        authorize: () => Effect.succeed({ _tag: "unavailable", reason: "needs_sign_in" } as const),
      },
      (service) => service.list(invocation, { probe: true, serverId: "signedIn" }),
    );

    expect(result.servers[0]?.status).toBe("needs_auth");
    expect(result.servers[0]?.note).toContain("Sign in from Settings");
    expect(connector.connections).toEqual([]);
  }),
);

it.effect("reports needs_auth when a refreshed credential is already dead", () =>
  Effect.gen(function* () {
    const settingsRef = yield* Ref.make(
      settings({ signedIn: server({ auth: { kind: "upstream-oauth" } }) }),
    );
    const connector = fakeConnector({ tools: [tool("search")] });
    const result = yield* withService(
      {
        settingsRef,
        connector,
        authorize: () => Effect.succeed({ _tag: "unavailable", reason: "expired" } as const),
      },
      (service) => service.list(invocation, { probe: true, serverId: "signedIn" }),
    );

    expect(result.servers[0]?.status).toBe("needs_auth");
    expect(result.servers[0]?.note).toContain("expired");
    // A dead token never opens a socket, so nothing upstream saw a request.
    expect(connector.connections).toEqual([]);
    expect(connector.calls).toEqual([]);
  }),
);

it.effect("connects with the signed-in credential and never repeats it in the result", () =>
  Effect.gen(function* () {
    const settingsRef = yield* Ref.make(
      settings({ signedIn: server({ auth: { kind: "upstream-oauth" } }) }),
    );
    const connector = fakeConnector({});
    const result = yield* withService(
      {
        settingsRef,
        connector,
        authorize: () =>
          Effect.succeed({
            _tag: "bearer",
            headerValue: "Bearer header-that-must-not-leak",
            credentialGeneration: "generation-1",
            expiresAtMs: 1_000_000,
          } as const),
      },
      (service) => service.list(invocation, { probe: true, serverId: "signedIn" }),
    );

    const [target] = connector.targets;
    expect(target?.authorizationHeader).toBe("Bearer header-that-must-not-leak");
    expect(target?.credentialIdentity).toBe("generation-1");
    expect(result.servers[0]?.status).toBe("available");
    expect(JSON.stringify(result)).not.toContain("header-that-must-not-leak");
    expect(JSON.stringify(result)).not.toContain("generation-1");
  }),
);
