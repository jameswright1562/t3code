import { EnvironmentHttpApi } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { HttpServerResponse } from "effect/http";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import type { HttpServerRequest } from "effect/http";
import * as Option from "effect/Option";
import { requestUrl } from "../../requestUrl.ts";
import { SharedMcpOAuth, type SharedMcpOAuthShape } from "../SharedMcpOAuth.ts";
import { MCP_UPSTREAM_CALLBACK_PATH } from "./paths.ts";

/**
 * Pages are generated here rather than fetched, so the callback never loads an external resource
 * and never reflects request text back into the document.
 */
const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  pragma: "no-cache",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
} as const;

const escapeHtml = (value: string): string =>
  value.replace(
    /[&<>"']/gu,
    (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ??
      character,
  );

const documentOf = (title: string, message: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
  `<title>${escapeHtml(title)}</title></head>` +
  `<body style="font-family: system-ui, sans-serif; margin: 3rem auto; max-width: 32rem;">` +
  `<h1 style="font-size:1.25rem">${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>` +
  `<p>You can close this tab and return to T3 Code.</p></body></html>`;

const page = (title: string, message: string, status: number) =>
  HttpServerResponse.text(documentOf(title, message), { status, headers: PAGE_HEADERS });

const refused = (message: string) => page("Sign-in did not finish", message, 400);

/**
 * Node reports the query in the request URL, so the handler binds the callback origin before
 * reading `code` or `state`, and answers every refusal with fixed text. Nothing here logs, and no
 * part of the query is echoed into the document, so an authorization code cannot reach a log line
 * or a span.
 */
const handleCallback =
  (oauth: SharedMcpOAuthShape) => (request: HttpServerRequest.HttpServerRequest) =>
    Effect.gen(function* () {
      const url = requestUrl(request);
      if (Option.isNone(url)) {
        return refused("This environment could not read the sign-in response.");
      }
      const target = url.value;
      if (target.pathname !== MCP_UPSTREAM_CALLBACK_PATH) {
        return refused("This environment does not serve that sign-in address.");
      }

      const state = target.searchParams.get("state");
      const code = target.searchParams.get("code");
      const error = target.searchParams.get("error");

      if (error !== null) {
        if (state !== null && state !== "") {
          yield* oauth.failPending({
            state,
            reason: error === "access_denied" ? "flow_cancelled" : "authorization_failed",
          });
        }
        return refused(
          error === "access_denied"
            ? "Sign-in was declined."
            : "This server refused the sign-in request.",
        );
      }
      if (state === null || code === null || state === "" || code === "") {
        return refused("This sign-in response is incomplete. Start again.");
      }

      const completed = yield* oauth
        .complete({ state, code, callbackOrigin: target.origin })
        .pipe(Effect.result);
      return completed._tag === "Success"
        ? page("Sign-in complete", "This environment is now signed in.", 200)
        : refused(completed.failure.message);
    });

/**
 * The route body. A defect here must not surface as an error carrying the request, so it is
 * answered plainly instead.
 */
export const callback =
  (oauth: SharedMcpOAuthShape) => (request: HttpServerRequest.HttpServerRequest) =>
    handleCallback(oauth)(request).pipe(
      Effect.catchDefect(() => Effect.succeed(refused("This sign-in could not be completed."))),
    );

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "mcpUpstreamOAuth",
  Effect.fnUntraced(function* (handlers) {
    const oauth = yield* SharedMcpOAuth;
    return handlers.handleRaw("callback", ({ request }) => callback(oauth)(request));
  }),
);
