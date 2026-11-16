import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Duration from "effect/Duration";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Scope from "effect/Scope";
import type { McpClientError, McpClientErrorReason } from "effect/ai/McpClientError";
import * as McpClient from "effect/ai/McpClient";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as McpSchema from "effect/ai/McpSchema";

import packageJson from "../../package.json" with { type: "json" };
import { SharedMcpFailure } from "./SharedMcpFailure.ts";

/** Discovery is bounded; a slow server fails instead of hanging the turn. */
const DISCOVERY_TIMEOUT = Duration.seconds(20);
/** One call is bounded too; a timeout means the outcome is unknown. */
const TOOL_TIMEOUT = "60 seconds";
const MAX_TOOL_PAGES = 4;
const MAX_TOOLS = 500;
// Effect types the adapter by its literal version; layer options accept the union.
const PROTOCOL = McpProtocol.v2025_06_18 as unknown as Parameters<
  typeof McpClient.layerHttp
>[0]["protocol"];

export interface SharedMcpTarget {
  readonly serverId: string;
  readonly transport: "http" | "stdio";
  readonly url: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /** Already resolved by the caller: a configured cwd or the calling thread's checkout. */
  readonly cwd: string;
  /** Opaque identity of the credential used, or `none`. Part of the cache key. */
  readonly credentialIdentity: string;
  /**
   * The bearer header for this connection, held in process memory only. Never part of the cache
   * key, a result, an error or a log line.
   */
  readonly authorizationHeader?: string;
}

export interface SharedMcpUpstream {
  readonly tools: () => Effect.Effect<ReadonlyArray<McpSchema.Tool>, SharedMcpFailure>;
  readonly call: (
    tool: McpSchema.Tool,
    args: Readonly<Record<string, unknown>> | undefined,
  ) => Effect.Effect<McpSchema.CallToolResult, SharedMcpFailure>;
}

export class SharedMcpConnector extends Context.Service<
  SharedMcpConnector,
  {
    readonly connect: (
      target: SharedMcpTarget,
    ) => Effect.Effect<SharedMcpUpstream, SharedMcpFailure, Scope.Scope>;
  }
>()("t3/mcp/SharedMcpConnector") {}

const failure = (
  code: SharedMcpFailure["code"],
  message: string,
  status?: number,
): SharedMcpFailure =>
  new SharedMcpFailure({ code, ...(status === undefined ? {} : { status }), message });

/** Fixed text only: never the upstream message, which can carry a URL or a secret. */
const classify = (error: McpClientError): SharedMcpFailure => {
  const reason: McpClientErrorReason = error.reason;
  switch (reason._tag) {
    case "HttpError":
      return reason.status === 401 || reason.status === 407
        ? failure(
            "needs_auth",
            "This server requires authentication that is missing or no longer valid. Sign in from Settings.",
            reason.status,
          )
        : failure("upstream_failed", "The server answered with an error status.", reason.status);
    case "TransportError":
      return failure("unreachable", "The server could not be reached.");
    case "TimeoutError":
      return failure("timed_out", "The call timed out. Its outcome is unknown.");
    case "ClosedError":
      return failure("closed", "The connection closed. Nothing was retried.");
    case "ProtocolError":
    case "ValidationError":
      return failure("protocol_error", "The server's reply did not match the MCP protocol.");
    case "UnsupportedError":
      return failure("unsupported", "The server does not support this MCP capability.");
    case "ConfigurationError":
      return failure("invalid", "This server's configuration is invalid.");
    case "LimitError":
    case "ToolError":
      return failure("upstream_failed", "The MCP server request failed.");
    default:
      return failure("upstream_failed", "The MCP server request failed.");
  }
};

const upstreamOf = (client: McpClient.McpClient): SharedMcpUpstream => ({
  tools: () =>
    client
      .listTools({
        timeout: DISCOVERY_TIMEOUT,
        limits: { maxPages: MAX_TOOL_PAGES, maxItems: MAX_TOOLS },
      })
      .pipe(Effect.mapError(classify)),
  call: (tool, args) =>
    client
      .callTool({ tool, arguments: args ?? {} }, { timeout: TOOL_TIMEOUT })
      .pipe(Effect.mapError(classify)),
});

const make = Effect.fn("SharedMcpConnector.make")(function* () {
  // Captured at construction so `connect` needs no transport services per call.
  const httpClient = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const clientLayer = (
    target: SharedMcpTarget,
  ): Layer.Layer<
    McpClient.McpClient,
    McpClientError,
    ChildProcessSpawner.ChildProcessSpawner | HttpClient.HttpClient
  > => {
    const options = {
      name: "T3 Code",
      version: packageJson.version,
      timeout: DISCOVERY_TIMEOUT,
      discoveryLimits: { maxPages: MAX_TOOL_PAGES, maxItems: MAX_TOOLS },
      protocol: PROTOCOL,
    };
    if (target.transport === "http") {
      return McpClient.layerHttp({
        ...options,
        url: target.url,
        ...(target.authorizationHeader === undefined
          ? {}
          : { headers: { authorization: target.authorizationHeader } }),
      });
    }
    return McpClient.layerStdio({
      ...options,
      // The configured cwd or the calling thread's checkout; never the server process cwd.
      command: ChildProcess.make(target.command, [...target.args], { cwd: target.cwd }),
    });
  };

  return SharedMcpConnector.of({
    connect: Effect.fn("SharedMcpConnector.connect")(function* (target: SharedMcpTarget) {
      const layer = clientLayer(target);
      const context = yield* Layer.build(layer).pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError(classify),
      );
      return upstreamOf(Context.get(context, McpClient.McpClient));
    }),
  });
});

export const layer = Layer.effect(SharedMcpConnector, make()).pipe(
  Layer.provide(Layer.mergeAll(FetchHttpClient.layer, NodeServices.layer)),
);
