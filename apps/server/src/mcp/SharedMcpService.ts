import {
  OrchestratorMcpFailure,
  type HarnessMcpServerConfig,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import { harnessMcpToolAllowed, selectHarnessMcpServers } from "@t3tools/shared/harnessMcp";

import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as SharedMcpClientCache from "./SharedMcpClientCache.ts";
import type { SharedMcpTarget } from "./SharedMcpConnector.ts";
import * as SharedMcpOAuth from "./SharedMcpOAuth.ts";
import { SharedMcpFailure } from "./SharedMcpFailure.ts";

const MAX_SERVERS = 50;
const MAX_TOOLS_PER_SERVER = 100;
const MAX_TEXT_BYTES = 8_000;
const MAX_STRUCTURED_BYTES = 20_000;
const MAX_DESCRIPTION_CHARS = 400;
const MAX_ID_CHARS = 64;
const MAX_NAME_CHARS = 120;
const MAX_TOOL_NAME_CHARS = 64;
const MAX_ALLOWED_TOOLS = 25;
const MAX_ENDPOINT_CHARS = 300;
const MAX_LIST_BYTES = 16_384;
/** A schema above this size is reported as omitted instead of silently simplified. */
const MAX_SCHEMA_BYTES = 6_000;
/** Catalog mode keeps schemas tiny so a big catalog cannot defeat the token budget. */
const MAX_CATALOG_SCHEMA_BYTES = 800;

const CREDENTIAL_SEGMENT =
  /(?:token|password|secret|credential|authorization|api.?key|bearer|sig)/i;

const SharedMcpServerStatus = Schema.Literals([
  "untested",
  "available",
  "needs_auth",
  "unreachable",
  "timed_out",
  "failed",
]);
type SharedMcpServerStatus = typeof SharedMcpServerStatus.Type;

const SharedMcpToolSummary = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  inputSchema: Schema.optional(Schema.Unknown),
  /** Set when the server's own schema is too large to return verbatim. */
  inputSchemaOmitted: Schema.optional(Schema.Boolean),
});

const SharedMcpServerSummary = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  transport: Schema.Literals(["http", "stdio"]),
  /** Origin and safe path only; a credential-looking path segment keeps just the origin. */
  endpoint: Schema.optional(Schema.String),
  allowedTools: Schema.Array(Schema.String),
  allowedToolsOmitted: Schema.optional(Schema.Number),
  status: SharedMcpServerStatus,
  tools: Schema.Array(SharedMcpToolSummary),
  totalTools: Schema.Number,
  omittedTools: Schema.Number,
  note: Schema.optional(Schema.String),
});

export const SharedMcpListResult = Schema.Struct({
  servers: Schema.Array(SharedMcpServerSummary),
  note: Schema.optional(Schema.String),
});

export const SharedMcpCallResult = Schema.Struct({
  serverId: Schema.String,
  tool: Schema.String,
  isError: Schema.Boolean,
  text: Schema.String,
  structuredText: Schema.optional(Schema.String),
  omittedBytes: Schema.Number,
});

interface SharedMcpListInput {
  readonly serverId?: string | undefined;
  readonly probe?: boolean | undefined;
  readonly toolQuery?: string | undefined;
  /** One exact tool name; returns that tool's own parameters schema. */
  readonly tool?: string | undefined;
}

interface SharedMcpCallInput {
  readonly serverId: string;
  readonly tool: string;
  readonly arguments?: Readonly<Record<string, unknown>> | undefined;
}

type SharedMcpListError = SharedMcpFailure;
type SharedMcpCallError = SharedMcpFailure | OrchestratorMcpFailure;

interface SharedMcpServiceShape {
  readonly list: (
    scope: McpInvocationContext.McpInvocationScope,
    input: SharedMcpListInput,
  ) => Effect.Effect<typeof SharedMcpListResult.Type, SharedMcpListError>;
  readonly call: (
    scope: McpInvocationContext.McpInvocationScope,
    input: SharedMcpCallInput,
  ) => Effect.Effect<typeof SharedMcpCallResult.Type, SharedMcpCallError>;
}

export class SharedMcpService extends Context.Service<SharedMcpService, SharedMcpServiceShape>()(
  "t3/mcp/SharedMcpService",
) {}

const invalid = (message: string) => new SharedMcpFailure({ code: "invalid", message });

/** Fixed text: the auth service's own message is never repeated here. */
const needsAuth = new SharedMcpFailure({
  code: "needs_auth",
  message: "This server's sign-in is unavailable. Sign in from Settings.",
});

const byteLength = (text: string) => Buffer.byteLength(text, "utf8");

const boundedList = (result: typeof SharedMcpListResult.Type): typeof SharedMcpListResult.Type => {
  const servers = result.servers.map((server) => ({
    ...server,
    tools: [...server.tools],
    allowedTools: [...server.allowedTools],
  }));
  let omittedServers = 0;
  let trimmed = false;
  const render = () => ({
    servers,
    ...(trimmed
      ? {
          note: [
            result.note,
            `Discovery truncated to ${MAX_LIST_BYTES} bytes; ${omittedServers} servers omitted. Narrow with serverId, toolQuery or tool.`,
          ]
            .filter((note) => note !== undefined)
            .join(" "),
        }
      : result.note === undefined
        ? {}
        : { note: result.note }),
  });
  const exceedsBudget = () => byteLength(JSON.stringify(render())) > MAX_LIST_BYTES;
  for (const server of servers.toReversed()) {
    if (exceedsBudget() && server.allowedTools.length > 0) {
      server.allowedToolsOmitted = (server.allowedToolsOmitted ?? 0) + server.allowedTools.length;
      server.allowedTools.length = 0;
      trimmed = true;
    }
  }
  for (const server of servers.toReversed()) {
    while (exceedsBudget() && server.tools.length > 1) {
      server.tools.pop();
      server.omittedTools += 1;
      trimmed = true;
    }
  }
  while (exceedsBudget() && servers.length > 1) {
    servers.pop();
    omittedServers += 1;
    trimmed = true;
  }
  return render();
};

const cutChars = (value: string, max: number): string =>
  Array.from(value).length <= max ? value : `${Array.from(value).slice(0, max).join("")}…`;

/** Cuts on a code-point boundary and says how much was dropped. */
const cutBytes = (
  value: string,
  max: number,
): { readonly text: string; readonly omitted: number } => {
  const bytes = byteLength(value);
  if (bytes <= max) return { text: value, omitted: 0 };
  let used = 0;
  let kept = "";
  for (const char of value) {
    const size = byteLength(char);
    if (used + size > max) break;
    used += size;
    kept += char;
  }
  return { text: `${kept}…[truncated ${bytes - used} bytes]`, omitted: bytes - used };
};

const endpointOf = (server: HarnessMcpServerConfig): string | undefined => {
  if (server.transport === "stdio") {
    const value = server.command.trim();
    if (value === "") return undefined;
    const base = value.split(/[\\/]/).pop() ?? value;
    return cutChars(base, MAX_ENDPOINT_CHARS);
  }
  try {
    const url = new URL(server.url);
    const keepPath = url.pathname
      .split("/")
      .every((segment) => segment === "" || !CREDENTIAL_SEGMENT.test(segment));
    return cutChars(keepPath ? `${url.origin}${url.pathname}` : url.origin, MAX_ENDPOINT_CHARS);
  } catch {
    return undefined;
  }
};

const statusOf = (failure: SharedMcpFailure): SharedMcpServerStatus => {
  switch (failure.code) {
    case "needs_auth":
      return "needs_auth";
    case "unreachable":
      return "unreachable";
    case "timed_out":
      return "timed_out";
    default:
      return "failed";
  }
};

const bounded = (
  input: SharedMcpCallInput,
  result: McpSchema.CallToolResult,
): typeof SharedMcpCallResult.Type => {
  const parts = result.content.map((part) =>
    part.type === "text" ? part.text : `[${part.type} content omitted]`,
  );
  const text = cutBytes(parts.join("\n"), MAX_TEXT_BYTES);
  const structured =
    result.structuredContent === undefined
      ? undefined
      : cutBytes(JSON.stringify(result.structuredContent), MAX_STRUCTURED_BYTES);
  return {
    serverId: input.serverId,
    tool: input.tool,
    isError: result.isError === true,
    text: text.text,
    ...(structured === undefined ? {} : { structuredText: structured.text }),
    omittedBytes: text.omitted + (structured?.omitted ?? 0),
  };
};

interface Resolved {
  readonly shell: OrchestrationV2ThreadShell;
  readonly threadId: McpInvocationContext.McpThreadCaller["threadId"];
  readonly selection: Readonly<Record<string, HarnessMcpServerConfig>>;
  /** The calling thread's worktree or its project root; never the server process cwd. */
  readonly checkout: string | undefined;
}

interface BaseSummary {
  readonly id: string;
  readonly name: string;
  readonly transport: HarnessMcpServerConfig["transport"];
  readonly endpoint?: string;
  readonly allowedTools: ReadonlyArray<string>;
  readonly allowedToolsOmitted?: number;
}

const make = Effect.fn("SharedMcpService.make")(function* () {
  const cache = yield* SharedMcpClientCache.SharedMcpClientCache;
  const oauth = yield* SharedMcpOAuth.SharedMcpOAuth;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const settingsService = yield* ServerSettings.ServerSettingsService;

  const resolve: (
    scope: McpInvocationContext.McpInvocationScope,
  ) => Effect.Effect<Resolved, SharedMcpFailure> = Effect.fn("SharedMcpService.resolve")(
    function* (scope) {
      const thread = scope.thread;
      if (thread === undefined) {
        return yield* invalid("Shared MCP servers are available to an agent inside a T3 thread.");
      }
      const shell = yield* threads
        .getThreadShell(thread.threadId)
        .pipe(Effect.mapError(() => invalid("The calling thread is unavailable.")));
      if (shell === null || shell.deletedAt !== null) {
        return yield* invalid("The calling thread is unavailable.");
      }
      // The credential may outlive a provider switch; never keep granting on it.
      if (shell.providerInstanceId !== thread.providerInstanceId) {
        return yield* invalid(
          "This MCP credential belongs to a previous provider for this thread. Send a new message and retry.",
        );
      }
      const settings = yield* settingsService.getSettings.pipe(
        Effect.mapError(() => invalid("This environment's settings are unavailable.")),
      );
      const project = yield* projects
        .getById(shell.projectId)
        .pipe(Effect.mapError(() => invalid("The calling thread's project is unavailable.")));
      return {
        shell,
        threadId: thread.threadId,
        selection: selectHarnessMcpServers(
          settings.harnessMcpServers,
          thread.providerInstanceId,
          shell.projectId,
        ),
        checkout:
          shell.worktreePath ?? (Option.isSome(project) ? project.value.workspaceRoot : undefined),
      } satisfies Resolved;
    },
  );

  /**
   * Discovery is asynchronous, and the user can change the thread while it runs.
   * Re-read the canonical shell and require the same live full-access context.
   */
  const assertFreshCaller = Effect.fn("SharedMcpService.assertFreshCaller")(function* (
    scope: McpInvocationContext.McpInvocationScope,
  ) {
    const thread = scope.thread;
    if (thread === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "Calling a shared MCP server needs a live T3 thread.",
      });
    }
    const shell = yield* threads.getThreadShell(thread.threadId).pipe(
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "The calling thread is unavailable.",
          }),
      ),
    );
    const live =
      shell !== null &&
      shell.deletedAt === null &&
      shell.providerInstanceId === thread.providerInstanceId &&
      shell.activeRunId !== null;
    if (!live || shell.runtimeMode !== "full-access" || shell.interactionMode !== "default") {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          "Calling a shared MCP server needs a live full-access thread with default interaction mode. Switch this thread to full access and retry.",
      });
    }
  });

  const selectionProblem = (
    selection: Resolved["selection"],
    serverId: string,
  ): SharedMcpFailure | undefined =>
    selection[serverId] === undefined
      ? new SharedMcpFailure({
          code: "not_selected",
          message: "This shared MCP server is not available to this agent's provider and project.",
        })
      : undefined;

  /**
   * The connection target for one server. An empty stdio cwd uses the calling thread's checkout, and
   * a server configured for sign-in is authorized here first, before any connection opens.
   */
  const targetOf = (
    serverId: string,
    server: HarnessMcpServerConfig,
    checkout: string | undefined,
  ): Effect.Effect<SharedMcpTarget, SharedMcpFailure> => {
    if (server.transport === "http") {
      const auth = server.auth;
      if (auth === undefined) {
        return Effect.succeed({
          serverId,
          transport: "http",
          url: server.url,
          command: "",
          args: [],
          cwd: checkout ?? "",
          credentialIdentity: "none",
        });
      }
      if (auth.kind !== "upstream-oauth") {
        return Effect.fail(invalid("This server's sign-in method is not supported."));
      }
      return Effect.gen(function* () {
        const grant = yield* oauth
          .authorize({ serverId, serverUrl: server.url })
          .pipe(Effect.mapError(() => needsAuth));
        // Configured sign-in never falls back to an anonymous connection.
        if (grant._tag !== "bearer") {
          return yield* new SharedMcpFailure({
            code: "needs_auth",
            message:
              grant._tag === "unavailable" && grant.reason === "expired"
                ? "This server's sign-in has expired. Sign in from Settings."
                : "This server is configured for sign-in but has no usable credential. Sign in from Settings.",
          });
        }
        return {
          serverId,
          transport: "http" as const,
          url: server.url,
          command: "",
          args: [],
          cwd: checkout ?? "",
          credentialIdentity: grant.credentialGeneration,
          authorizationHeader: grant.headerValue,
        };
      });
    }
    const cwd = server.cwd.trim() === "" ? checkout : server.cwd;
    return cwd === undefined
      ? Effect.fail(
          invalid(
            "This stdio server needs a working directory, and the calling thread has no checkout path.",
          ),
        )
      : Effect.succeed({
          serverId,
          transport: "stdio",
          url: "",
          command: server.command,
          args: [...server.args],
          cwd,
          credentialIdentity: "none",
        });
  };

  /** Retirement compares the configured server, not the per-thread resolved cwd. */
  const configuredDigest = (serverId: string, server: HarnessMcpServerConfig) =>
    SharedMcpClientCache.configuredServerDigest(serverId, server);

  const baseOf = (serverId: string, server: HarnessMcpServerConfig): BaseSummary => {
    const endpoint = endpointOf(server);
    return {
      id: cutChars(serverId, MAX_ID_CHARS),
      name: cutChars(server.name, MAX_NAME_CHARS),
      transport: server.transport,
      ...(endpoint === undefined ? {} : { endpoint }),
      allowedTools: server.allowedTools
        .slice(0, MAX_ALLOWED_TOOLS)
        .map((tool) => cutChars(tool, MAX_TOOL_NAME_CHARS)),
      ...(server.allowedTools.length > MAX_ALLOWED_TOOLS
        ? { allowedToolsOmitted: server.allowedTools.length - MAX_ALLOWED_TOOLS }
        : {}),
    };
  };

  const schemaSummary = (descriptor: McpSchema.Tool, maxBytes: number) => {
    const json = JSON.stringify(descriptor.inputSchema);
    return byteLength(json) > maxBytes
      ? { inputSchemaOmitted: true }
      : { inputSchema: descriptor.inputSchema as unknown };
  };

  const summarize = (
    discovered: ReadonlyArray<McpSchema.Tool>,
    server: HarnessMcpServerConfig,
    exactTool: string | undefined,
    toolQuery: string | undefined,
  ) => {
    const allowed = discovered.filter((tool) => harnessMcpToolAllowed(server, tool.name));
    const callable = allowed.filter((tool) => Array.from(tool.name).length <= MAX_TOOL_NAME_CHARS);
    const longNames = allowed.length - callable.length;
    const queried =
      toolQuery === undefined
        ? callable
        : callable.filter(
            (tool) =>
              tool.name.toLowerCase().includes(toolQuery.toLowerCase()) ||
              (tool.description ?? "").toLowerCase().includes(toolQuery.toLowerCase()),
          );
    const chosen =
      exactTool === undefined ? queried : queried.filter((tool) => tool.name === exactTool);
    const maxSchema = exactTool === undefined ? MAX_CATALOG_SCHEMA_BYTES : MAX_SCHEMA_BYTES;
    const omittedSchemas = chosen.filter(
      (tool) => byteLength(JSON.stringify(tool.inputSchema)) > maxSchema,
    ).length;
    const tools = chosen.slice(0, MAX_TOOLS_PER_SERVER).map((tool) => ({
      name: cutChars(tool.name, MAX_TOOL_NAME_CHARS),
      ...(tool.description === undefined
        ? {}
        : { description: cutChars(tool.description, MAX_DESCRIPTION_CHARS) }),
      ...schemaSummary(tool, maxSchema),
    }));
    const notes = [
      ...(allowed.length === discovered.length
        ? []
        : ["Some tools are outside this server's allowlist."]),
      ...(longNames === 0
        ? []
        : [`${longNames} tool names are too long to call and were left out.`]),
      ...(exactTool !== undefined && chosen.length === 0
        ? [`This server has no tool named ${cutChars(exactTool, MAX_TOOL_NAME_CHARS)}.`]
        : []),
      ...(omittedSchemas === 0
        ? []
        : ["Some parameters schemas are too large to return; pass `tool` to read one."]),
    ];
    return {
      status: "available" as SharedMcpServerStatus,
      tools,
      totalTools: allowed.length,
      omittedTools: Math.max(0, chosen.length - tools.length),
      ...(notes[0] === undefined ? {} : { note: notes[0] }),
    };
  };

  const listServer = (
    scope: McpInvocationContext.McpInvocationScope,
    serverId: string,
    server: HarnessMcpServerConfig,
    resolved: Resolved,
    probe: boolean,
    exactTool: string | undefined,
    toolQuery: string | undefined,
  ): Effect.Effect<typeof SharedMcpServerSummary.Type, SharedMcpFailure> => {
    const base = baseOf(serverId, server);
    if (!probe) {
      return Effect.succeed({
        ...base,
        status: "untested" as SharedMcpServerStatus,
        tools: [],
        totalTools: 0,
        omittedTools: 0,
      });
    }
    return Effect.gen(function* () {
      const firstTarget = yield* targetOf(serverId, server, resolved.checkout);
      const discovered = yield* cache.withUpstream(
        firstTarget,
        configuredDigest(serverId, server),
        (upstream) => upstream.tools(),
      );

      // Discovery can take time: re-authorize, then confirm the server is unchanged.
      const fresh = yield* resolve(scope);
      const problem = selectionProblem(fresh.selection, serverId);
      if (problem !== undefined) return yield* problem;
      const freshServer = fresh.selection[serverId]!;
      const freshTarget = yield* targetOf(serverId, freshServer, fresh.checkout);
      if (
        SharedMcpClientCache.sharedMcpCacheKey(freshTarget) !==
        SharedMcpClientCache.sharedMcpCacheKey(firstTarget)
      ) {
        return yield* invalid("The server configuration changed during the call. Retry.");
      }
      return {
        ...baseOf(serverId, freshServer),
        ...summarize(discovered, freshServer, exactTool, toolQuery),
      };
    }).pipe(
      Effect.catchTags({
        SharedMcpFailure: (failure) =>
          Effect.succeed({
            ...base,
            status: statusOf(failure),
            tools: [],
            totalTools: 0,
            omittedTools: 0,
            note: failure.message,
          }),
      }),
    );
  };

  const list: SharedMcpServiceShape["list"] = Effect.fn("SharedMcpService.list")(
    function* (scope, input) {
      const resolved = yield* resolve(scope);
      if (input.probe === true && input.serverId === undefined) {
        return yield* invalid(
          "Pass serverId to probe a server. Listing metadata contacts nothing.",
        );
      }
      if (input.tool !== undefined && input.serverId === undefined) {
        return yield* invalid("Pass serverId with probe: true to read one tool's schema.");
      }
      if (input.serverId !== undefined) {
        const problem = selectionProblem(resolved.selection, input.serverId);
        if (problem !== undefined) return yield* problem;
      }
      const ids = Object.keys(resolved.selection).sort();
      const chosen = input.serverId === undefined ? ids : [input.serverId];
      const servers = yield* Effect.forEach(
        chosen.slice(0, MAX_SERVERS),
        (id) =>
          listServer(
            scope,
            id,
            resolved.selection[id]!,
            resolved,
            input.probe === true,
            input.tool,
            input.toolQuery,
          ),
        { concurrency: 1 },
      );
      return boundedList({
        servers,
        ...(servers.length === chosen.length
          ? {}
          : { note: `Only the first ${MAX_SERVERS} servers are listed.` }),
      });
    },
  );

  const call: SharedMcpServiceShape["call"] = Effect.fn("SharedMcpService.call")(
    function* (scope, input) {
      const resolved = yield* resolve(scope);
      const server = resolved.selection[input.serverId];
      if (server === undefined) return yield* selectionProblem(resolved.selection, input.serverId)!;
      if (!harnessMcpToolAllowed(server, input.tool)) {
        return yield* new SharedMcpFailure({
          code: "tool_not_allowed",
          message: "This tool is outside the server's allowlist.",
        });
      }
      const target = yield* targetOf(input.serverId, server, resolved.checkout);
      return yield* cache.withUpstream(
        target,
        configuredDigest(input.serverId, server),
        (upstream) =>
          Effect.gen(function* () {
            const tools = yield* upstream.tools();
            const descriptor = tools.find((tool) => tool.name === input.tool);
            if (descriptor === undefined) {
              return yield* new SharedMcpFailure({
                code: "tool_not_found",
                message: "The server does not advertise this tool.",
              });
            }

            // Discovery can take time: re-authorize, then confirm config and grant.
            yield* assertFreshCaller(scope);
            const fresh = yield* resolve(scope);
            const problem = selectionProblem(fresh.selection, input.serverId);
            if (problem !== undefined) return yield* problem;
            const freshServer = fresh.selection[input.serverId]!;
            if (!harnessMcpToolAllowed(freshServer, input.tool)) {
              return yield* new SharedMcpFailure({
                code: "tool_not_allowed",
                message: "This tool is outside the server's allowlist.",
              });
            }
            const freshTarget = yield* targetOf(input.serverId, freshServer, fresh.checkout);
            if (
              SharedMcpClientCache.sharedMcpCacheKey(freshTarget) !==
              SharedMcpClientCache.sharedMcpCacheKey(target)
            ) {
              return yield* invalid("The server configuration changed during the call. Retry.");
            }

            // A failure is never retried: a side effect may already have happened.
            return bounded(input, yield* upstream.call(descriptor, input.arguments));
          }),
      );
    },
  );

  return SharedMcpService.of({ list, call });
});

export const layer = Layer.effect(SharedMcpService, make()).pipe(
  Layer.provide(SharedMcpClientCache.layer),
);
