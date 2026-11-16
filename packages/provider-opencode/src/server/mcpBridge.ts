import { Effect, Schema } from "effect";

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
  readonly remove: (input: {
    readonly server: string;
    readonly location: { readonly directory: string };
  }) => Effect.Effect<void, McpBridgeCallError>;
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

/**
 * Waits for the runtime to finish connecting one server. Bounded, so a stuck handshake reports
 * `pending` instead of delaying the turn; no upstream text is returned.
 */
export const awaitMcpServer = (
  client: McpBridgeClient,
  target: McpBridgeTarget,
  attempts: number = READINESS_ATTEMPTS,
): Effect.Effect<McpServerState> =>
  Effect.gen(function* () {
    let state = yield* readMcpServer(client, target);
    for (let attempt = 1; attempt < attempts && state === "pending"; attempt++) {
      yield* Effect.sleep(READINESS_INTERVAL);
      state = yield* readMcpServer(client, target);
    }
    return state;
  });

/** Removes only the name it is given. A missing server is success, so cleanup is idempotent. */
export const removeMcpServer = (
  client: McpBridgeClient,
  target: McpBridgeTarget,
): Effect.Effect<void> =>
  Effect.suspend(() =>
    client.remove({ server: target.name, location: { directory: target.directory } }),
  ).pipe(Effect.timeout("5 seconds"), Effect.ignore);
