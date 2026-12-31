import { Effect, Option, Schema } from "effect";

/**
 * Readiness of one runtime MCP server on OpenCode 2.3. `failed` and `needs_auth` are final until the
 * server is re-added, so polling stops on every state except `pending`.
 */
export type McpServerState =
  | "connected"
  | "pending"
  | "disabled"
  | "failed"
  | "needs_auth"
  | "missing";

export interface McpBridgeTarget {
  readonly name: string;
  readonly directory: string;
}

interface McpListEntry {
  readonly name: string;
  readonly status: { readonly status: string };
}

interface McpListResult {
  readonly data: ReadonlyArray<McpListEntry>;
}

/** A failed management call. The runtime's own message is dropped. */
export class McpBridgeCallError extends Schema.TaggedError<McpBridgeCallError>()(
  "McpBridgeCallError",
  {
    message: Schema.String,
  },
) {}

export interface McpBridgeClient {
  readonly list: (input: {
    readonly location: { readonly directory: string };
  }) => Effect.Effect<McpListResult, McpBridgeCallError>;
}

/** Coerces an unknown status tag to a state. Anything unrecognised is not proof of connection. */
const stateOf = (status: string | undefined): McpServerState => {
  switch (status) {
    case "connected":
    case "pending":
    case "disabled":
    case "failed":
    case "needs_auth":
      return status;
    default:
      return "failed";
  }
};

/** Reads the server's state at one Location. A list failure proves nothing, so it reads as missing. */
export const readMcpServer = (
  client: McpBridgeClient,
  target: McpBridgeTarget,
): Effect.Effect<McpServerState> =>
  Effect.suspend(() => client.list({ location: { directory: target.directory } })).pipe(
    Effect.map((result) => {
      const entry = result.data.find((server) => server.name === target.name);
      return entry === undefined ? ("missing" as const) : stateOf(entry.status?.status);
    }),
    Effect.catchCause(() => Effect.succeed("missing" as const)),
  );

const READINESS_ATTEMPTS = 8;
const READINESS_INTERVAL = "100 millis";
/** The same bound the adapter puts on every other management call. */
const READINESS_TIMEOUT = "5 seconds";

/**
 * Waits for the runtime to finish connecting one server. The whole wait, including every list call,
 * is bounded, so a stuck handshake or a list that never answers reports `pending` instead of
 * delaying the turn; no upstream text is returned.
 */
export const awaitMcpServer = Effect.fn("awaitMcpServer")(function* (
  client: McpBridgeClient,
  target: McpBridgeTarget,
  attempts: number = READINESS_ATTEMPTS,
) {
  const wait = Effect.gen(function* () {
    let state = yield* readMcpServer(client, target);
    for (let attempt = 1; attempt < attempts && state === "pending"; attempt++) {
      yield* Effect.sleep(READINESS_INTERVAL);
      state = yield* readMcpServer(client, target);
    }
    return state;
  });
  return yield* wait.pipe(
    Effect.timeoutOption(READINESS_TIMEOUT),
    Effect.map(Option.getOrElse(() => "pending" as const)),
  );
});
