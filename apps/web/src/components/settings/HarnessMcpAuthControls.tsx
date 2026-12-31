import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import type { EnvironmentId, HarnessMcpAuthConfig, HarnessMcpAuthStatus } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { type MessageResolver } from "~/i18n/messages";
import { usePreparedConnection } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { serverEnvironment } from "~/state/server";
import { requestConfirmDialog } from "~/confirmDialog";
import { readLocalApi } from "~/localApi";
import { Button } from "../ui/button";
import { mcpAuthCallbackBaseUrl } from "./mcpAuthOrigin";

const stateLabel = (status: HarnessMcpAuthStatus, resolve: MessageResolver): string => {
  switch (status.state) {
    case "not_configured":
      return resolve(msg("This server does not use upstream sign-in."));
    case "signed_out":
    case "needs_sign_in":
      return resolve(msg("Not signed in."));
    case "signed_in":
      return resolve(msg("Signed in."));
    case "expired":
      return resolve(msg("The sign-in expired. Sign in again."));
    case "unsupported_platform":
      return resolve(
        msg("Sign-in needs the macOS keychain, which this environment does not have."),
      );
    case "keychain_unavailable":
      return resolve(msg("The keychain refused access to the stored credential."));
  }
};

/**
 * Sign-in is only ever started here, by a person. Agents and gateway calls can report that a
 * server needs credentials, but they never open a browser or start a registration.
 */
export function HarnessMcpAuthControls({
  environmentId,
  serverId,
  auth,
  onChange,
  disabled,
}: {
  environmentId: EnvironmentId;
  serverId: string;
  auth: HarnessMcpAuthConfig | undefined;
  onChange: (auth: HarnessMcpAuthConfig | undefined) => void;
  disabled?: boolean;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [flow, setFlow] = useState<{ flowId: string; authorizationUrl: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const prepared = usePreparedConnection(environmentId);
  const redirectBaseUrl = prepared._tag === "Some" ? mcpAuthCallbackBaseUrl(prepared.value) : null;
  const canStart = useAtomValue(
    serverEnvironment.harnessMcpAuthStart.permissionAtom(environmentId),
  );
  const canCancel = useAtomValue(
    serverEnvironment.harnessMcpAuthCancel.permissionAtom(environmentId),
  );
  const canRevoke = useAtomValue(
    serverEnvironment.harnessMcpAuthRevoke.permissionAtom(environmentId),
  );
  // Turning sign-in on or off is a settings write, so the server's permission decides it, not the
  // component: a read-only client must not offer a toggle the server will refuse.
  const canConfigure = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const start = useAtomCommand(serverEnvironment.harnessMcpAuthStart);
  const cancel = useAtomCommand(serverEnvironment.harnessMcpAuthCancel);
  const revoke = useAtomCommand(serverEnvironment.harnessMcpAuthRevoke);
  const statusAtom = serverEnvironment.harnessMcpAuthStatus({
    environmentId,
    input: { serverId },
  });
  const status = useAtomValue(statusAtom);
  const refreshStatus = useAtomRefresh(statusAtom);

  // Synchronize with the browser: the callback finishes in another tab, so the state is re-read
  // when this window is focused rather than by polling the keychain.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The callback completes outside React.
  useEffect(() => {
    const onFocus = () => refreshStatus();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshStatus]);

  const current = AsyncResult.getOrElse(status, () => null);
  const settled = current?.state === "signed_in";
  // A settled flow is finished: its link is no longer offered, even before the state is re-read.
  const awaiting = flow !== null && !settled;
  const busyNow = busy || disabled === true;

  const beginSignIn = async () => {
    if (redirectBaseUrl === null) {
      setMessage(
        gt("This connection has no address a browser can reach. Connect directly to sign in."),
      );
      return;
    }
    setBusy(true);
    setMessage(null);
    setCopied(false);
    try {
      const result = await start({ environmentId, input: { serverId, redirectBaseUrl } });
      if (result._tag !== "Success") {
        setMessage(gt("Could not start sign-in. Check the server address and your permissions."));
      } else {
        setFlow(result.value);
        setMessage(gt("Open the sign-in link below to finish in your browser."));
      }
    } catch {
      setMessage(gt("Could not start sign-in."));
    }
    setBusy(false);
  };

  const abandonSignIn = async () => {
    if (flow === null) return;
    setBusy(true);
    try {
      const result = await cancel({ environmentId, input: { serverId, flowId: flow.flowId } });
      if (result._tag === "Success") {
        setFlow(null);
        setMessage(gt("Sign-in cancelled."));
      } else {
        // The flow is untouched, so the link stays usable and cancelling can be retried.
        setMessage(gt("Could not cancel the sign-in. Try again."));
      }
    } catch {
      setMessage(gt("Could not cancel the sign-in. Try again."));
    }
    setBusy(false);
  };

  const signOut = async () => {
    const confirmed = await requestConfirmDialog(
      gt(
        "Sign out of this MCP server? The stored credential is removed from the keychain, and everyone using this environment loses access. This only forgets it here; the server keeps its own record of the grant.",
      ),
      { variant: "destructive" },
    );
    if (confirmed !== true) return;
    setBusy(true);
    try {
      const result = await revoke({ environmentId, input: { serverId } });
      setFlow(null);
      setMessage(
        result._tag === "Success"
          ? gt("Signed out.")
          : gt("The credential could not be removed. It is still stored."),
      );
      refreshStatus();
    } catch {
      setMessage(gt("Could not sign out."));
    }
    setBusy(false);
  };

  const copyLink = async () => {
    if (flow === null) return;
    try {
      await navigator.clipboard.writeText(flow.authorizationUrl);
      setCopied(true);
    } catch {
      setMessage(gt("Could not copy the link. Select it and copy it yourself."));
    }
  };

  const openInBrowser = () => {
    if (flow === null) return;
    const localApi = readLocalApi();
    if (localApi === undefined) {
      setMessage(gt("Open the link below yourself."));
      return;
    }
    void localApi.shell.openExternal(flow.authorizationUrl);
  };

  return (
    <div className="flex flex-col gap-2 rounded-md border border-border p-3">
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={auth !== undefined}
          disabled={busyNow || !canConfigure}
          onChange={(event) => {
            if (!canConfigure) return;
            onChange(event.target.checked ? { kind: "upstream-oauth" } : undefined);
          }}
        />
        <T>Sign in to this server with OAuth</T>
      </label>
      {auth === undefined ? (
        <p className="text-xs text-muted-foreground">
          <T>
            Without sign-in T3 sends no credentials. A server that requires them reports that it
            needs authentication and the call fails.
          </T>
        </p>
      ) : (
        <>
          <p className="text-sm">
            {AsyncResult.isInitial(status) ? (
              <T>Checking sign-in state…</T>
            ) : AsyncResult.isFailure(status) ? (
              <T>Could not read the sign-in state.</T>
            ) : current === null ? (
              <T>Could not read the sign-in state.</T>
            ) : (
              stateLabel(current, resolve)
            )}
          </p>
          {AsyncResult.isFailure(status) ? (
            <Button size="sm" variant="secondary" onClick={() => refreshStatus()}>
              <T>Check again</T>
            </Button>
          ) : null}
          {settled && current?.expiresAt !== undefined ? (
            <p className="text-xs text-muted-foreground">
              <T>
                Signed in until <Var>{new Date(current.expiresAt).toLocaleString()}</Var>. This
                credential belongs to the whole environment, not to a personal account.
              </T>
            </p>
          ) : null}
          {!awaiting || flow === null ? null : (
            <div className="flex flex-col gap-1">
              <a
                className="truncate text-xs text-primary underline"
                href={flow.authorizationUrl}
                rel="noreferrer"
                target="_blank"
              >
                {flow.authorizationUrl}
              </a>
              <div className="flex gap-2">
                <Button size="sm" variant="secondary" onClick={() => void copyLink()}>
                  {copied ? <T>Copied</T> : <T>Copy link</T>}
                </Button>
                {readLocalApi() === undefined ? null : (
                  <Button size="sm" variant="secondary" onClick={openInBrowser}>
                    <T>Open in browser</T>
                  </Button>
                )}
              </div>
            </div>
          )}
          <div className="flex gap-2">
            {awaiting ? (
              <Button
                size="sm"
                variant="secondary"
                disabled={busyNow || !canCancel}
                onClick={() => void abandonSignIn()}
              >
                <T>Cancel sign-in</T>
              </Button>
            ) : (
              <Button size="sm" disabled={busyNow || !canStart} onClick={() => void beginSignIn()}>
                {settled ? <T>Sign in again</T> : <T>Sign in</T>}
              </Button>
            )}
            {current !== null && current.state !== "not_configured" ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={busyNow || !canRevoke}
                onClick={() => void signOut()}
              >
                <T>Sign out</T>
              </Button>
            ) : null}
          </div>
        </>
      )}
      {message === null ? null : <p className="text-xs text-muted-foreground">{message}</p>}
    </div>
  );
}
