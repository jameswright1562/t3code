// @effect-diagnostics nodeBuiltinImport:off -- a real local HTTP fixture, not an Effect-managed client
import * as NodeHttp from "node:http";
import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

import * as SharedMcpConnector from "./SharedMcpConnector.ts";

interface Reply {
  readonly jsonrpc: "2.0";
  readonly id: number | string;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

class FixtureError extends Schema.TaggedError<FixtureError>()("FixtureError", {
  detail: Schema.String,
}) {}
const fixtureError = (cause: unknown) =>
  new FixtureError({ detail: cause instanceof Error ? cause.name : typeof cause });

const respond = (response: NodeHttp.ServerResponse, body: Reply | undefined) => {
  if (body === undefined) {
    response.writeHead(202).end();
    return;
  }
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
};

const handle = async (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
  const chunks: Array<Buffer> = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const message = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
    id?: number | string;
    method?: string;
    params?: { name?: string; arguments?: Record<string, unknown> };
  };
  if (message.id === undefined) {
    // notifications/initialized and friends.
    respond(response, undefined);
    return;
  }
  const id = message.id;
  switch (message.method) {
    case "initialize":
      respond(response, {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "http-fixture", version: "1.0.0" },
        },
      });
      return;
    case "ping":
      respond(response, { jsonrpc: "2.0", id, result: {} });
      return;
    case "tools/list":
      respond(response, {
        jsonrpc: "2.0",
        id,
        result: {
          tools: [
            {
              name: "echo",
              description: "Echo text.",
              inputSchema: {
                type: "object",
                properties: { text: { type: "string" } },
                required: ["text"],
              },
            },
          ],
        },
      });
      return;
    case "tools/call":
      respond(response, {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: String(message.params?.arguments?.text ?? "") }],
        },
      });
      return;
    default:
      respond(response, {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Method not found" },
      });
  }
};

const withServer = <A, E, R>(use: (url: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        new Promise<{ url: string; close: () => Promise<void> }>((resolve, reject) => {
          const server = NodeHttp.createServer((request, response) => {
            handle(request, response).catch(() => response.writeHead(500).end());
          });
          server.on("clientError", (_error, socket) => socket.destroy());
          server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (address === null || typeof address === "string") {
              reject(new FixtureError({ detail: "no port" }));
              return;
            }
            resolve({
              url: `http://127.0.0.1:${address.port}/mcp`,
              close: () => new Promise((done) => server.close(() => done())),
            });
          });
        }),
      catch: fixtureError,
    }),
    (started) =>
      Effect.tryPromise({
        try: async () => {
          await started.close();
        },
        catch: fixtureError,
      }).pipe(Effect.orDie),
  ).pipe(Effect.flatMap((started) => use(started.url)));

it.live("lists and calls a real HTTP MCP server, then closes its scope", () =>
  withServer((url) =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const connector = yield* SharedMcpConnector.SharedMcpConnector.pipe(
        Effect.provideService(Scope.Scope, scope),
      );
      const upstream = yield* connector.connect({
        serverId: "http-fixture",
        transport: "http",
        url,
        command: "",
        args: [],
        cwd: "",
        credentialIdentity: "none",
      });
      const tools = yield* upstream.tools();
      expect(tools.map((tool) => tool.name)).toEqual(["echo"]);
      expect(tools[0]?.inputSchema).toMatchObject({ required: ["text"] });
      const result = yield* upstream.call(tools[0]!, { text: "hello" });
      expect(result.content).toEqual([{ type: "text", text: "hello" }]);
      yield* Scope.close(scope, Exit.void);
    }),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(SharedMcpConnector.layer, FetchHttpClient.layer, NodeServices.layer),
    ),
  ),
);
