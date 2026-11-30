import { useState } from "react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import type { HarnessPlanStepDraft } from "@t3tools/contracts";

import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { useEnvironmentQuery } from "~/state/query";
import { randomUUID } from "~/lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

const PLAN_PROVIDERS = [
  { id: "codex", label: "Codex" },
  { id: "claudeAgent", label: "Claude Code" },
  { id: "cursor", label: "Cursor" },
  { id: "opencode", label: msg("OpenCode / custom models") },
] as const;

/**
 * The plan board edits persisted state but does NOT invoke providers or
 * automatically execute steps. The execution scheduler is a separate gate.
 */
export function HarnessPlanSettings() {
  const gt = useGT();
  const resolve = useMessages();
  const { target } = useSettingsScope();
  const environmentId = target?.environmentId ?? null;
  const projectId = target?.projectId ?? null;
  const [threadId, setThreadId] = useState("");
  const [draft, setDraft] = useState("");
  const [newProvider, setNewProvider] = useState("codex");
  const [newModel, setNewModel] = useState("");
  const [providerOverrides, setProviderOverrides] = useState<Record<string, string>>({});
  const [modelOverrides, setModelOverrides] = useState<Record<string, string>>({});
  const [dependencyOverrides, setDependencyOverrides] = useState<Record<string, string[]>>({});
  const [criteriaOverrides, setCriteriaOverrides] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const scope =
    environmentId !== null && projectId !== null && threadId.trim()
      ? { environmentId, input: { projectId, threadId: threadId.trim() } }
      : null;
  const plan = useEnvironmentQuery(scope === null ? null : serverEnvironment.harnessPlan(scope));
  const leases = useEnvironmentQuery(
    scope === null ? null : serverEnvironment.harnessCheckoutLeases(scope),
  );
  const create = useAtomCommand(serverEnvironment.harnessCreatePlan);
  const change = useAtomCommand(serverEnvironment.harnessMutatePlan);
  const dispatch = useAtomCommand(serverEnvironment.harnessDispatchPlanStep);
  const interrupt = useAtomCommand(serverEnvironment.harnessInterruptPlanStep);
  const lines = draft
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const current = plan.data ?? null;
  const availableProviders = [
    ...PLAN_PROVIDERS,
    ...Object.keys(target?.settings?.providerInstances ?? {})
      .filter((providerId) => !PLAN_PROVIDERS.some((known) => known.id === providerId))
      .map((providerId) => ({ id: providerId, label: providerId })),
  ];
  const editLines = lines.length > 0 ? lines : (current?.steps.map((step) => step.title) ?? []);

  async function createPlan() {
    if (!scope || !projectId || lines.length === 0 || lines.length > 100 || busy) return;
    const steps: HarnessPlanStepDraft[] = lines.map((title) => ({
      id: randomUUID(),
      title,
      dependsOn: [],
      checkoutKey: `project:${projectId}`,
      provider: newProvider,
      ...(newModel.trim() ? { model: newModel.trim() } : {}),
      acceptanceCriteria: "User verifies this step is complete",
    }));
    for (let index = 1; index < steps.length; index++) {
      steps[index] = { ...steps[index]!, dependsOn: [steps[index - 1]!.id] };
    }
    setBusy(true);
    setMessage(null);
    try {
      const result = await create({
        ...scope,
        input: { ...scope.input, planId: randomUUID(), steps },
      });
      if (result._tag !== "Success") {
        setMessage(gt("Plan could not be created. Check the project, thread and permissions."));
      } else {
        setDraft("");
        setMessage(gt("Plan created. Steps are not automatically executed."));
        plan.refresh();
      }
    } catch {
      setMessage(gt("Plan creation failed."));
    }
    setBusy(false);
  }

  async function saveEdits() {
    if (!scope || !current || editLines.length === 0 || editLines.length > 100 || busy) return;
    const steps: HarnessPlanStepDraft[] = editLines.map((title, index) => {
      const existing = current.steps[index];
      return existing
        ? {
            id: existing.id,
            title,
            dependsOn: dependencyOverrides[existing.id] ?? existing.dependsOn,
            checkoutKey: existing.checkoutKey,
            provider: providerOverrides[existing.id] ?? existing.provider,
            model: modelOverrides[existing.id] ?? existing.model,
            acceptanceCriteria: criteriaOverrides[existing.id] ?? existing.acceptanceCriteria,
          }
        : {
            id: randomUUID(),
            title,
            dependsOn: index > 0 ? [current.steps[index - 1]?.id ?? ""] : [],
            checkoutKey: `project:${scope.input.projectId}`,
            provider: newProvider,
            ...(newModel.trim() ? { model: newModel.trim() } : {}),
            acceptanceCriteria: "User verifies this step is complete",
          };
    });
    // New steps extend the linear plan from the previous new or persisted step.
    for (let index = current.steps.length; index < steps.length; index++) {
      if (index > 0) {
        steps[index] = { ...steps[index]!, dependsOn: [steps[index - 1]!.id] };
      }
    }
    setBusy(true);
    setMessage(null);
    try {
      const result = await change({
        ...scope,
        input: {
          ...scope.input,
          expectedRevision: current.revision,
          change: { type: "edit", steps },
        },
      });
      if (result._tag !== "Success") {
        setMessage(
          gt("Edit refused. Active steps and dependencies are protected; reload the plan."),
        );
      } else {
        setDraft("");
        setProviderOverrides({});
        setModelOverrides({});
        setDependencyOverrides({});
        setCriteriaOverrides({});
        setMessage(gt("Plan revision saved."));
        plan.refresh();
      }
    } catch {
      setMessage(gt("Unable to save the plan revision."));
    }
    setBusy(false);
  }

  async function startNativeStep(stepId: string) {
    if (!scope || !current || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const result = await dispatch({
        ...scope,
        input: { ...scope.input, stepId, expectedRevision: current.revision },
      });
      if (result._tag !== "Success") {
        setMessage(
          gt(
            "Agent start was refused or could not be confirmed. Reload the plan and review any retained checkout lease before retrying.",
          ),
        );
      } else {
        setMessage(gt("Agent step was dispatched. Further steps require explicit user action."));
        plan.refresh();
      }
    } catch {
      setMessage(
        gt(
          "Native dispatch could not be confirmed. Review the thread and checkout lease; do not blindly retry.",
        ),
      );
      plan.refresh();
    }
    setBusy(false);
  }

  async function stopNativeStep(stepId: string) {
    if (!scope || !current || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const result = await interrupt({
        ...scope,
        input: { ...scope.input, stepId, expectedRevision: current.revision },
      });
      if (result._tag !== "Success") {
        setMessage(
          gt("Stop was not confirmed. Inspect the native thread; the checkout remains reserved."),
        );
      } else {
        setMessage(
          gt(
            "Native stop requested. The plan step and checkout lease remain held until the matching provider run has safely finalized.",
          ),
        );
      }
      plan.refresh();
      leases.refresh();
    } catch {
      setMessage(gt("Stop outcome is unknown. Inspect the native thread before retrying."));
    }
    setBusy(false);
  }

  async function transition(
    stepId: string,
    next: "pending" | "running" | "completed" | "failed" | "cancelled",
  ) {
    if (!scope || !current || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const result = await change({
        ...scope,
        input: {
          ...scope.input,
          expectedRevision: current.revision,
          change: { type: "transition", stepId, next },
        },
      });
      if (result._tag !== "Success") {
        setMessage(gt("Transition refused: check dependencies, checkout use or plan revision."));
      } else {
        plan.refresh();
      }
    } catch {
      setMessage(gt("Could not update step status."));
    }
    setBusy(false);
  }

  const planProviderLabel = (label: (typeof PLAN_PROVIDERS)[number]["label"] | string) =>
    typeof label === "string" ? label : resolve(label);

  return (
    <SettingsSection id="harness-plans" title={gt("Multi-step plans")}>
      <div className="flex flex-col gap-3 text-sm">
        <p className="text-muted-foreground">
          <T>
            Create and edit a durable plan for a thread. Start each native agent step explicitly
            using the saved provider/model assignment. Native steps hold checkout leases until
            verified run finalization; an interrupted dispatch requires manual review. No next step
            starts automatically.
          </T>
        </p>
        {projectId === null ? (
          <p>
            <T>Select a project in Settings to manage its plans.</T>
          </p>
        ) : (
          <>
            <label className="flex flex-col gap-1" htmlFor="harness-plan-thread">
              <T>Thread ID</T>
              <Input
                id="harness-plan-thread"
                value={threadId}
                onChange={(event) => {
                  setThreadId(event.target.value);
                  setDraft("");
                  setProviderOverrides({});
                  setModelOverrides({});
                  setDependencyOverrides({});
                  setCriteriaOverrides({});
                }}
                placeholder={gt("Thread ID")}
              />
            </label>
            {plan.error ? <p role="alert">{plan.error}</p> : null}
            {scope && !plan.isPending && current === null ? (
              <p>
                <T>No saved plan for this thread.</T>
              </p>
            ) : null}
            {current ? (
              <>
                <p className="font-medium">
                  <T>
                    Plan revision <Var>{current.revision}</Var> · <Var>{current.steps.length}</Var>{" "}
                    steps
                  </T>
                </p>
                <ol className="flex flex-col gap-2" aria-label={gt("Saved plan steps")}>
                  {current.steps.map((step, index) => (
                    <li key={step.id} className="rounded-md border p-3">
                      <p className="font-medium">
                        {index + 1}. {step.title}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {step.status} · {step.provider} · {step.acceptanceCriteria}
                      </p>
                      {step.dependsOn.length > 0 ? (
                        <p className="text-xs text-muted-foreground">
                          <T>
                            Depends on:{" "}
                            <Var>
                              {step.dependsOn
                                .map(
                                  (id) =>
                                    current.steps.find((other) => other.id === id)?.title ?? id,
                                )
                                .join(", ")}
                            </Var>
                          </T>
                        </p>
                      ) : null}
                      {(step.status === "pending" || step.status === "failed") && (
                        <div className="mt-2 flex flex-wrap gap-2">
                          <label className="flex flex-col gap-1 text-xs">
                            <T>Assigned provider</T>
                            <select
                              className="rounded-md border bg-background p-2"
                              value={providerOverrides[step.id] ?? step.provider}
                              disabled={busy}
                              onChange={(event) =>
                                setProviderOverrides((previous) => ({
                                  ...previous,
                                  [step.id]: event.target.value,
                                }))
                              }
                            >
                              {!PLAN_PROVIDERS.some((provider) => provider.id === step.provider) ? (
                                <option value={step.provider}>{step.provider}</option>
                              ) : null}
                              {availableProviders.map((provider) => (
                                <option key={provider.id} value={provider.id}>
                                  {planProviderLabel(provider.label)}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label className="flex flex-col gap-1 text-xs">
                            <T>Model ID (optional)</T>
                            <Input
                              value={modelOverrides[step.id] ?? step.model ?? ""}
                              disabled={busy}
                              onChange={(event) =>
                                setModelOverrides((previous) => ({
                                  ...previous,
                                  [step.id]: event.target.value,
                                }))
                              }
                              placeholder={gt("Provider default")}
                            />
                          </label>
                          <label className="flex min-w-48 flex-col gap-1 text-xs">
                            <T>Acceptance criteria</T>
                            <Input
                              value={criteriaOverrides[step.id] ?? step.acceptanceCriteria}
                              disabled={busy}
                              onChange={(event) =>
                                setCriteriaOverrides((previous) => ({
                                  ...previous,
                                  [step.id]: event.target.value,
                                }))
                              }
                              placeholder={gt("Expected result and required tests")}
                            />
                          </label>
                        </div>
                      )}
                      {(step.status === "pending" || step.status === "failed") && (
                        <details className="mt-2 rounded-md border p-2 text-xs">
                          <summary className="cursor-pointer">
                            <T>Edit step dependencies</T>
                          </summary>
                          <p className="mt-2 text-muted-foreground">
                            <T>
                              Choose prerequisite steps. Cycles and unfinished prerequisites for
                              active work are rejected when you save.
                            </T>
                          </p>
                          <div className="mt-2 flex flex-col gap-1">
                            {current.steps
                              .filter((candidate) => candidate.id !== step.id)
                              .map((candidate) => {
                                const selected = dependencyOverrides[step.id] ?? step.dependsOn;
                                return (
                                  <label key={candidate.id} className="flex items-center gap-2">
                                    <input
                                      type="checkbox"
                                      disabled={busy}
                                      checked={selected.includes(candidate.id)}
                                      onChange={(event) =>
                                        setDependencyOverrides((previous) => ({
                                          ...previous,
                                          [step.id]: event.target.checked
                                            ? [...selected, candidate.id]
                                            : selected.filter((id) => id !== candidate.id),
                                        }))
                                      }
                                    />
                                    {candidate.title}
                                  </label>
                                );
                              })}
                          </div>
                        </details>
                      )}
                      <div className="mt-2 flex flex-wrap gap-1">
                        {step.status === "pending" ? (
                          <>
                            <Button
                              size="xs"
                              disabled={
                                busy ||
                                providerOverrides[step.id] !== undefined ||
                                modelOverrides[step.id] !== undefined ||
                                dependencyOverrides[step.id] !== undefined ||
                                criteriaOverrides[step.id] !== undefined
                              }
                              onClick={() => void startNativeStep(step.id)}
                            >
                              <T>Start agent</T>
                            </Button>
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={busy}
                              onClick={() => void transition(step.id, "running")}
                            >
                              <T>Track manually</T>
                            </Button>
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={busy}
                              onClick={() => void transition(step.id, "cancelled")}
                            >
                              <T>Cancel</T>
                            </Button>
                          </>
                        ) : null}
                        {step.status === "running" && step.dispatchMessageId !== undefined ? (
                          <>
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={busy}
                              onClick={() => void stopNativeStep(step.id)}
                            >
                              <T>Stop agent</T>
                            </Button>
                            <p className="text-xs text-muted-foreground">
                              <T>
                                Stopping requests an interrupt; it does not unlock the checkout
                                until the native run is safely finalized.
                              </T>
                            </p>
                          </>
                        ) : null}
                        {step.status === "running" && step.dispatchMessageId === undefined ? (
                          <>
                            <Button
                              size="xs"
                              disabled={busy}
                              onClick={() => void transition(step.id, "completed")}
                            >
                              <T>Mark complete</T>
                            </Button>
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={busy}
                              onClick={() => void transition(step.id, "failed")}
                            >
                              <T>Mark failed</T>
                            </Button>
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={busy}
                              onClick={() => void transition(step.id, "cancelled")}
                            >
                              <T>Cancel</T>
                            </Button>
                          </>
                        ) : null}
                        {step.status === "failed" || step.status === "cancelled" ? (
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={busy}
                            onClick={() => void transition(step.id, "pending")}
                          >
                            <T>Reset to pending</T>
                          </Button>
                        ) : null}
                      </div>
                    </li>
                  ))}
                </ol>
              </>
            ) : null}
            {scope ? (
              <div className="flex flex-wrap gap-2">
                <label className="flex flex-col gap-1" htmlFor="harness-plan-new-provider">
                  <T>Provider for new steps</T>
                  <select
                    id="harness-plan-new-provider"
                    className="rounded-md border bg-background p-2"
                    value={newProvider}
                    disabled={busy}
                    onChange={(event) => setNewProvider(event.target.value)}
                  >
                    {PLAN_PROVIDERS.map((provider) => (
                      <option key={provider.id} value={provider.id}>
                        {planProviderLabel(provider.label)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex flex-col gap-1" htmlFor="harness-plan-new-model">
                  <T>Model for new steps (optional)</T>
                  <Input
                    id="harness-plan-new-model"
                    value={newModel}
                    disabled={busy}
                    onChange={(event) => setNewModel(event.target.value)}
                    placeholder={gt("Provider default")}
                  />
                </label>
              </div>
            ) : null}
            {scope ? (
              <label className="flex flex-col gap-1" htmlFor="harness-plan-lines">
                {current ? (
                  <T>Edit pending step titles (one per line)</T>
                ) : (
                  <T>New plan steps (one per line)</T>
                )}
                <textarea
                  id="harness-plan-lines"
                  className="min-h-24 w-full rounded-md border bg-background p-2"
                  maxLength={10000}
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  placeholder={
                    current
                      ? gt("Select Load steps to edit the current plan")
                      : gt("Research\nImplement\nTest")
                  }
                />
              </label>
            ) : null}
            {scope && current ? (
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => setDraft(current.steps.map((step) => step.title).join("\n"))}
                >
                  <T>Load steps for editing</T>
                </Button>
                <Button
                  size="sm"
                  disabled={
                    busy ||
                    editLines.length === 0 ||
                    (lines.length === 0 &&
                      Object.keys(providerOverrides).length === 0 &&
                      Object.keys(modelOverrides).length === 0)
                  }
                  onClick={() => void saveEdits()}
                >
                  <T>Save plan revision</T>
                </Button>
              </div>
            ) : null}
            {scope && current === null ? (
              <Button
                size="sm"
                disabled={busy || lines.length === 0}
                onClick={() => void createPlan()}
              >
                <T>Create plan</T>
              </Button>
            ) : null}
          </>
        )}
        {scope ? (
          <section
            aria-label={gt("Native checkout lease inspection")}
            className="rounded-md border p-3"
          >
            <p className="font-medium">
              <T>Checkout leases and crash review</T>
            </p>
            <p className="text-xs text-muted-foreground">
              <T>
                Active records survive process restarts. A retained lease may indicate a live agent,
                interrupted dispatch, or unresolved side effect. Verify native processes and the
                working tree before attempting further writes.
              </T>
            </p>
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => {
                leases.refresh();
                plan.refresh();
              }}
            >
              <T>Refresh lease status</T>
            </Button>
            {leases.error ? <p role="alert">{leases.error}</p> : null}
            {(leases.data?.length ?? 0) === 0 && !leases.isPending && !leases.error ? (
              <p className="text-xs">
                <T>No active checkout lease is recorded for this thread.</T>
              </p>
            ) : null}
            <ul className="flex flex-col gap-2">
              {leases.data?.map((lease) => (
                <li key={lease.leaseId} className="rounded border p-2 text-xs">
                  <p>
                    <T>
                      Lease: <Var>{lease.leaseId}</Var>
                    </T>
                  </p>
                  <p>
                    <T>
                      Checkout: <Var>{lease.checkoutPath}</Var>
                    </T>
                  </p>
                  <p>
                    <T>
                      Plan/step: <Var>{lease.planId}</Var> / <Var>{lease.stepId}</Var>
                    </T>
                  </p>
                  <p>
                    <T>
                      Acquired: <Var>{lease.acquiredAt}</Var>
                    </T>
                  </p>
                  <p className="text-muted-foreground">
                    <T>No force-release is offered: a native child may still be writing here.</T>
                  </p>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {message ? <p role="status">{message}</p> : null}
      </div>
    </SettingsSection>
  );
}
