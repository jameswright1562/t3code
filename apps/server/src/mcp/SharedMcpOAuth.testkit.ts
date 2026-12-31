import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SharedMcpOAuth from "./SharedMcpOAuth.ts";

export type Authorize = SharedMcpOAuth.SharedMcpOAuthShape["authorize"];

/**
 * A fake for code paths that must not reach the credential store. Every call the caller was not
 * expected to make dies, so a stray keychain read or sign-in surfaces as a failing test.
 */
export const layerFake = (
  input: {
    readonly authorize?: Authorize;
    readonly changes?: Stream.Stream<SharedMcpOAuth.CredentialChange>;
  } = {},
): Layer.Layer<SharedMcpOAuth.SharedMcpOAuth> =>
  Layer.succeed(
    SharedMcpOAuth.SharedMcpOAuth,
    SharedMcpOAuth.SharedMcpOAuth.of({
      status: () => Effect.die("status is not expected in this test"),
      start: () => Effect.die("start is not expected in this test"),
      complete: () => Effect.die("complete is not expected in this test"),
      failPending: () => Effect.die("failPending is not expected in this test"),
      cancel: () => Effect.die("cancel is not expected in this test"),
      revoke: () => Effect.die("revoke is not expected in this test"),
      authorize: input.authorize ?? (() => Effect.die("authorize is not expected in this test")),
      changes: input.changes ?? Stream.empty,
    }),
  );
