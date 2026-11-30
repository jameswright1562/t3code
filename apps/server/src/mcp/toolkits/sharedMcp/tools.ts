import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema } from "effect/ai";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as SharedMcpService from "../../SharedMcpService.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  SharedMcpService.SharedMcpService,
];

const ListTool = Tool.make("t3_mcp_shared_list", {
  description:
    "List the shared MCP servers the user made available to this agent. Metadata only: no server is contacted, and a server stays `untested` until it is probed or called. Pass `serverId` with `probe: true` to contact one server and see whether it is `available`, `needs_auth`, `unreachable` or `failed`, and which tools it has with their parameters schemas. Probing needs a live full-access thread with default interaction mode. `toolQuery` narrows a probed catalog; `tool` returns one exact tool schema. Call a tool with `t3_mcp_shared_call`.",
  parameters: Schema.Struct({
    serverId: Schema.optional(
      Schema.String.annotate({ description: "One server id. Required to probe." }),
    ),
    probe: Schema.optional(
      Schema.Boolean.annotate({
        description: "Contact this server. Needs serverId and full access.",
      }),
    ),
    toolQuery: Schema.optional(
      Schema.String.annotate({
        description: "With probe: only tools whose name or description contains this text.",
      }),
    ),
    tool: Schema.optional(
      Schema.String.annotate({
        description: "With probe: one exact tool name, returning that tool's parameters schema.",
      }),
    ),
  }),
  success: SharedMcpService.SharedMcpListResult,
  failure: OrchestratorMcpFailure,
  dependencies,
})
  .annotate(Tool.Title, "List shared MCP servers")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  // Both tools act as the calling thread, whose grants decide which servers it may reach.
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const CallTool = Tool.make("t3_mcp_shared_call", {
  description:
    "Call one tool on a shared MCP server through T3. Use the exact tool name and its parameters schema from `t3_mcp_shared_list` with `probe: true`. Needs a live full-access thread with default interaction mode. T3 never trusts the server's own read-only hints, so treat every call as a real side effect. A failed, timed-out or unauthenticated call is not retried: its outcome may be unknown.",
  parameters: Schema.Struct({
    serverId: Schema.String.annotate({ description: "Server id from t3_mcp_shared_list." }),
    tool: Schema.String.annotate({ description: "Exact tool name the server advertises." }),
    arguments: Schema.optional(
      Schema.Record(Schema.String, Schema.Unknown).annotate({
        description: "Arguments object for that tool.",
      }),
    ),
  }),
  success: SharedMcpService.SharedMcpCallResult,
  failure: OrchestratorMcpFailure,
  dependencies,
})
  .annotate(Tool.Title, "Call a shared MCP tool")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const SharedMcpToolkit = Toolkit.make(ListTool, CallTool);
