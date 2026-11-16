import * as Schema from "effect/Schema";

/** Bounded categories for a shared MCP failure. Never carry upstream text or URLs. */
const sharedMcpFailureCodes = [
  "not_selected",
  "tool_not_allowed",
  "tool_not_found",
  "invalid_arguments",
  "needs_auth",
  "unreachable",
  "timed_out",
  "closed",
  "upstream_failed",
  "protocol_error",
  "unsupported",
  "invalid",
] as const;

export class SharedMcpFailure extends Schema.TaggedError<SharedMcpFailure>()("SharedMcpFailure", {
  code: Schema.Literals(sharedMcpFailureCodes),
  message: Schema.String,
  /** An upstream HTTP status, when one exists. */
  status: Schema.optionalKey(Schema.Number),
}) {}
