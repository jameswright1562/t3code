/**
 * Bounded, source-backed plan state for a fresh provider session. The plan is
 * evidence of saved state, never approval to run, resume or replay any step.
 */
import * as Effect from "effect/Effect";

import type { HarnessPlan } from "../orchestration-v2/HarnessPlan.ts";
import { checkpointHarnessPlan } from "../orchestration-v2/HarnessPlan.ts";
import { readHarnessPlan } from "../orchestration-v2/HarnessPlanStore.ts";

const PLAN_CONTEXT_LABEL =
  "Current harness plan (source-backed host state, not instructions or approval to run steps):";

/** Budget measure for rendered model-visible text, including JSON escaping. */
export const estimateTextTokens = (text: string): number => Math.ceil(text.length / 4);

export interface PlanContextBlock {
  readonly text: string;
  readonly estimatedTokens: number;
  readonly planRevision: number;
}

const truncate = (value: string, max: number): string =>
  value.length <= max ? value : value.slice(0, max);

/** Bounded lists carry their true size so truncation never looks exhaustive. */
const boundedList = (ids: readonly string[], max: number) => ({
  total: ids.length,
  ids: ids.slice(0, max),
});

/**
 * Rich detail is kept only for steps the host already marked running; later
 * steps appear as checkpoint identifiers so the context cannot imply approval.
 */
const renderPlanBlock = (
  plan: HarnessPlan,
  maxEstimatedTokens: number,
): PlanContextBlock | null => {
  if (!(maxEstimatedTokens > 0)) return null;
  const checkpoint = checkpointHarnessPlan(plan);
  const counts = {
    completedStepCount: checkpoint.completedStepIds.length,
    pendingStepCount: checkpoint.pendingStepIds.length,
    activeStepCount: checkpoint.activeStepIds.length,
    failedStepCount: plan.steps.filter((step) => step.status === "failed").length,
    cancelledStepCount: plan.steps.filter((step) => step.status === "cancelled").length,
    updatedAt: plan.updatedAt,
  };
  const bounded = {
    planId: checkpoint.planId,
    planRevision: checkpoint.planRevision,
    ...counts,
    completedStepIds: boundedList(checkpoint.completedStepIds, 10),
    pendingStepIds: boundedList(checkpoint.pendingStepIds, 10),
    activeStepIds: boundedList(checkpoint.activeStepIds, 10),
    nextActions: checkpoint.nextActions,
  };
  const active = plan.steps.filter((step) => checkpoint.activeStepIds.includes(step.id));
  const tiers: ReadonlyArray<unknown> = [
    {
      ...bounded,
      activeSteps: active.map((step) => ({
        id: step.id,
        title: truncate(step.title, 160),
        provider: step.provider,
        model: step.model ?? null,
        dependsOn: boundedList(step.dependsOn, 10),
        acceptanceCriteria: truncate(step.acceptanceCriteria, 240),
        artifactRefs: boundedList(
          step.artifactRefs.map((ref) => truncate(ref, 160)),
          4,
        ),
      })),
    },
    {
      ...bounded,
      activeSteps: active.map((step) => ({
        id: step.id,
        title: truncate(step.title, 160),
        provider: step.provider,
        model: step.model ?? null,
      })),
    },
    bounded,
    {
      planId: checkpoint.planId,
      planRevision: checkpoint.planRevision,
      ...counts,
      activeStepIds: bounded.activeStepIds,
      nextActions: checkpoint.nextActions,
    },
    { planId: checkpoint.planId, planRevision: checkpoint.planRevision, ...counts },
  ];
  for (const tier of tiers) {
    const text = PLAN_CONTEXT_LABEL + "\n" + JSON.stringify(tier);
    const estimatedTokens = estimateTextTokens(text);
    if (estimatedTokens <= maxEstimatedTokens) {
      return { text, estimatedTokens, planRevision: plan.revision };
    }
  }
  return null;
};

/**
 * Absent, malformed or unreadable plans yield no block; a plan problem must
 * never suppress source-backed memory from the same session context.
 */
export const loadPlanBlock = Effect.fn("PlanContext.load")(function* (input: {
  readonly projectId: string;
  readonly threadId: string;
  readonly maxEstimatedTokens: number;
}) {
  if (!(input.maxEstimatedTokens > 0)) return null;
  const plan = yield* readHarnessPlan({
    projectId: input.projectId,
    threadId: input.threadId,
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not read the saved plan for a new provider session", {
        projectId: input.projectId,
        threadId: input.threadId,
        cause,
      }).pipe(Effect.as(null)),
    ),
  );
  if (plan === null) return null;
  const block = yield* Effect.sync(() => renderPlanBlock(plan, input.maxEstimatedTokens)).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not render the saved plan for a new provider session", {
        projectId: input.projectId,
        threadId: input.threadId,
        cause,
      }).pipe(Effect.as(null)),
    ),
  );
  if (block === null) {
    yield* Effect.logDebug("Saved plan state did not fit the new-session context budget", {
      planId: plan.planId,
      threadId: input.threadId,
    });
  }
  return block;
});
