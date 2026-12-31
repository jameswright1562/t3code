import { expect, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { HarnessMcpAuthError } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { HttpClient, HttpClientRequest, HttpRouter, HttpServerResponse } from "effect/http";
import * as ServerHttp from "../../http.ts";
import type { SharedMcpOAuthShape } from "../SharedMcpOAuth.ts";
import { callback } from "./SharedMcpOAuthHttp.ts";
import { MCP_UPSTREAM_CALLBACK_PATH } from "./paths.ts";

const CODE = "authorization-code-that-must-not-leak";
const STATE = "state-value-that-must-not-leak";

const unused = <A, E, R>(): Effect.Effect<A, E, R> => Effect.die("not used by the callback");

const fakeOAuth = (overrides: Partial<SharedMcpOAuthShape>): SharedMcpOAuthShape => ({
  status: () => unused(),
  start: () => unused(),
  complete: () => unused(),
  failPending: () => unused(),
  cancel: () => unused(),
  revoke: () => unused(),
  authorize: () => unused(),
  changes: Stream.empty,
  ...overrides,
});

interface CallbackResult {
  readonly status: number;
  readonly body: string;
  readonly serverSpans: ReadonlyArray<string>;
  readonly logs: ReadonlyArray<string>;
}

const requestCallback = (oauth: SharedMcpOAuthShape, query: string) =>
  Effect.gen(function* () {
    const serverSpans: Array<string> = [];
    const logs: Array<string> = [];
    const logger = Logger.make(({ message }) => {
      logs.push(
        Array.isArray(message) ? message.map((part) => String(part)).join(" ") : String(message),
      );
    });
    const layerTracer = Layer.succeed(
      Tracer.Tracer,
      Tracer.make({
        span: (options) => {
          if (options.kind === "server") serverSpans.push(options.name);
          return new Tracer.NativeSpan(options);
        },
      }),
    );
    const layerRoutes = Layer.effectDiscard(
      Effect.gen(function* () {
        const router = yield* HttpRouter.HttpRouter;
        yield* router.add("GET", MCP_UPSTREAM_CALLBACK_PATH, (request) => callback(oauth)(request));
        // A traced control path proves the span collector works.
        yield* router.add("GET", "/api/environment", HttpServerResponse.empty());
      }),
    );
    const services = yield* Layer.build(
      HttpRouter.serve(layerRoutes, { disableListenLog: true }).pipe(
        ServerHttp.withUntracedRequests,
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provide(layerTracer),
        Layer.provide(Logger.layer([logger], { mergeWithExisting: false })),
      ),
    );
    const client = Context.get(services, HttpClient.HttpClient);

    const response = yield* client.execute(
      HttpClientRequest.get(`${MCP_UPSTREAM_CALLBACK_PATH}${query}`),
    );
    const body = yield* response.text;
    const control = yield* client.execute(HttpClientRequest.get("/api/environment"));

    return {
      status: response.status,
      body,
      serverSpans,
      logs,
      controlStatus: control.status,
    } satisfies CallbackResult & { readonly controlStatus: number };
  }).pipe(Effect.provide(NodeServices.layer));

const expectNoSecrets = (result: {
  readonly body: string;
  readonly logs: ReadonlyArray<string>;
}) => {
  expect(result.body).not.toContain(CODE);
  expect(result.body).not.toContain(STATE);
  for (const line of result.logs) {
    expect(line).not.toContain(CODE);
    expect(line).not.toContain(STATE);
  }
};

it.effect("completes a callback without echoing the code or the state", () =>
  Effect.gen(function* () {
    const completed: Array<string> = [];
    const result = yield* requestCallback(
      fakeOAuth({
        complete: (input) =>
          Effect.sync(() => {
            completed.push(`${input.state}:${input.code}:${input.callbackOrigin}`);
            return { serverId: "github" };
          }),
      }),
      `?code=${CODE}&state=${STATE}`,
    );

    expect(result.status).toBe(200);
    expect(result.body).toContain("now signed in");
    expectNoSecrets(result);
    expect(completed).toHaveLength(1);
    // The origin the browser reached is bound here, not the UI's origin.
    expect(completed[0]).toMatch(new RegExp(`^${STATE}:${CODE}:http://[^/]+$`, "u"));
  }),
);

it.effect("keeps the callback path out of HTTP server spans", () =>
  Effect.gen(function* () {
    const result = yield* requestCallback(
      fakeOAuth({ complete: () => Effect.succeed({ serverId: "github" }) }),
      `?code=${CODE}&state=${STATE}`,
    );

    expect(result.controlStatus).toBe(204);
    expect(result.serverSpans).toEqual(["GET"]);
  }),
);

it.effect("reports a declined sign-in and closes the pending flow", () =>
  Effect.gen(function* () {
    const failures: Array<string> = [];
    const result = yield* requestCallback(
      fakeOAuth({
        failPending: (input) =>
          Effect.sync(() => {
            failures.push(`${input.state}:${input.reason}`);
          }),
      }),
      `?error=access_denied&state=${STATE}`,
    );

    expect(result.status).toBe(400);
    expect(result.body).toContain("Sign-in was declined");
    expect(failures).toEqual([`${STATE}:flow_cancelled`]);
    expectNoSecrets(result);
  }),
);

it.effect("refuses an incomplete callback without touching the exchange", () =>
  Effect.gen(function* () {
    let completed = 0;
    const result = yield* requestCallback(
      fakeOAuth({
        complete: () => {
          completed += 1;
          return Effect.succeed({ serverId: "github" });
        },
      }),
      `?state=${STATE}`,
    );

    expect(result.status).toBe(400);
    expect(result.body).toContain("incomplete");
    expect(completed).toBe(0);
    expectNoSecrets(result);
  }),
);

it.effect("answers a failed exchange with fixed text", () =>
  Effect.gen(function* () {
    const result = yield* requestCallback(
      fakeOAuth({
        complete: () =>
          Effect.fail(
            new HarnessMcpAuthError({
              reason: "exchange_failed",
              message: "Sign-in could not be completed.",
            }),
          ),
      }),
      `?code=${CODE}&state=${STATE}`,
    );

    expect(result.status).toBe(400);
    expect(result.body).toContain("Sign-in could not be completed.");
    expectNoSecrets(result);
  }),
);

it.effect("answers a defect in the exchange without carrying the request", () =>
  Effect.gen(function* () {
    const result = yield* requestCallback(
      fakeOAuth({ complete: () => Effect.die(new Error(`boom ${CODE} ${STATE}`)) }),
      `?code=${CODE}&state=${STATE}`,
    );

    expect(result.status).toBe(400);
    expect(result.body).toContain("could not be completed");
    expectNoSecrets(result);
  }),
);

it.effect("serves the callback from no other path", () => {
  const oauth = fakeOAuth({ complete: () => Effect.succeed({ serverId: "github" }) });
  return Effect.gen(function* () {
    const layerRoutes = Layer.effectDiscard(
      Effect.gen(function* () {
        const router = yield* HttpRouter.HttpRouter;
        yield* router.add("GET", MCP_UPSTREAM_CALLBACK_PATH, (request) => callback(oauth)(request));
      }),
    );
    const services = yield* Layer.build(
      HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provide(NodeServices.layer),
      ),
    );
    const client = Context.get(services, HttpClient.HttpClient);
    const response = yield* client.execute(
      HttpClientRequest.get(`/nope?code=${CODE}&state=${STATE}`),
    );
    const body = yield* response.text;

    expect(response.status).toBe(404);
    expect(body).not.toContain(CODE);
    expect(body).not.toContain(STATE);
  }).pipe(Effect.provide(NodeServices.layer));
});
