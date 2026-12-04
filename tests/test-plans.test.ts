import { beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";

vi.mock("@/auth", () => ({
  auth: vi.fn(),
}));

import { auth } from "@/auth";
import { POST as createProjectRoute } from "@/app/api/projects/route";
import { createModule } from "@/lib/modules";
import { createRequirement } from "@/lib/requirements";
import { createScenario } from "@/lib/scenarios";
import { createTestGroup } from "@/lib/test-groups";
import { createTestCase } from "@/lib/test-cases";
import { addCasesToRun, createRun, setRunCaseResult, setRunStatus } from "@/lib/test-runs";
import {
  TestPlanValidationError,
  addCasesToPlan,
  archiveTestPlan,
  createTestPlan,
  linkRunToPlan,
  listNewCasesForPlan,
  listOutstandingCases,
  listPlanCasesWithResults,
  listRunsForPlan,
  listTestPlansForProjectPage,
  planCaseIdsForNewRun,
  removeCasesFromPlan,
  summariseTestPlan,
  updateTestPlan,
} from "@/lib/test-plans";
import { createUser, jsonRequest, sessionFor, uniqueCode, uniqueEmail } from "./support/fixtures";

const mockAuth = vi.mocked(auth);

/** A project with one module, one requirement, one scenario, one group and
 *  `count` cases in it — the smallest thing a plan can have a scope over. */
async function setup(count = 4) {
  const code = uniqueCode("prj-plan");
  const owner = await createUser(uniqueEmail("plan-owner"));
  mockAuth.mockResolvedValue(sessionFor(owner.id) as never);
  const project = await (
    await createProjectRoute(
      jsonRequest("http://test/api/projects", "POST", {
        code,
        name: `Project ${code}`,
        status: "DRAFT",
      }),
    )
  ).json();

  const testModule = await createModule(project.id, "Policy", owner.id);
  const requirement = await createRequirement(
    project.id,
    { name: "REQ-1 สิทธิ์การเข้าถึง", moduleId: testModule.id, priority: "MEDIUM" },
    owner.id,
  );
  const scenario = await createScenario(
    project.id,
    {
      name: "ตรวจสอบสิทธิ์",
      requirementId: requirement.id,
      expectedResult: "ผ่าน",
      priority: "MEDIUM",
      tags: [],
    },
    owner.id,
  );
  const group = await createTestGroup(scenario.id, { name: "Navigation" }, owner.id);

  const cases = [];
  for (let index = 1; index <= count; index += 1) {
    cases.push(
      await createTestCase(
        group.id,
        {
          name: `TC-${index}`,
          expectedResult: "ok",
          priority: "MEDIUM",
          status: "READY",
          steps: [{ step: "s", expectedResult: "r" }],
        },
        owner.id,
      ),
    );
  }

  return { owner, project, testModule, requirement, scenario, group, cases };
}

function planInput(overrides = {}) {
  return {
    name: "UAT Phase 2",
    phase: "Sprint 12",
    objective: "ตรวจรับสิทธิ์ก่อนส่งมอบ",
    ownerId: "",
    ...overrides,
  };
}

/** A round under `plan` holding `cases`, with the results given. */
async function runWithResults(
  projectId: string,
  planId: string | null,
  name: string,
  ownerId: string,
  results: Array<[{ id: string }, "PASSED" | "FAILED" | "SKIPPED" | "BLOCKED" | null]>,
) {
  const run = await createRun(projectId, { name }, ownerId);
  await addCasesToRun(
    run.id,
    results.map(([testCase]) => testCase.id),
    ownerId,
  );
  for (const [testCase, result] of results) {
    if (result) {
      await setRunCaseResult(run.id, testCase.id, { testResult: result }, ownerId);
    }
  }
  if (planId) {
    await linkRunToPlan(run.id, planId, ownerId);
  }
  return run;
}

describe("test plans — the record", () => {
  beforeEach(() => {
    mockAuth.mockReset();
  });

  it("writes a plan, and refuses a second one by the same name", async () => {
    const { owner, project } = await setup();

    const plan = await createTestPlan(
      project.id,
      planInput({ ownerId: owner.id }),
      owner.id,
    );

    expect(plan.status).toBe("DRAFT");
    expect(plan.phase).toBe("Sprint 12");
    await expect(
      createTestPlan(project.id, planInput({ ownerId: owner.id }), owner.id),
    ).rejects.toBeInstanceOf(TestPlanValidationError);
  });

  it("refuses an owner who cannot open the project", async () => {
    const { owner, project } = await setup();
    const stranger = await createUser(uniqueEmail("plan-stranger"));

    await expect(
      createTestPlan(project.id, planInput({ ownerId: stranger.id }), owner.id),
    ).rejects.toBeInstanceOf(TestPlanValidationError);
  });

  it("refuses an end date before the start", async () => {
    const { owner, project } = await setup();

    await expect(
      createTestPlan(
        project.id,
        planInput({
          ownerId: owner.id,
          startsOn: new Date("2026-12-01"),
          endsOn: new Date("2026-11-01"),
        }),
        owner.id,
      ),
    ).rejects.toBeInstanceOf(TestPlanValidationError);
  });

  it("records what it did in the audit log", async () => {
    const { owner, project } = await setup();
    const plan = await createTestPlan(project.id, planInput({ ownerId: owner.id }), owner.id);

    const entries = await prisma.auditLog.findMany({
      where: { entityType: "TestPlan", entityId: plan.id },
    });

    expect(entries.map((entry) => entry.action)).toEqual(["create"]);
  });

  it("keeps an archived plan out of the list without deleting it", async () => {
    const { owner, project } = await setup();
    const plan = await createTestPlan(project.id, planInput({ ownerId: owner.id }), owner.id);

    await archiveTestPlan(plan.id, owner.id);
    const { plans } = await listTestPlansForProjectPage(project.id);

    expect(plans).toHaveLength(0);
    expect(await prisma.testPlan.findUnique({ where: { id: plan.id } })).not.toBeNull();
  });
});

describe("test plans — the scope", () => {
  beforeEach(() => {
    mockAuth.mockReset();
  });

  it("takes a case once however many times it is offered", async () => {
    const { owner, project, cases } = await setup();
    const plan = await createTestPlan(project.id, planInput({ ownerId: owner.id }), owner.id);

    /* What picking a Module and then one of its own cases amounts to: the
       pair is unique, so the second offer adds nothing. */
    const first = await addCasesToPlan(plan.id, cases.map((c) => c.id), owner.id);
    const second = await addCasesToPlan(plan.id, [cases[0].id, cases[1].id], owner.id);

    expect(first.added).toBe(4);
    expect(second.added).toBe(0);
    expect(await prisma.testPlanCase.count({ where: { testPlanId: plan.id } })).toBe(4);
  });

  it("refuses a case from another project, however the id arrived", async () => {
    const { owner, project } = await setup();
    const elsewhere = await setup(1);
    const plan = await createTestPlan(project.id, planInput({ ownerId: owner.id }), owner.id);

    const result = await addCasesToPlan(plan.id, [elsewhere.cases[0].id], owner.id);

    expect(result.added).toBe(0);
  });

  it("taking a case out of scope leaves the case and its results alone", async () => {
    const { owner, project, cases } = await setup();
    const plan = await createTestPlan(project.id, planInput({ ownerId: owner.id }), owner.id);
    await addCasesToPlan(plan.id, cases.map((c) => c.id), owner.id);
    await runWithResults(project.id, plan.id, "Round 1", owner.id, [[cases[0], "FAILED"]]);

    await removeCasesFromPlan(plan.id, [cases[0].id], owner.id);

    expect(await prisma.testPlanCase.count({ where: { testPlanId: plan.id } })).toBe(3);
    /* The case is still there, and so is what the round recorded about it. */
    const kept = await prisma.testCase.findUnique({ where: { id: cases[0].id } });
    expect(kept?.deletedAt).toBeNull();
    const runCase = await prisma.testRunCase.findFirst({ where: { testCaseId: cases[0].id } });
    expect(runCase?.testResult).toBe("FAILED");
  });

  it("offers the cases that have appeared since, rather than taking them", async () => {
    const { owner, project, testModule, group, cases } = await setup();
    const plan = await createTestPlan(project.id, planInput({ ownerId: owner.id }), owner.id);
    await addCasesToPlan(plan.id, cases.map((c) => c.id), owner.id);

    const later = await createTestCase(
      group.id,
      {
        name: "TC-added-later",
        expectedResult: "ok",
        priority: "MEDIUM",
        status: "READY",
        steps: [{ step: "s", expectedResult: "r" }],
      },
      owner.id,
    );

    const offered = await listNewCasesForPlan(plan.id, { moduleIds: [testModule.id] });

    expect(offered.map((row) => row.id)).toEqual([later.id]);
    /* Offered, not taken: the scope is a snapshot, and a denominator that
       moves on its own makes every figure above it unreadable. */
    expect(await prisma.testPlanCase.count({ where: { testPlanId: plan.id } })).toBe(4);
  });
});

describe("test plans — reading the rounds", () => {
  beforeEach(() => {
    mockAuth.mockReset();
  });

  it("counts a case once, from the newest round that reported on it", async () => {
    const { owner, project, cases } = await setup();
    const plan = await createTestPlan(project.id, planInput({ ownerId: owner.id }), owner.id);
    await addCasesToPlan(plan.id, cases.map((c) => c.id), owner.id);

    /* TC-1 fails, is fixed, and passes in the next round. TC-2 fails and
       stays failed. TC-3 is scheduled in the newest round but nobody has
       reached it, which must not overwrite what round one found. TC-4 is in
       no round at all. */
    await runWithResults(project.id, plan.id, "Round 1", owner.id, [
      [cases[0], "FAILED"],
      [cases[1], "FAILED"],
      [cases[2], "PASSED"],
    ]);
    await runWithResults(project.id, plan.id, "Round 2", owner.id, [
      [cases[0], "PASSED"],
      [cases[1], "FAILED"],
      [cases[2], null],
    ]);

    const summary = await summariseTestPlan(plan.id);

    expect(summary).toMatchObject({ cases: 4, runs: 2, passed: 2, failed: 1, notRun: 1 });
    expect(summary.progress).toBeCloseTo(75);
  });

  it("is at zero, not at nothing, before any round exists", async () => {
    const { owner, project, cases } = await setup();
    const plan = await createTestPlan(project.id, planInput({ ownerId: owner.id }), owner.id);
    await addCasesToPlan(plan.id, cases.map((c) => c.id), owner.id);

    const summary = await summariseTestPlan(plan.id);

    expect(summary).toMatchObject({ cases: 4, runs: 0, passed: 0, notRun: 4, progress: 0 });
  });

  it("ignores an archived round, which still owns its rows", async () => {
    const { owner, project, cases } = await setup();
    const plan = await createTestPlan(project.id, planInput({ ownerId: owner.id }), owner.id);
    await addCasesToPlan(plan.id, cases.map((c) => c.id), owner.id);
    const run = await runWithResults(project.id, plan.id, "Round 1", owner.id, [
      [cases[0], "PASSED"],
    ]);
    await prisma.testRun.update({ where: { id: run.id }, data: { deletedAt: new Date() } });

    const summary = await summariseTestPlan(plan.id);

    expect(summary).toMatchObject({ runs: 0, passed: 0, notRun: 4 });
  });

  it("reads a round that belongs to no plan as nobody's business", async () => {
    const { owner, project, cases } = await setup();
    const plan = await createTestPlan(project.id, planInput({ ownerId: owner.id }), owner.id);
    await addCasesToPlan(plan.id, cases.map((c) => c.id), owner.id);
    await runWithResults(project.id, null, "Ad hoc", owner.id, [[cases[0], "PASSED"]]);

    const summary = await summariseTestPlan(plan.id);

    expect(summary).toMatchObject({ runs: 0, passed: 0, notRun: 4 });
  });

  it("hands the detail page each case with where it came from", async () => {
    const { owner, project, cases } = await setup(1);
    const plan = await createTestPlan(project.id, planInput({ ownerId: owner.id }), owner.id);
    await addCasesToPlan(plan.id, [cases[0].id], owner.id);
    await runWithResults(project.id, plan.id, "Round 1", owner.id, [[cases[0], "FAILED"]]);

    const page = await listPlanCasesWithResults(plan.id);

    expect(page.total).toBe(1);
    expect(page.items[0]).toMatchObject({
      id: cases[0].id,
      moduleName: "Policy",
      requirementName: "REQ-1 สิทธิ์การเข้าถึง",
      result: "FAILED",
    });
  });

  /**
   * The scope table pages and filters like every other list on the site.
   * Worth its own tests because one of its three filters is unlike the
   * others: Module and name are columns and narrow the query, while the
   * latest result is resolved across the rounds under the plan and so is
   * applied after they are read — which means the paging has to run after
   * it too, or a filtered page would be sliced from the unfiltered set.
   */
  describe("the scope, paged and filtered", () => {
    it("pages the scope and clamps a page past the end", async () => {
      const { owner, project, cases } = await setup(12);
      const plan = await createTestPlan(project.id, planInput({ ownerId: owner.id }), owner.id);
      await addCasesToPlan(plan.id, cases.map((row) => row.id), owner.id);

      const first = await listPlanCasesWithResults(plan.id, { pageSize: 5 });
      expect(first.total).toBe(12);
      expect(first.totalPages).toBe(3);
      expect(first.items).toHaveLength(5);

      const last = await listPlanCasesWithResults(plan.id, { pageSize: 5, page: 3 });
      expect(last.items).toHaveLength(2);

      /* `?page=99` on a list that has three: the page is clamped rather than
         served empty, so nobody is shown a blank table that claims to exist. */
      const past = await listPlanCasesWithResults(plan.id, { pageSize: 5, page: 99 });
      expect(past.page).toBe(3);
      expect(past.items).toHaveLength(2);
    });

    it("narrows by case name", async () => {
      const { owner, project, cases } = await setup(12);
      const plan = await createTestPlan(project.id, planInput({ ownerId: owner.id }), owner.id);
      await addCasesToPlan(plan.id, cases.map((row) => row.id), owner.id);

      /* TC-1 and the three that start with it. The point is the count, not
         the names: a filter that reached only the current page would say 1. */
      const page = await listPlanCasesWithResults(plan.id, { search: "TC-1", pageSize: 2 });
      expect(page.total).toBe(4);
      expect(page.items).toHaveLength(2);
    });

    it("narrows by Module, which the other Module's cases do not answer", async () => {
      const { owner, project, cases, testModule } = await setup(2);
      const other = await createModule(project.id, "Billing", owner.id);
      const requirement = await createRequirement(
        project.id,
        { name: "REQ-2 ใบแจ้งหนี้", moduleId: other.id, priority: "MEDIUM" },
        owner.id,
      );
      const scenario = await createScenario(
        project.id,
        {
          name: "ออกใบแจ้งหนี้",
          requirementId: requirement.id,
          expectedResult: "ผ่าน",
          priority: "MEDIUM",
          tags: [],
        },
        owner.id,
      );
      const group = await createTestGroup(scenario.id, { name: "Billing" }, owner.id);
      const billingCase = await createTestCase(
        group.id,
        {
          name: "TC-BILL",
          expectedResult: "ok",
          priority: "MEDIUM",
          status: "READY",
          steps: [{ step: "s", expectedResult: "r" }],
        },
        owner.id,
      );

      const plan = await createTestPlan(project.id, planInput({ ownerId: owner.id }), owner.id);
      await addCasesToPlan(plan.id, [...cases.map((row) => row.id), billingCase.id], owner.id);

      const policy = await listPlanCasesWithResults(plan.id, { moduleId: testModule.id });
      expect(policy.total).toBe(2);
      expect(policy.items.every((row) => row.moduleName === "Policy")).toBe(true);

      const billing = await listPlanCasesWithResults(plan.id, { moduleId: other.id });
      expect(billing.total).toBe(1);
      expect(billing.items[0]).toMatchObject({ name: "TC-BILL", moduleName: "Billing" });
    });

    it("narrows by the latest result the rounds reported", async () => {
      const { owner, project, cases } = await setup(4);
      const plan = await createTestPlan(project.id, planInput({ ownerId: owner.id }), owner.id);
      await addCasesToPlan(plan.id, cases.map((row) => row.id), owner.id);
      await runWithResults(project.id, plan.id, "Round 1", owner.id, [
        [cases[0], "FAILED"],
        [cases[1], "PASSED"],
      ]);

      const failed = await listPlanCasesWithResults(plan.id, { result: "FAILED" });
      expect(failed.total).toBe(1);
      expect(failed.items[0]).toMatchObject({ id: cases[0].id, result: "FAILED" });

      /* The two nobody reported on. NOT_RUN is a real answer here, not the
         absence of one — it is what the table shows in that column. */
      const notRun = await listPlanCasesWithResults(plan.id, { result: "NOT_RUN" });
      expect(notRun.total).toBe(2);

      /* And the count is the filtered one, so page 2 of a filter cannot be
         sliced out of the unfiltered set. */
      const paged = await listPlanCasesWithResults(plan.id, { result: "NOT_RUN", pageSize: 1 });
      expect(paged.totalPages).toBe(2);
      expect(paged.items).toHaveLength(1);
    });
  });

  it("lists the rounds under it with how far each got", async () => {
    const { owner, project, cases } = await setup();
    const plan = await createTestPlan(project.id, planInput({ ownerId: owner.id }), owner.id);
    await addCasesToPlan(plan.id, cases.map((c) => c.id), owner.id);
    await runWithResults(project.id, plan.id, "Round 1", owner.id, [
      [cases[0], "PASSED"],
      [cases[1], "FAILED"],
      [cases[2], null],
    ]);

    const rows = await listRunsForPlan(plan.id);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: "Round 1", total: 3, recorded: 2, passed: 1, failed: 1 });
  });
});

describe("test plans — linking a round", () => {
  beforeEach(() => {
    mockAuth.mockReset();
  });

  it("writes the link and the phase, and touches no result", async () => {
    const { owner, project, cases } = await setup();
    const plan = await createTestPlan(
      project.id,
      planInput({ ownerId: owner.id, phase: "Sprint 12" }),
      owner.id,
    );
    const run = await createRun(project.id, { name: "Round 1", phase: "Sprint 9" }, owner.id);
    await addCasesToRun(run.id, [cases[0].id], owner.id);
    await setRunCaseResult(run.id, cases[0].id, { testResult: "FAILED" }, owner.id);
    await setRunStatus(run.id, "CLOSED", owner.id);

    const linked = await linkRunToPlan(run.id, plan.id, owner.id);

    /* The phase comes with the plan, so the two can never name different
       ones — the Dashboard filters by the label. */
    expect(linked.phase).toBe("Sprint 12");
    expect(linked.testPlanId).toBe(plan.id);
    /* And the round is otherwise exactly as it was. */
    expect(linked.status).toBe("CLOSED");
    const runCase = await prisma.testRunCase.findFirst({ where: { testRunId: run.id } });
    expect(runCase?.testResult).toBe("FAILED");
  });

  /* The question this answers: a plan drawn up after the testing has
     already happened. Its figures are read from the rounds as they stand,
     so linking a finished round shows what that round found — there is no
     notion of "results from after the link", and a plan that ignored them
     would read as untested work that is plainly done. */
  it("reads what a round already recorded, however late it is linked", async () => {
    const { owner, project, cases } = await setup(3);
    /* The round runs first, and reports on everything. */
    const run = await runWithResults(project.id, null, "Final", owner.id, [
      [cases[0], "PASSED"],
      [cases[1], "PASSED"],
      [cases[2], "FAILED"],
    ]);

    /* The plan is written afterwards. */
    const plan = await createTestPlan(project.id, planInput({ ownerId: owner.id }), owner.id);
    await addCasesToPlan(plan.id, cases.map((c) => c.id), owner.id);
    expect(await summariseTestPlan(plan.id)).toMatchObject({ passed: 0, notRun: 3, progress: 0 });

    await linkRunToPlan(run.id, plan.id, owner.id);

    const after = await summariseTestPlan(plan.id);
    expect(after).toMatchObject({ cases: 3, runs: 1, passed: 2, failed: 1, notRun: 0 });
    expect(after.progress).toBeCloseTo(100);

    /* And taking it out again forgets the results without touching them. */
    await linkRunToPlan(run.id, null, owner.id);
    expect(await summariseTestPlan(plan.id)).toMatchObject({ runs: 0, passed: 0, notRun: 3 });
    const kept = await prisma.testRunCase.findFirst({
      where: { testRunId: run.id, testCaseId: cases[0].id },
    });
    expect(kept?.testResult).toBe("PASSED");
  });

  it("refuses a plan from another project", async () => {
    const { owner, project, cases } = await setup();
    const elsewhere = await setup(1);
    const theirPlan = await createTestPlan(
      elsewhere.project.id,
      planInput({ ownerId: elsewhere.owner.id, name: "Theirs" }),
      elsewhere.owner.id,
    );
    const run = await createRun(project.id, { name: "Round 1" }, owner.id);
    await addCasesToRun(run.id, [cases[0].id], owner.id);

    await expect(linkRunToPlan(run.id, theirPlan.id, owner.id)).rejects.toBeInstanceOf(
      TestPlanValidationError,
    );
  });

  it("renaming the plan's phase carries its rounds with it", async () => {
    const { owner, project } = await setup();
    const plan = await createTestPlan(project.id, planInput({ ownerId: owner.id }), owner.id);
    const run = await createRun(project.id, { name: "Round 1" }, owner.id);
    await linkRunToPlan(run.id, plan.id, owner.id);

    await updateTestPlan(plan.id, planInput({ ownerId: owner.id, phase: "Sprint 13" }), owner.id);

    const after = await prisma.testRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(after.phase).toBe("Sprint 13");
  });
});

describe("test plans — the Completed guard", () => {
  beforeEach(() => {
    mockAuth.mockReset();
  });

  it("refuses Completed while a case in scope has not passed, and names them", async () => {
    const { owner, project, cases } = await setup();
    const plan = await createTestPlan(project.id, planInput({ ownerId: owner.id }), owner.id);
    await addCasesToPlan(plan.id, cases.map((c) => c.id), owner.id);
    await runWithResults(project.id, plan.id, "Round 1", owner.id, [
      [cases[0], "PASSED"],
      [cases[1], "FAILED"],
    ]);

    await expect(
      updateTestPlan(plan.id, planInput({ ownerId: owner.id, status: "COMPLETED" }), owner.id),
    ).rejects.toBeInstanceOf(TestPlanValidationError);

    /* Three: the one that failed, and the two no round reached. */
    expect(await listOutstandingCases(plan.id)).toHaveLength(3);
  });

  it("allows Completed once every case in scope has passed", async () => {
    const { owner, project, cases } = await setup(2);
    const plan = await createTestPlan(project.id, planInput({ ownerId: owner.id }), owner.id);
    await addCasesToPlan(plan.id, cases.map((c) => c.id), owner.id);
    await runWithResults(project.id, plan.id, "Round 1", owner.id, [
      [cases[0], "PASSED"],
      [cases[1], "FAILED"],
    ]);
    await runWithResults(project.id, plan.id, "Round 2", owner.id, [[cases[1], "PASSED"]]);

    const done = await updateTestPlan(
      plan.id,
      planInput({ ownerId: owner.id, status: "COMPLETED" }),
      owner.id,
    );

    expect(done.status).toBe("COMPLETED");
  });

  /* The other three are a person's word about their own intentions. Only
     Completed claims something the rounds can contradict. */
  it("lets the other three states be set whatever the rounds say", async () => {
    const { owner, project, cases } = await setup();
    const plan = await createTestPlan(project.id, planInput({ ownerId: owner.id }), owner.id);
    await addCasesToPlan(plan.id, cases.map((c) => c.id), owner.id);

    for (const status of ["IN_PROGRESS", "ON_HOLD", "DRAFT"] as const) {
      const saved = await updateTestPlan(
        plan.id,
        planInput({ ownerId: owner.id, status }),
        owner.id,
      );
      expect(saved.status).toBe(status);
    }
  });
});

/**
 * What a new round starts with, when it is created under a plan.
 *
 * A round is either the whole phase or a retest of what the phase has not
 * got through yet. Both are one step from the create form; neither is the
 * scope as it stands later, because a round is a snapshot.
 */
describe("planCaseIdsForNewRun", () => {
  it("offers the whole scope, and the scope minus what has passed", async () => {
    const { owner, project, cases } = await setup(4);
    const plan = await createTestPlan(project.id, planInput({ ownerId: owner.id }), owner.id);
    await addCasesToPlan(plan.id, cases.map((c) => c.id), owner.id);

    /* Nothing has reported, so nothing has passed: the two answers agree,
       which is the truth about a plan with no rounds under it. */
    expect((await planCaseIdsForNewRun(plan.id, "all")).sort()).toEqual(
      cases.map((c) => c.id).sort(),
    );
    expect((await planCaseIdsForNewRun(plan.id, "outstanding")).sort()).toEqual(
      cases.map((c) => c.id).sort(),
    );

    await runWithResults(project.id, plan.id, "Round 1", owner.id, [
      [cases[0], "PASSED"],
      [cases[1], "PASSED"],
      [cases[2], "FAILED"],
      [cases[3], null],
    ]);

    expect((await planCaseIdsForNewRun(plan.id, "all")).length).toBe(4);
    /* The failure and the one nobody reached — the retest round. A pass is
       the only answer that takes a case out of it. */
    expect((await planCaseIdsForNewRun(plan.id, "outstanding")).sort()).toEqual(
      [cases[2].id, cases[3].id].sort(),
    );
  });

  it("does not carry cases added to the plan after a round was made", async () => {
    const { owner, project, cases } = await setup(3);
    const plan = await createTestPlan(project.id, planInput({ ownerId: owner.id }), owner.id);
    await addCasesToPlan(plan.id, [cases[0].id], owner.id);

    const first = await planCaseIdsForNewRun(plan.id, "all");
    expect(first).toEqual([cases[0].id]);

    await addCasesToPlan(plan.id, [cases[1].id, cases[2].id], owner.id);

    /* The next round asked for would start with three. The one already made
       from `first` keeps its one: nothing reaches back into it. */
    expect((await planCaseIdsForNewRun(plan.id, "all")).length).toBe(3);
    expect(first).toEqual([cases[0].id]);
  });
});

/**
 * A name an archived plan still holds.
 *
 * The unique key in the database covers archived plans too, so a check that
 * asked only about live ones passed the write straight to Prisma, which
 * refused it with a P2002 the page could only render as a crash.
 */
describe("a name an archived plan still holds", () => {
  it("is refused in words, not by the database", async () => {
    const { owner, project } = await setup(1);
    const plan = await createTestPlan(
      project.id,
      planInput({ name: "Reused", ownerId: owner.id }),
      owner.id,
    );
    await archiveTestPlan(plan.id, owner.id);

    await expect(
      createTestPlan(project.id, planInput({ name: "Reused", ownerId: owner.id }), owner.id),
    ).rejects.toThrow(TestPlanValidationError);
    /* And it says which kind of clash it is, because an archived plan is not
       on the list the reader is looking at. */
    await expect(
      createTestPlan(project.id, planInput({ name: "Reused", ownerId: owner.id }), owner.id),
    ).rejects.toThrow(/archived/);
  });
});
