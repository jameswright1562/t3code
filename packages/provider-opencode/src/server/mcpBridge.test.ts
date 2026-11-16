import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import { awaitMcpServer, McpBridgeCallError, readMcpServer, removeMcpServer } from "./mcpBridge.ts";

const target = { name: "t3-code-thread_1", directory: "/work" };

interface FakeList {
  readonly data: ReadonlyArray<{
    readonly name: string;
    readonly status: { readonly status: string };
  }>;
}

/** Serves one list result per call, repeating the last, and records what the bridge asked for. */
const fakeClient = (options: {
  readonly states: ReadonlyArray<string>;
  readonly listFails?: boolean;
  readonly removeFails?: boolean;
}) => {
  const lists: Array<{ readonly location: { readonly directory: string } }> = [];
  const removals: Array<{ readonly server: string; readonly location: { directory: string } }> = [];
  let index = 0;
  const client = {
    list: (input: { readonly location: { readonly directory: string } }) => {
      lists.push(input);
      const status = options.states[Math.min(index, options.states.length - 1)];
      index += 1;
      return options.listFails === true
        ? Effect.fail(new McpBridgeCallError({ message: "list failed" }))
        : Effect.succeed<FakeList>({
            data: status === undefined ? [] : [{ name: target.name, status: { status } }],
          });
    },
    remove: (input: {
      readonly server: string;
      readonly location: { readonly directory: string };
    }) => {
      removals.push(input);
      return options.removeFails === true
        ? Effect.fail(new McpBridgeCallError({ message: "remove failed" }))
        : Effect.void;
    },
  };
  return { client, lists, removals };
};

describe("OpenCode MCP bridge", () => {
  it.effect("reads each runtime status and never treats an unknown one as connected", () =>
    Effect.gen(function* () {
      for (const [state, expected] of [
        ["connected", "connected"],
        ["pending", "pending"],
        ["disabled", "disabled"],
        ["failed", "failed"],
        ["needs_auth", "needs_auth"],
        ["something-new", "failed"],
      ] as const) {
        const fake = fakeClient({ states: [state] });
        expect(yield* readMcpServer(fake.client, target)).toBe(expected);
      }
      const absent = fakeClient({ states: [] });
      expect(yield* readMcpServer(absent.client, target)).toBe("missing");
    }),
  );

  it.effect("reports missing when the Location cannot be listed", () =>
    Effect.gen(function* () {
      const fake = fakeClient({ states: ["connected"], listFails: true });
      expect(yield* readMcpServer(fake.client, target)).toBe("missing");
    }),
  );

  it.effect("waits for a pending server to connect", () =>
    Effect.gen(function* () {
      const fake = fakeClient({ states: ["pending", "pending", "connected"] });
      const fiber = yield* Effect.forkChild(awaitMcpServer(fake.client, target));
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(fiber)).toBe("connected");
      expect(fake.lists).toHaveLength(3);
      expect(fake.lists[0]?.location.directory).toBe("/work");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("stops at the first final state instead of reconnecting it", () =>
    Effect.gen(function* () {
      const fake = fakeClient({ states: ["needs_auth", "connected"] });
      expect(yield* awaitMcpServer(fake.client, target)).toBe("needs_auth");
      expect(fake.lists).toHaveLength(1);
    }),
  );

  it.effect("gives up after its bounded attempts and reports pending", () =>
    Effect.gen(function* () {
      const fake = fakeClient({ states: ["pending"] });
      const fiber = yield* Effect.forkChild(awaitMcpServer(fake.client, target));
      yield* TestClock.adjust("2 seconds");
      expect(yield* Fiber.join(fiber)).toBe("pending");
      expect(fake.lists).toHaveLength(8);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("removes exactly the name it owns and tolerates a failure", () =>
    Effect.gen(function* () {
      const fake = fakeClient({ states: [], removeFails: true });
      yield* removeMcpServer(fake.client, target);
      expect(fake.removals).toEqual([{ server: target.name, location: { directory: "/work" } }]);
    }),
  );
});
