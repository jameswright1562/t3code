import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import * as ProjectService from "../../../project/ProjectService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as SharedMcpConnector from "../../SharedMcpConnector.ts";
import * as SharedMcpOAuthTestkit from "../../SharedMcpOAuth.testkit.ts";

const threadId = ThreadId.make("thread-shared-mcp-toolkit-test");
const environmentId = EnvironmentId.make("environment-shared-mcp-toolkit-test");
const providerInstanceId = ProviderInstanceId.make("codex");

const invocation = (
  overrides: Partial<McpInvocationContext.McpInvocationScope> = {},
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "shared-mcp-toolkit-test",
  thread: { threadId, providerSessionId: "provider-session-shared-mcp-test", providerInstanceId },
  client: undefined,
  issuedAt: 1,
  capabilities: new Set(["orchestration"] as const),
  ...overrides,
});

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "shared-mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "shared-mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const connector = Layer.succeed(
  SharedMcpConnector.SharedMcpConnector,
  SharedMcpConnector.SharedMcpConnector.of({
    connect: () => Effect.die("the gateway must not reach a server here"),
  }),
);

const layerTest = (input: {
  readonly shell?: Parameters<typeof McpToolAccessTestkit.liveThreadShell>[1];
}) =>
  McpHttpServer.layerSharedMcpToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(
      input.shell === undefined
        ? McpToolAccessTestkit.liveThreadsLayer
        : Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed(McpToolAccessTestkit.liveThreadShell(threadId, input.shell)),
          }),
    ),
    Layer.provide(connector),
    Layer.provide(
      Layer.mock(ServerSettings.ServerSettingsService)({
        getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, harnessMcpServers: {} }),
        subscribeChanges: Effect.succeed(Stream.empty),
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        getById: () => Effect.succeedNone,
      }),
    ),
    // No keychain and no network: a call here would be a bug in the metadata-only path.
    Layer.provide(SharedMcpOAuthTestkit.layerFake()),
    Layer.provide(NodeServices.layer),
  );

const failureText = (result: McpSchema.CallToolResult) =>
  result.isError === true
    ? result.content.map((part) => (part.type === "text" ? part.text : "")).join(" ")
    : "";

const callTool = (
  name: string,
  args: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope = invocation(),
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
  });

it.effect("advertises both gateway tools with object schemas", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const tools = server.tools.map(({ tool }) => tool);
    const names = tools.map((tool) => tool.name);
    expect(names).toContain("t3_mcp_shared_list");
    expect(names).toContain("t3_mcp_shared_call");

    const list = tools.find((tool) => tool.name === "t3_mcp_shared_list");
    const call = tools.find((tool) => tool.name === "t3_mcp_shared_call");
    expect(list?.inputSchema).toMatchObject({ type: "object" });
    expect(list?.inputSchema.required ?? []).toEqual([]);
    expect(call?.inputSchema).toMatchObject({ type: "object" });
    expect([...(call?.inputSchema.required ?? [])].sort()).toEqual(["serverId", "tool"]);
    expect(list?.annotations).toMatchObject({ readOnlyHint: true });
    expect(call?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  }).pipe(Effect.provide(layerTest({}))),
);

it.effect("lists metadata readably but refuses a read-only client for calls", () =>
  Effect.gen(function* () {
    const readOnly = invocation({
      client: {
        sessionId: "client-read-only",
        label: "Read only",
        access: "read-only",
      },
    });
    const listed = yield* callTool("t3_mcp_shared_list", {}, readOnly);
    expect(listed.isError ?? false).toBe(false);

    const refused = yield* callTool(
      "t3_mcp_shared_call",
      { serverId: "any", tool: "any" },
      readOnly,
    );
    expect(refused.isError).toBe(true);
    expect(failureText(refused)).toContain("read-only");
  }).pipe(Effect.provide(layerTest({}))),
);

it.effect("requires a live full-access calling thread for calls", () =>
  Effect.gen(function* () {
    const refusal = yield* callTool("t3_mcp_shared_call", { serverId: "any", tool: "any" });
    expect(refusal.isError).toBe(true);
    expect(failureText(refusal)).toContain("full-access");
  }).pipe(Effect.provide(layerTest({ shell: { runtimeMode: "approval-required" } }))),
);

it.effect("refuses to probe below full access, so metadata listing cannot open a socket", () =>
  Effect.gen(function* () {
    const readOnly = invocation({
      client: { sessionId: "client-read-only", label: "Read only", access: "read-only" },
    });
    const metadata = yield* callTool("t3_mcp_shared_list", {}, readOnly);
    expect(metadata.isError ?? false).toBe(false);

    const refused = yield* callTool(
      "t3_mcp_shared_list",
      { serverId: "any", probe: true },
      readOnly,
    );
    expect(refused.isError).toBe(true);
    expect(failureText(refused)).toContain("read-only");
  }).pipe(Effect.provide(layerTest({}))),
);

it.effect("refuses a probe from an approval-required thread before connecting", () =>
  Effect.gen(function* () {
    const refusal = yield* callTool("t3_mcp_shared_list", { serverId: "any", probe: true });
    expect(refusal.isError).toBe(true);
    expect(failureText(refusal)).toContain("full-access");
  }).pipe(Effect.provide(layerTest({ shell: { runtimeMode: "approval-required" } }))),
);

it.effect("refuses linked and narrowed clients for calls", () =>
  Effect.gen(function* () {
    const linked = invocation({
      client: { sessionId: "client-linked", label: "Linked", access: "full-access", linked: true },
    });
    const narrowed = invocation({
      client: {
        sessionId: "client-narrowed",
        label: "Narrowed",
        access: "full-access",
        narrowedTo: { runtimeMode: "approval-required", interactionMode: "default" },
      },
    });
    const refused = yield* Effect.all([
      callTool("t3_mcp_shared_call", { serverId: "any", tool: "any" }, linked),
      callTool("t3_mcp_shared_call", { serverId: "any", tool: "any" }, narrowed),
    ]);
    for (const result of refused) {
      expect(result.isError).toBe(true);
      expect(failureText(result)).toContain("full-access");
    }
  }).pipe(Effect.provide(layerTest({}))),
);
