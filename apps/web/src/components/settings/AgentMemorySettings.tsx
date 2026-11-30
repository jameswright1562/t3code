import { useState, type ChangeEvent } from "react";
import { T, useGT, Var } from "gt-react";
import type { HarnessMemoryEntry, HarnessMemoryBackup } from "@t3tools/contracts";

import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { useEnvironmentQuery } from "~/state/query";
import { randomUUID } from "~/lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { requestConfirmDialog } from "~/confirmDialog";

/**
 * Project-scoped host UI. The server additionally checks settings-write scope
 * for approvals and mutations. Agent MCP credentials cannot call these RPCs.
 */
export function AgentMemorySettings() {
  const gt = useGT();
  const { target } = useSettingsScope();
  const environmentId = target?.environmentId ?? null;
  const projectId = target?.projectId ?? null;
  const [threadId, setThreadId] = useState("");
  const [memoryScopeType, setMemoryScopeType] = useState<"project" | "thread">("project");
  const scope =
    projectId === null
      ? null
      : memoryScopeType === "project"
        ? { scopeType: "project" as const, scopeId: projectId }
        : threadId.trim()
          ? { scopeType: "thread" as const, scopeId: threadId.trim() }
          : null;
  const memories = useEnvironmentQuery(
    environmentId !== null && scope !== null
      ? serverEnvironment.harnessMemories({ environmentId, input: { scope } })
      : null,
  );
  const [filter, setFilter] = useState("");
  const [kindFilter, setKindFilter] = useState("all");
  const [verificationFilter, setVerificationFilter] = useState("all");
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [selectedCheckpointId, setSelectedCheckpointId] = useState("");
  const [editing, setEditing] = useState<{ id: string; content: string } | null>(null);
  const recovery = useEnvironmentQuery(
    environmentId !== null && projectId !== null && threadId.trim().length > 0
      ? serverEnvironment.harnessRecoverCheckpoint({
          environmentId,
          input: { projectId, threadId: threadId.trim() },
        })
      : null,
  );

  const checkpointHistory = useEnvironmentQuery(
    environmentId !== null && projectId !== null && threadId.trim().length > 0
      ? serverEnvironment.harnessCheckpointHistory({
          environmentId,
          input: { projectId, threadId: threadId.trim(), limit: 30 },
        })
      : null,
  );
  const selectedCheckpoint =
    checkpointHistory.data?.checkpoints.find((value) => value.id === selectedCheckpointId) ??
    checkpointHistory.data?.checkpoints[0] ??
    recovery.data?.checkpoint ??
    null;
  // RPC intentionally returns checkpoint JSON as untrusted unknown data.
  // Narrow it for presentation without relying on unvalidated properties.
  const savedPlan =
    selectedCheckpoint !== null &&
    typeof selectedCheckpoint.checkpoint === "object" &&
    selectedCheckpoint.checkpoint !== null &&
    !Array.isArray(selectedCheckpoint.checkpoint)
      ? (selectedCheckpoint.checkpoint as Record<string, unknown>)
      : null;
  const savedPlanId = typeof savedPlan?.planId === "string" ? savedPlan.planId : null;
  const savedPlanRevision =
    typeof savedPlan?.planRevision === "number" && Number.isSafeInteger(savedPlan.planRevision)
      ? savedPlan.planRevision
      : null;
  const list = (value: unknown) =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

  const currentPlan = useEnvironmentQuery(
    environmentId !== null && projectId !== null && savedPlanId !== null
      ? serverEnvironment.harnessPlan({
          environmentId,
          input: { projectId, threadId: threadId.trim() },
        })
      : null,
  );

  const gitVerification = useEnvironmentQuery(
    environmentId !== null && projectId !== null && selectedCheckpoint !== null
      ? serverEnvironment.harnessVerifyCheckpointGit({
          environmentId,
          input: {
            projectId,
            threadId: threadId.trim(),
            checkpointId: selectedCheckpoint.id,
          },
        })
      : null,
  );

  const confirm = useAtomCommand(serverEnvironment.harnessConfirmMemory);
  const forget = useAtomCommand(serverEnvironment.harnessForgetMemory);
  const pin = useAtomCommand(serverEnvironment.harnessPinMemory);
  const exportEntries = useAtomCommand(serverEnvironment.harnessExportMemory);
  const backupEntries = useAtomCommand(serverEnvironment.harnessBackupMemory);
  const restoreEntries = useAtomCommand(serverEnvironment.harnessRestoreMemory);
  const revise = useAtomCommand(serverEnvironment.harnessReviseMemory);
  const entries =
    memories.data?.filter(
      (entry) =>
        (kindFilter === "all" || entry.kind === kindFilter) &&
        (verificationFilter === "all" || entry.verification === verificationFilter) &&
        (!pinnedOnly || entry.pinned) &&
        [entry.kind, entry.content, entry.sourceRef, entry.sourceActor, entry.verification].some(
          (value) => value.toLowerCase().includes(filter.trim().toLowerCase()),
        ),
    ) ?? [];

  async function mutate(
    entry: HarnessMemoryEntry,
    action: "confirm" | "forget" | "pin",
  ): Promise<void> {
    if (environmentId === null || scope === null) return;
    if (action === "forget") {
      const approved = await (requestConfirmDialog(
        gt(
          "Forget this memory? It will be excluded from future context. Its audit history is retained.",
        ),
      ) ?? Promise.resolve(false));
      if (!approved) return;
    }
    setBusy(entry.id);
    setMessage(null);
    const input = { environmentId, input: { id: entry.id, scope, eventId: randomUUID() } };
    try {
      const result =
        action === "confirm"
          ? await confirm(input)
          : action === "forget"
            ? await forget(input)
            : await pin({ ...input, input: { ...input.input, pinned: !entry.pinned } });
      if (result._tag !== "Success") {
        setMessage(gt("The memory change was not saved. Check your settings permissions."));
      } else {
        memories.refresh();
      }
    } catch {
      setMessage(gt("The memory operation failed."));
    }
    setBusy(null);
  }

  async function saveRevision(): Promise<void> {
    if (environmentId === null || scope === null || editing === null) return;
    const content = editing.content.trim();
    if (!content || content.length > 100_000) {
      setMessage(gt("Revision must contain 1–100,000 characters."));
      return;
    }
    setBusy(editing.id);
    setMessage(null);
    try {
      const result = await revise({
        environmentId,
        input: {
          id: editing.id,
          replacementId: randomUUID(),
          eventId: randomUUID(),
          scope,
          content,
        },
      });
      if (result._tag !== "Success") {
        setMessage(gt("Revision not saved. Refresh and check for a newer revision."));
      } else {
        setEditing(null);
        memories.refresh();
        setMessage(
          gt("Saved a verified revision. Original source and audit history are retained."),
        );
      }
    } catch {
      setMessage(gt("Memory revision failed."));
    }
    setBusy(null);
  }

  async function saveExport(): Promise<void> {
    if (environmentId === null || scope === null) return;
    setBusy("export");
    setMessage(null);
    try {
      const result = await exportEntries({ environmentId, input: { scope } });
      if (result._tag !== "Success") {
        setMessage(gt("Memory export failed."));
      } else {
        const blob = new Blob([JSON.stringify(result.value, null, 2)], {
          type: "application/json",
        });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = "t3-project-memory.json";
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
        setMessage(gt("Exported selected live project memories. Audit history is not included."));
      }
    } catch {
      setMessage(gt("Memory export failed."));
    }
    setBusy(null);
  }

  async function saveBackup(): Promise<void> {
    if (environmentId === null || scope === null) return;
    setBusy("backup");
    setMessage(null);
    try {
      const result = await backupEntries({ environmentId, input: { scope } });
      if (result._tag !== "Success") {
        setMessage(gt("Full memory backup failed."));
      } else {
        const blob = new Blob([JSON.stringify(result.value, null, 2)], {
          type: "application/json",
        });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = "t3-project-memory-backup.json";
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
        setMessage(
          gt(
            "Saved complete scoped memory backup, including audit, revisions, tombstones and project checkpoints.",
          ),
        );
      }
    } catch {
      setMessage(gt("Full memory backup failed."));
    }
    setBusy(null);
  }

  async function restoreBackup(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file === undefined || environmentId === null || scope === null) return;
    if (file.size > 16 * 1024 * 1024) {
      setMessage(gt("Backup exceeds the maximum 16 MiB size."));
      return;
    }
    const approved = await (requestConfirmDialog(
      gt(
        "Restore this trusted project memory backup? Approved memories can enter future agent prompts. The import includes original provenance, deletions, checkpoints and audit history. Conflicts are rejected; existing records will not be overwritten.",
      ),
    ) ?? Promise.resolve(false));
    if (!approved) return;
    setBusy("restore");
    setMessage(null);
    try {
      const backup = JSON.parse(await file.text()) as HarnessMemoryBackup;
      const result = await restoreEntries({ environmentId, input: { scope, backup } });
      if (result._tag !== "Success") {
        setMessage(
          gt("Backup rejected. Check its checksum, project scope and existing record conflicts."),
        );
      } else {
        memories.refresh();
        setMessage(
          gt(
            "Restored {memories} memories, {events} audit events, and {checkpoints} checkpoints.",
            {
              memories: result.value.importedEntries,
              events: result.value.importedEvents,
              checkpoints: result.value.importedCheckpoints,
            },
          ),
        );
      }
    } catch {
      setMessage(gt("Could not read or restore this backup JSON file."));
    }
    setBusy(null);
  }

  return (
    <SettingsSection id="agent-memory" title={gt("Agent memory")}>
      <p className="text-sm text-muted-foreground">
        <T>
          Verified memories survive agent sessions. Proposed memories are never trusted
          automatically. Select a project, then choose project or thread memory to review.
        </T>
      </p>
      {projectId === null || environmentId === null ? (
        <p className="text-sm text-muted-foreground" role="status">
          <T>Select a project above to manage its memory.</T>
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-sm">
              <T>Memory scope</T>
              <select
                aria-label={gt("Choose memory scope")}
                className="rounded-md border bg-background px-2 py-1"
                value={memoryScopeType}
                onChange={(event) => {
                  setMemoryScopeType(event.target.value as "project" | "thread");
                  setEditing(null);
                }}
              >
                <option value="project">{gt("Selected project")}</option>
                <option value="thread">{gt("Specific thread")}</option>
              </select>
            </label>
            {memoryScopeType === "thread" ? (
              <Input
                aria-label={gt("Thread ID for memories")}
                value={threadId}
                onChange={(event) => {
                  setThreadId(event.target.value);
                  setEditing(null);
                }}
                placeholder={gt("Thread ID")}
              />
            ) : null}
          </div>
          {memoryScopeType === "thread" && scope === null ? (
            <p role="status" className="text-sm text-muted-foreground">
              <T>
                Enter a thread ID to inspect its own memories, without promoting them to project
                memory.
              </T>
            </p>
          ) : null}
          <div className="flex items-center gap-2">
            <Input
              aria-label={gt("Search memories in selected scope")}
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              placeholder={gt("Search content, type or source")}
            />
            <Button
              variant="outline"
              disabled={busy !== null || scope === null}
              onClick={() => memories.refresh()}
            >
              <T>Refresh</T>
            </Button>
            <Button
              variant="outline"
              disabled={busy !== null || scope === null}
              onClick={() => void saveExport()}
            >
              <T>Export live JSON</T>
            </Button>
            <Button
              variant="outline"
              disabled={busy !== null || scope === null}
              onClick={() => void saveBackup()}
            >
              <T>Full backup</T>
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-3" aria-label={gt("Memory filters")}>
            <label className="flex items-center gap-2 text-sm">
              <T>Kind</T>
              <select
                aria-label={gt("Filter memories by kind")}
                className="rounded-md border bg-background px-2 py-1"
                value={kindFilter}
                onChange={(event) => setKindFilter(event.target.value)}
              >
                <option value="all">{gt("All kinds")}</option>
                {[
                  "fact",
                  "decision",
                  "preference",
                  "constraint",
                  "file_reference",
                  "failed_approach",
                  "open_question",
                  "procedure",
                  "outcome",
                ].map((kind) => (
                  <option key={kind} value={kind}>
                    {kind.replaceAll("_", " ")}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-2 text-sm">
              <T>Verification</T>
              <select
                aria-label={gt("Filter memories by verification")}
                className="rounded-md border bg-background px-2 py-1"
                value={verificationFilter}
                onChange={(event) => setVerificationFilter(event.target.value)}
              >
                <option value="all">{gt("All verification states")}</option>
                <option value="proposed">{gt("Proposed")}</option>
                <option value="verified">{gt("Verified")}</option>
                <option value="user_confirmed">{gt("User confirmed")}</option>
              </select>
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={pinnedOnly}
                onChange={(event) => setPinnedOnly(event.target.checked)}
              />
              <T>Pinned only</T>
            </label>
            <span aria-live="polite" className="text-xs text-muted-foreground">
              {gt("{matching} matching of {loaded} loaded{extra}", {
                matching: entries.length,
                loaded: memories.data?.length ?? 0,
                extra: (memories.data?.length ?? 0) >= 500 ? " (first 500 records)" : "",
              })}
            </span>
          </div>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            <T>
              Restore complete memory backup for this <Var>{memoryScopeType}</Var>
            </T>
            <input
              type="file"
              accept="application/json,.json"
              aria-label={gt("Restore project memory backup")}
              disabled={busy !== null}
              onChange={(event) => void restoreBackup(event)}
            />
          </label>
          {memories.error ? (
            <p role="alert" className="text-sm">
              {memories.error}
            </p>
          ) : null}
          {memories.isPending ? (
            <p role="status">
              <T>Loading memories…</T>
            </p>
          ) : null}
          {entries.length === 0 && !memories.isPending ? (
            <p className="text-sm text-muted-foreground">
              <T>No matching memories.</T>
            </p>
          ) : null}
          <ul
            className="flex max-h-96 flex-col gap-2 overflow-y-auto"
            aria-label={gt("Memories in selected scope")}
          >
            {entries.map((entry) => (
              <li key={entry.id} className="rounded-md border p-3">
                <div className="mb-1 flex items-center justify-between gap-2">
                  <span className="text-xs font-medium">
                    {entry.kind} · {entry.verification}
                    {entry.pinned ? gt(" · pinned") : ""}
                  </span>
                  <div className="flex gap-1">
                    {entry.verification === "proposed" ? (
                      <Button
                        size="xs"
                        disabled={busy !== null}
                        onClick={() => void mutate(entry, "confirm")}
                      >
                        <T>Approve</T>
                      </Button>
                    ) : null}
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy !== null}
                      onClick={() => setEditing({ id: entry.id, content: entry.content })}
                    >
                      <T>Edit</T>
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy !== null}
                      onClick={() => void mutate(entry, "pin")}
                    >
                      {entry.pinned ? <T>Unpin</T> : <T>Pin</T>}
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy !== null}
                      onClick={() => void mutate(entry, "forget")}
                    >
                      <T>Forget</T>
                    </Button>
                  </div>
                </div>
                {editing?.id === entry.id ? (
                  <div className="flex flex-col gap-2">
                    <label className="text-xs" htmlFor={`edit-memory-${entry.id}`}>
                      <T>New memory revision</T>
                    </label>
                    <textarea
                      id={`edit-memory-${entry.id}`}
                      className="min-h-24 w-full rounded-md border bg-background p-2 text-sm"
                      value={editing.content}
                      maxLength={100_000}
                      onChange={(event) =>
                        setEditing({ id: entry.id, content: event.target.value })
                      }
                    />
                    <div className="flex gap-2">
                      <Button
                        size="xs"
                        disabled={busy !== null}
                        onClick={() => void saveRevision()}
                      >
                        <T>Save revision</T>
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy !== null}
                        onClick={() => setEditing(null)}
                      >
                        <T>Cancel</T>
                      </Button>
                    </div>
                  </div>
                ) : (
                  <p className="whitespace-pre-wrap break-words text-sm">{entry.content}</p>
                )}
                <p className="mt-1 break-all text-xs text-muted-foreground">
                  <T>
                    Source: <Var>{entry.sourceRef}</Var> · <Var>{entry.sourceActor}</Var>
                  </T>
                </p>
              </li>
            ))}
          </ul>
          <div className="flex flex-col gap-2 border-t pt-3">
            <label className="text-sm font-medium" htmlFor="harness-recovery-thread">
              <T>Inspect a saved thread checkpoint</T>
            </label>
            <Input
              id="harness-recovery-thread"
              value={threadId}
              onChange={(event) => {
                setThreadId(event.target.value);
                setSelectedCheckpointId("");
              }}
              placeholder={gt("Thread ID")}
            />
            {recovery.error ? <p role="alert">{recovery.error}</p> : null}
            {checkpointHistory.error ? <p role="alert">{checkpointHistory.error}</p> : null}
            {checkpointHistory.data?.truncated ? (
              <p className="text-xs text-muted-foreground">
                <T>Showing only the 30 most recent checkpoint records for this thread.</T>
              </p>
            ) : null}
            {(checkpointHistory.data?.checkpoints.length ?? 0) > 0 ? (
              <label className="flex flex-col gap-1 text-sm">
                <T>Select a saved checkpoint</T>
                <select
                  className="rounded-md border bg-background px-2 py-1"
                  value={selectedCheckpoint?.id ?? ""}
                  onChange={(event) => setSelectedCheckpointId(event.target.value)}
                >
                  {checkpointHistory.data?.checkpoints.map((saved) => (
                    <option key={saved.id} value={saved.id}>
                      {gt("Checkpoint #{sequence} · {createdAt}", {
                        sequence: saved.sequence,
                        createdAt: saved.createdAt,
                      })}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {recovery.data?.skippedInvalid ? (
              <p role="status">
                {gt("Skipped {count} invalid checkpoint(s).", {
                  count: recovery.data.skippedInvalid,
                })}
              </p>
            ) : null}
            {selectedCheckpoint ? (
              <div className="flex flex-col gap-2">
                <p className="text-sm font-medium">
                  <T>
                    Saved checkpoint #<Var>{selectedCheckpoint.sequence}</Var>
                  </T>
                </p>
                <p className="text-xs text-muted-foreground">
                  <T>
                    Saved <Var>{selectedCheckpoint.createdAt}</Var>. This preview does not resume
                    execution. External side effects and file revisions still require human review.
                  </T>
                </p>
                {savedPlanId !== null ? (
                  <div className="rounded-md border p-3 text-xs">
                    <p className="font-medium">
                      <T>
                        Saved plan <Var>{savedPlanId}</Var> · revision{" "}
                        <Var>{savedPlanRevision === null ? gt("unknown") : savedPlanRevision}</Var>
                      </T>
                    </p>
                    <p>
                      <T>
                        Completed: <Var>{list(savedPlan?.completedStepIds).length}</Var> · Pending:{" "}
                        <Var>{list(savedPlan?.pendingStepIds).length}</Var> · Active at capture:{" "}
                        <Var>{list(savedPlan?.activeStepIds).length}</Var>
                      </T>
                    </p>
                    {list(savedPlan?.nextActions).length > 0 ? (
                      <p>
                        <T>
                          Next eligible action: <Var>{list(savedPlan?.nextActions).join(", ")}</Var>
                        </T>
                      </p>
                    ) : null}
                    {currentPlan.error ? <p role="alert">{currentPlan.error}</p> : null}
                    {!currentPlan.isPending && !currentPlan.error ? (
                      currentPlan.data?.planId !== savedPlanId ||
                      currentPlan.data?.revision !== savedPlanRevision ? (
                        <p role="alert">
                          <T>
                            Saved plan and current plan differ or are unavailable. Review before any
                            manual continuation; do not replay steps automatically.
                          </T>
                        </p>
                      ) : (
                        <p role="status">
                          <T>Saved plan revision matches current plan.</T>
                        </p>
                      )
                    ) : null}
                  </div>
                ) : null}
                {gitVerification.error ? <p role="alert">{gitVerification.error}</p> : null}
                {gitVerification.data ? (
                  <p className="text-xs" role="status">
                    {gt("Git safety: {status}: {reason}{savedHead}{currentHead}", {
                      status: gitVerification.data.status,
                      reason: gitVerification.data.reason,
                      savedHead: gitVerification.data.savedHeadCommit
                        ? ` Saved HEAD: ${gitVerification.data.savedHeadCommit.slice(0, 12)}.`
                        : "",
                      currentHead: gitVerification.data.currentHeadCommit
                        ? ` Current HEAD: ${gitVerification.data.currentHeadCommit.slice(0, 12)}.`
                        : "",
                    })}
                  </p>
                ) : null}
                <pre
                  aria-label={gt("Saved checkpoint context JSON")}
                  className="max-h-60 overflow-auto rounded-md border bg-muted/40 p-3 text-xs"
                >
                  {JSON.stringify(selectedCheckpoint.checkpoint, null, 2)}
                </pre>
              </div>
            ) : threadId.trim() && !recovery.isPending ? (
              <p className="text-sm text-muted-foreground">
                <T>No valid checkpoint for this thread.</T>
              </p>
            ) : null}
          </div>
        </div>
      )}
      {message ? (
        <p className="text-sm" role="status">
          {message}
        </p>
      ) : null}
    </SettingsSection>
  );
}
