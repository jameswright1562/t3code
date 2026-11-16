import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import type { SharedMcpFailure } from "../../SharedMcpFailure.ts";
import * as SharedMcpService from "../../SharedMcpService.ts";
import { SharedMcpToolkit } from "./tools.ts";

type FailureCode = SharedMcpFailure["code"];

/** Shared MCP failures map onto the existing wire error; no new contract here. */
const wireCode = (code: FailureCode): OrchestratorMcpFailure["code"] => {
  switch (code) {
    case "not_selected":
    case "tool_not_allowed":
    case "needs_auth":
      return "capability_denied";
    case "tool_not_found":
    case "invalid_arguments":
    case "invalid":
      return "invalid_request";
    default:
      return "orchestration_error";
  }
};

const toMcpFailure = (
  failure: SharedMcpFailure | OrchestratorMcpFailure,
): OrchestratorMcpFailure =>
  failure._tag === "OrchestratorMcpFailure"
    ? failure
    : new OrchestratorMcpFailure({ code: wireCode(failure.code), message: failure.message });

type ListInput = Parameters<SharedMcpService.SharedMcpService["Service"]["list"]>[1];

const metadataList = McpToolAccess.readsAsCaller((input: ListInput) =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    if (!scope.capabilities.has("orchestration")) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "This credential cannot use shared MCP servers.",
      });
    }
    const service = yield* SharedMcpService.SharedMcpService;
    return yield* service.list(scope, input).pipe(Effect.mapError(toMcpFailure));
  }),
);

const externalList = McpToolAccess.callsExternal((input: ListInput) =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const service = yield* SharedMcpService.SharedMcpService;
    return yield* service.list(scope, input).pipe(Effect.mapError(toMcpFailure));
  }),
);

const handlers = {
  t3_mcp_shared_list: McpToolAccess.either(
    (input: ListInput) => input.probe === true,
    externalList,
    metadataList,
  ),
  t3_mcp_shared_call: McpToolAccess.callsExternal((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* SharedMcpService.SharedMcpService;
      return yield* service.call(scope, input).pipe(Effect.mapError(toMcpFailure));
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof SharedMcpToolkit.tools>;

export const layer = McpToolAccess.toLayer(SharedMcpToolkit, handlers);
