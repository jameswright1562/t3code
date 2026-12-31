import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";

import * as SharedMcpConnector from "./SharedMcpConnector.ts";

/** A newline-delimited JSON-RPC MCP server, so the test owns a real process. */
const fixture = String.raw`
const readline = require("node:readline");
const fs = require("node:fs");
const pidFile = process.argv[2];
if (pidFile) fs.writeFileSync(pidFile, String(process.pid));
const tools = [
  { name: "echo", description: "Echo text.", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
  { name: "fail", description: "Always fails.", inputSchema: { type: "object", properties: {} } },
  { name: "huge", description: "Returns a lot of text.", inputSchema: { type: "object", properties: {} } }
];
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const readlineInterface = readline.createInterface({ input: process.stdin });
readlineInterface.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id === undefined) return;
  const reply = (result) => send({ jsonrpc: "2.0", id: message.id, result });
  switch (message.method) {
    case "initialize":
      return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1.0.0" } });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools });
    case "tools/call": {
      const name = message.params && message.params.name;
      if (name === "fail") return reply({ content: [{ type: "text", text: "upstream refused" }], isError: true });
      if (name === "huge") return reply({ content: [{ type: "text", text: "x".repeat(40000) }] });
      return reply({ content: [{ type: "text", text: String((message.params.arguments || {}).text || "") }] });
    }
    default:
      return send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
  }
});
readlineInterface.on("close", () => process.exit(0));
`;

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

it.live("lists, calls and closes an isolated stdio server", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-shared-mcp-" });
    const script = path.join(directory, "fixture.cjs");
    const pidFile = path.join(directory, "pid");
    yield* fs.writeFileString(script, fixture);

    const scope = yield* Scope.make();
    const connector = yield* SharedMcpConnector.SharedMcpConnector;
    const upstream = yield* connector
      .connect({
        serverId: "fixture",
        transport: "stdio",
        url: "",
        command: process.execPath,
        args: [script, pidFile],
        cwd: directory,
        credentialIdentity: "none",
      })
      .pipe(Effect.provideService(Scope.Scope, scope));

    const tools = yield* upstream.tools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(["echo", "fail", "huge"]);

    const echo = tools.find((tool) => tool.name === "echo");
    if (echo === undefined) return yield* Effect.die("echo tool missing");
    const echoed = yield* upstream.call(echo, { text: "hello" });
    expect(echoed.isError ?? false).toBe(false);
    expect(JSON.stringify(echoed.content)).toContain("hello");

    const fail = tools.find((tool) => tool.name === "fail");
    if (fail === undefined) return yield* Effect.die("fail tool missing");
    const failed = yield* upstream.call(fail, {});
    expect(failed.isError).toBe(true);

    const pid = Number.parseInt(yield* fs.readFileString(pidFile), 10);
    expect(isAlive(pid)).toBe(true);

    yield* Scope.close(scope, Exit.void);
    expect(isAlive(pid)).toBe(false);
  }).pipe(Effect.provide(Layer.mergeAll(SharedMcpConnector.layer, NodeServices.layer))),
);

it.live("reports an unreachable server instead of retrying", () =>
  Effect.gen(function* () {
    const connector = yield* SharedMcpConnector.SharedMcpConnector;
    const failure = yield* connector
      .connect({
        serverId: "missing",
        transport: "stdio",
        url: "",
        command: "/nonexistent/t3-shared-mcp-fixture",
        args: [],
        cwd: "/",
        credentialIdentity: "none",
      })
      .pipe(Effect.flip);
    expect(failure.code).toBe("unreachable");
    expect(failure.message).not.toContain("/nonexistent");
  }).pipe(Effect.provide(Layer.mergeAll(SharedMcpConnector.layer, NodeServices.layer))),
);
