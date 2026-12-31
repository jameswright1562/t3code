import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type { HarnessStepDraft } from "../orchestration-v2/HarnessPlan.ts";
import { createHarnessPlan, mutateHarnessPlan } from "../orchestration-v2/HarnessPlanStore.ts";
import { layerMemory } from "../persistence/Sqlite.ts";
import { forgetMemory, remember } from "./AgentMemory.ts";
import {
  AgentMemoryContextService,
  layer as agentMemoryContextLayer,
  type PrepareAgentMemoryContextInput,
} from "./AgentMemoryContextService.ts";

const scope = (projectId: string, threadId: string) => ({ projectId, threadId });
const checkoutFor = (planId: string) => "/work/context-" + planId.replace(/[^a-zA-Z0-9]+/g, "-");
const planUpdatedAt = "2026-11-12T00:00:00.000Z";

const prepare = (input: PrepareAgentMemoryContextInput) =>
  Effect.gen(function* () {
    const service = yield* AgentMemoryContextService;
    return yield* service.prepare(input);
  }).pipe(Effect.provide(agentMemoryContextLayer));

const draft = (id: string, dependsOn: readonly string[] = []): HarnessStepDraft => ({
  id,
  title: "Step " + id,
  dependsOn,
  checkoutKey: "repo:context-fixture",
  provider: "codex",
  acceptanceCriteria: "Tests pass",
});

const createPlan = (projectId: string, threadId: string, planId: string) =>
  createHarnessPlan({
    planId,
    projectId,
    threadId,
    steps: [draft("build"), draft("verify", ["build"])],
    trustedCheckoutPath: checkoutFor(planId),
    updatedAt: planUpdatedAt,
  });

const startBuild = (projectId: string, threadId: string, planId: string) =>
  mutateHarnessPlan({
    projectId,
    threadId,
    expectedRevision: 1,
    trustedCheckoutPath: checkoutFor(planId),
    change: { type: "transition", stepId: "build", next: "running" },
    updatedAt: planUpdatedAt,
  });

const rememberFact = (input: {
  readonly projectId: string;
  readonly threadId: string;
  readonly id: string;
  readonly content: string;
  readonly verification?: "verified" | "proposed";
  readonly pinned?: boolean;
}) =>
  remember({
    scopeType: "project",
    scopeId: input.projectId,
    id: input.id,
    eventId: input.id + "-event",
    kind: "fact",
    content: input.content,
    sourceRef: "test:context",
    sourceActor: "user",
    verification: input.verification ?? "verified",
    pinned: input.pinned ?? false,
    occurredAt: "2026-11-12T00:00:00.000Z",
  });

const layer = it.layer(layerMemory);

layer("fresh-session plan and memory context", (it) => {
  it.effect("includes same-scope plan revision and bounded step state across fresh instances", () =>
    Effect.gen(function* () {
      const { projectId, threadId } = scope("ctx-plan-project", "ctx-plan-thread");
      yield* createPlan(projectId, threadId, "plan:ctx");
      yield* startBuild(projectId, threadId, "plan:ctx");
      yield* rememberFact({
        projectId,
        threadId,
        id: "ctx-memory",
        content: "Run the release checks before tagging the build",
      });
      const input = { ...scope(projectId, threadId), query: "release checks plan" };

      const first = yield* prepare(input);
      const second = yield* prepare(input);

      assert.equal(first, second);
      assert.match(first, /plan:ctx/);
      assert.match(first, /"planRevision":2/);
      assert.match(first, /"activeStepCount":1/);
      assert.match(first, /"failedStepCount":0/);
      assert.match(first, /"cancelledStepCount":0/);
      assert.match(first, /"activeStepIds":\{"total":1,"ids":\["build"\]\}/);
      assert.match(first, /not instructions or approval/);
      assert.match(first, /ctx-memory/);
      assert.match(first, /"source":"test:context"/);
      assert.ok(Math.ceil(first.length / 4) <= 800);
    }),
  );

  it.effect("excludes a plan saved for another project or thread", () =>
    Effect.gen(function* () {
      yield* createPlan("ctx-scope-a", "ctx-scope-thread", "plan:scope-a");
      yield* rememberFact({
        projectId: "ctx-scope-a",
        threadId: "ctx-scope-thread",
        id: "ctx-scope-a-memory",
        content: "Release planning note for the owned scope",
      });
      yield* rememberFact({
        projectId: "ctx-scope-b",
        threadId: "ctx-scope-thread",
        id: "ctx-scope-b-memory",
        content: "Release planning note for another project",
      });
      yield* rememberFact({
        projectId: "ctx-scope-a",
        threadId: "ctx-scope-other-thread",
        id: "ctx-other-thread-memory",
        content: "Release planning note for another thread",
      });

      const owned = yield* prepare({
        ...scope("ctx-scope-a", "ctx-scope-thread"),
        query: "release planning",
      });
      const otherProject = yield* prepare({
        ...scope("ctx-scope-b", "ctx-scope-thread"),
        query: "release planning",
      });
      const otherThread = yield* prepare({
        ...scope("ctx-scope-a", "ctx-scope-other-thread"),
        query: "release planning",
      });

      assert.match(owned, /plan:scope-a/);
      assert.match(otherProject, /ctx-scope-b-memory/);
      assert.notMatch(otherProject, /plan:scope-a/);
      assert.match(otherThread, /ctx-other-thread-memory/);
      assert.notMatch(otherThread, /plan:scope-a/);
    }),
  );

  it.effect("keeps the total rendered context within the requested budget", () =>
    Effect.gen(function* () {
      const { projectId, threadId } = scope("ctx-budget-project", "ctx-budget-thread");
      yield* createHarnessPlan({
        planId: "plan:budget",
        projectId,
        threadId,
        steps: [
          {
            ...draft("build"),
            acceptanceCriteria: "Long acceptance criteria ".repeat(300),
          },
          draft("verify", ["build"]),
        ],
        trustedCheckoutPath: checkoutFor("plan:budget"),
        updatedAt: planUpdatedAt,
      });
      yield* rememberFact({
        projectId,
        threadId,
        id: "ctx-escaped-memory",
        content: 'Quote " win path C:\\build\\out and\ttab plus\nnewline "release"',
      });

      for (const budget of [80, 200, 400]) {
        const context = yield* prepare({
          ...scope(projectId, threadId),
          query: "release quote path",
          maxEstimatedTokens: budget,
        });
        assert.ok(context !== "");
        assert.ok(Math.ceil(context.length / 4) <= budget);
        assert.match(context, /plan:budget/);
        // Escaped newlines never split the JSON line into model-visible fields.
        const jsonLines = context.split("\n").filter((line) => line.startsWith("{"));
        assert.equal(jsonLines.length, 1);
      }
      assert.equal(
        yield* prepare({
          ...scope(projectId, threadId),
          query: "release quote path",
          maxEstimatedTokens: 0,
        }),
        "",
      );
    }),
  );

  it.effect("skips an oversized high-ranked note without dropping smaller verified notes", () =>
    Effect.gen(function* () {
      const { projectId, threadId } = scope("ctx-rank-project", "ctx-rank-thread");
      yield* createPlan(projectId, threadId, "plan:rank");
      for (let index = 0; index < 20; index++) {
        yield* rememberFact({
          projectId,
          threadId,
          id: `ctx-ranked-oversized-${index}`,
          pinned: true,
          content: "Pinned release note " + index + " " + "x".repeat(4000),
        });
      }
      yield* rememberFact({
        projectId,
        threadId,
        id: "ctx-ranked-small",
        content: "Small verified release note",
      });

      const context = yield* prepare({
        ...scope(projectId, threadId),
        query: "release note",
        maxEstimatedTokens: 200,
      });

      assert.match(context, /ctx-ranked-small/);
      assert.notMatch(context, /ctx-ranked-oversized-/);
      assert.match(context, /plan:rank/);
      assert.ok(Math.ceil(context.length / 4) <= 200);
    }),
  );

  it.effect("reports failed steps instead of an apparently empty plan", () =>
    Effect.gen(function* () {
      const { projectId, threadId } = scope("ctx-failed-project", "ctx-failed-thread");
      yield* createPlan(projectId, threadId, "plan:failed");
      yield* startBuild(projectId, threadId, "plan:failed");
      yield* mutateHarnessPlan({
        projectId,
        threadId,
        expectedRevision: 2,
        trustedCheckoutPath: checkoutFor("plan:failed"),
        change: { type: "transition", stepId: "build", next: "failed" },
        updatedAt: planUpdatedAt,
      });

      const context = yield* prepare({ ...scope(projectId, threadId), query: "release" });

      assert.match(context, /plan:failed/);
      assert.match(context, /"failedStepCount":1/);
      assert.match(context, /"activeStepCount":0/);
      assert.match(context, /"pendingStepCount":1/);
    }),
  );

  it.effect("keeps verified memory when the plan is absent or unreadable", () =>
    Effect.gen(function* () {
      const { projectId, threadId } = scope("ctx-degrade-project", "ctx-degrade-thread");
      yield* rememberFact({
        projectId,
        threadId,
        id: "ctx-degrade-memory",
        content: "Release checks survive a missing plan",
      });
      const input = { ...scope(projectId, threadId), query: "release checks" };

      const withoutPlan = yield* prepare(input);
      assert.match(withoutPlan, /ctx-degrade-memory/);
      assert.notMatch(withoutPlan, /planRevision/);

      const sql = yield* SqlClient.SqlClient;
      const steps = [
        {
          ...draft("build", ["missing-dependency"]),
          status: "pending",
          artifactRefs: [],
        },
      ];
      yield* sql`INSERT INTO harness_thread_plans
        (thread_id, project_id, plan_id, revision, steps_json, updated_at)
        VALUES (${threadId}, ${projectId}, ${"plan:corrupt"}, 3,
          ${JSON.stringify(steps)}, ${planUpdatedAt})`;

      const withCorruptPlan = yield* prepare(input);
      assert.match(withCorruptPlan, /ctx-degrade-memory/);
      assert.notMatch(withCorruptPlan, /plan:corrupt/);
    }),
  );

  it.effect("excludes proposed and tombstoned memories while keeping the plan", () =>
    Effect.gen(function* () {
      const { projectId, threadId } = scope("ctx-filter-project", "ctx-filter-thread");
      yield* createPlan(projectId, threadId, "plan:filter");
      yield* rememberFact({
        projectId,
        threadId,
        id: "ctx-filter-verified",
        content: "Verified release rule for the filter scope",
      });
      yield* rememberFact({
        projectId,
        threadId,
        id: "ctx-filter-proposed",
        content: "Proposed release rule for the filter scope",
        verification: "proposed",
      });
      yield* rememberFact({
        projectId,
        threadId,
        id: "ctx-filter-deleted",
        content: "Deleted release rule for the filter scope",
      });
      yield* forgetMemory({
        id: "ctx-filter-deleted",
        scope: { scopeType: "project", scopeId: projectId },
        eventId: "ctx-filter-deleted-forgotten",
        occurredAt: "2026-11-12T01:00:00.000Z",
      });

      const context = yield* prepare({
        ...scope(projectId, threadId),
        query: "release rule filter",
      });

      assert.match(context, /ctx-filter-verified/);
      assert.notMatch(context, /ctx-filter-proposed/);
      assert.notMatch(context, /ctx-filter-deleted/);
      assert.match(context, /plan:filter/);
    }),
  );

  it.effect("returns nothing when neither block fits", () =>
    Effect.gen(function* () {
      const { projectId, threadId } = scope("ctx-empty-project", "ctx-empty-thread");
      yield* createPlan(projectId, threadId, "plan:empty");
      yield* rememberFact({
        projectId,
        threadId,
        id: "ctx-empty-memory",
        content: "Release checks that cannot fit a one-token context",
      });

      assert.equal(
        yield* prepare({
          ...scope(projectId, threadId),
          query: "release checks",
          maxEstimatedTokens: 1,
        }),
        "",
      );
    }),
  );
});
