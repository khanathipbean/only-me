import { beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { createScenario } from "@/lib/scenarios";
import { findOrCreateUnassignedRequirement } from "@/lib/requirements";
import { createTestGroup } from "@/lib/test-groups";
import { createTestCase } from "@/lib/test-cases";
import {
  TestRunValidationError,
  addCasesToRun,
  createRun,
  listCandidateCases,
  listCaseIdsInRun,
  listCasesInRunPage,
  listRunsForProjectPage,
  removeCaseFromRun,
  removeCasesFromRun,
  setRunCaseResult,
  setRunDeletedAt,
  setRunCaseResults,
  setRunStatus,
  updateRunCaseNote,
  summariseRunResults,
  summariseRunScope,
} from "@/lib/test-runs";

vi.mock("@/auth", () => ({
  auth: vi.fn(),
}));

import { auth } from "@/auth";
import { POST as createProjectRoute } from "@/app/api/projects/route";
import { createUser, jsonRequest, sessionFor, uniqueCode, uniqueEmail } from "./support/fixtures";

const mockAuth = vi.mocked(auth);

/** A project with three Test Cases under one Group, ready to be re-tested. */
/* Takes no names: these tests wanted a project and an owner, not a
 * particular project and a particular owner. The numbers they spelled out by
 * hand existed only to keep one test apart from another, and kept failing to. */
async function seed() {
  const code = uniqueCode("prj-run");
  const owner = await createUser(uniqueEmail("run-owner"));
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

  const requirementId = await findOrCreateUnassignedRequirement(project.id, owner.id);
  const scenario = await createScenario(
    project.id,
    { name: `Scenario ${code}`, requirementId, expectedResult: "ok", priority: "MEDIUM" },
    owner.id,
  );
  const group = await createTestGroup(scenario.id, { name: `Group ${code}` }, owner.id);

  const cases = [];
  for (const suffix of ["A", "B", "C"]) {
    cases.push(
      await createTestCase(
        group.id,
        {
          name: `Case ${suffix} ${code}`,
          expectedResult: "ok",
          priority: "MEDIUM",
          steps: [{ step: "s", expectedResult: "r" }],
        },
        owner.id,
      ),
    );
  }

  return { owner, project, group, cases };
}

describe("test runs", () => {
  beforeEach(() => {
    mockAuth.mockReset();
  });

  it("records a result against the run and mirrors it onto the Test Case", async () => {
    const { owner, project, cases } = await seed();
    const run = await createRun(project.id, { name: "Sprint 1" }, owner.id);

    await addCasesToRun(run.id, cases.map((testCase) => testCase.id), owner.id);
    await setRunCaseResult(run.id, cases[0].id, { testResult: "FAILED" }, owner.id);

    const runCase = await prisma.testRunCase.findUniqueOrThrow({
      where: { testRunId_testCaseId: { testRunId: run.id, testCaseId: cases[0].id } },
    });
    expect(runCase.testResult).toBe("FAILED");
    expect(runCase.ranById).toBe(owner.id);
    expect(runCase.ranAt).not.toBeNull();

    // The lists and the dashboard still read this field as "latest result".
    const testCase = await prisma.testCase.findUniqueOrThrow({ where: { id: cases[0].id } });
    expect(testCase.testResult).toBe("FAILED");
  });

  it("keeps each round's result separate, so a re-test doesn't erase the last one", async () => {
    const { owner, project, cases } = await seed();

    const first = await createRun(project.id, { name: "Sprint 1" }, owner.id);
    await addCasesToRun(first.id, [cases[0].id], owner.id);
    await setRunCaseResult(first.id, cases[0].id, { testResult: "PASSED" }, owner.id);

    const second = await createRun(project.id, { name: "Sprint 2" }, owner.id);
    await addCasesToRun(second.id, [cases[0].id], owner.id);
    await setRunCaseResult(second.id, cases[0].id, { testResult: "FAILED" }, owner.id);

    const inFirst = await prisma.testRunCase.findUniqueOrThrow({
      where: { testRunId_testCaseId: { testRunId: first.id, testCaseId: cases[0].id } },
    });
    const inSecond = await prisma.testRunCase.findUniqueOrThrow({
      where: { testRunId_testCaseId: { testRunId: second.id, testCaseId: cases[0].id } },
    });

    expect(inFirst.testResult).toBe("PASSED");
    expect(inSecond.testResult).toBe("FAILED");
  });

  it("leaves the Test Case showing the newest round, whatever order results are typed in", async () => {
    const { owner, project, cases } = await seed();
    const testCase = cases[0];

    const older = await createRun(project.id, { name: "Sprint 1" }, owner.id);
    const newer = await createRun(project.id, { name: "Sprint 2" }, owner.id);
    await addCasesToRun(older.id, [testCase.id], owner.id);
    await addCasesToRun(newer.id, [testCase.id], owner.id);

    // The newer round reports first, then someone goes back and fills in the
    // older one — which is exactly what happened in practice, and used to
    // stamp the older answer onto the Test Case.
    await setRunCaseResult(newer.id, testCase.id, { testResult: "FAILED" }, owner.id);
    const late = await setRunCaseResult(
      older.id,
      testCase.id,
      { testResult: "SKIPPED", notes: "ran out of time" },
      owner.id,
    );

    // Both rounds keep their own answer.
    const inOlder = await prisma.testRunCase.findUniqueOrThrow({
      where: { testRunId_testCaseId: { testRunId: older.id, testCaseId: testCase.id } },
    });
    const inNewer = await prisma.testRunCase.findUniqueOrThrow({
      where: { testRunId_testCaseId: { testRunId: newer.id, testCaseId: testCase.id } },
    });
    expect(inOlder.testResult).toBe("SKIPPED");
    expect(inOlder.notes).toBe("ran out of time");
    expect(inNewer.testResult).toBe("FAILED");

    // The Test Case keeps the newer round's, and its notes are untouched.
    const after = await prisma.testCase.findUniqueOrThrow({ where: { id: testCase.id } });
    expect(after.testResult).toBe("FAILED");
    expect(after.notes).not.toBe("ran out of time");

    // And the caller is told, so it can say why nothing else moved.
    expect(late.mirrorHeldBy).toBe("Sprint 2");
  });

  it("mirrors again once the newest round has its own say", async () => {
    const { owner, project, cases } = await seed();
    const testCase = cases[0];

    const older = await createRun(project.id, { name: "Sprint 1" }, owner.id);
    const newer = await createRun(project.id, { name: "Sprint 2" }, owner.id);
    await addCasesToRun(older.id, [testCase.id], owner.id);
    await addCasesToRun(newer.id, [testCase.id], owner.id);

    // A newer round that holds the case but has recorded nothing does not hold
    // the mirror — only a round that has actually reported does.
    const first = await setRunCaseResult(older.id, testCase.id, { testResult: "PASSED" }, owner.id);
    expect(first.mirrorHeldBy).toBeNull();
    expect(
      (await prisma.testCase.findUniqueOrThrow({ where: { id: testCase.id } })).testResult,
    ).toBe("PASSED");

    // Then the newer round reports and takes it over.
    const second = await setRunCaseResult(newer.id, testCase.id, { testResult: "BLOCKED" }, owner.id);
    expect(second.mirrorHeldBy).toBeNull();
    expect(
      (await prisma.testCase.findUniqueOrThrow({ where: { id: testCase.id } })).testResult,
    ).toBe("BLOCKED");
  });

  it("refuses every change to a closed run", async () => {
    const { owner, project, cases } = await seed();
    const run = await createRun(project.id, { name: "Sprint 1" }, owner.id);
    await addCasesToRun(run.id, [cases[0].id], owner.id);
    await setRunStatus(run.id, "CLOSED", owner.id);

    await expect(
      setRunCaseResult(run.id, cases[0].id, { testResult: "PASSED" }, owner.id),
    ).rejects.toBeInstanceOf(TestRunValidationError);
    await expect(addCasesToRun(run.id, [cases[1].id], owner.id)).rejects.toBeInstanceOf(
      TestRunValidationError,
    );

    // Reopening lets the work continue.
    await setRunStatus(run.id, "OPEN", owner.id);
    await expect(
      setRunCaseResult(run.id, cases[0].id, { testResult: "PASSED" }, owner.id),
    ).resolves.toBeTruthy();
  });

  it("adds each case once and offers only the ones not already in the run", async () => {
    const { owner, project, cases } = await seed();
    const run = await createRun(project.id, { name: "Sprint 1" }, owner.id);

    expect(await listCandidateCases(project.id, run.id)).toHaveLength(3);

    const firstAdd = await addCasesToRun(run.id, [cases[0].id, cases[1].id], owner.id);
    expect(firstAdd.added).toBe(2);

    // The same ids again — the picker shouldn't be able to double-add a case.
    const secondAdd = await addCasesToRun(run.id, [cases[0].id, cases[1].id], owner.id);
    expect(secondAdd.added).toBe(0);

    const remaining = await listCandidateCases(project.id, run.id);
    expect(remaining.map((row) => row.id)).toEqual([cases[2].id]);
  });

  it("rejects a duplicate run name and an end date before the start", async () => {
    const { owner, project } = await seed();
    await createRun(project.id, { name: "Sprint 1" }, owner.id);

    await expect(createRun(project.id, { name: "Sprint 1" }, owner.id)).rejects.toBeInstanceOf(
      TestRunValidationError,
    );
    await expect(
      createRun(
        project.id,
        { name: "Sprint 2", startsOn: new Date("2026-02-01"), endsOn: new Date("2026-01-01") },
        owner.id,
      ),
    ).rejects.toBeInstanceOf(TestRunValidationError);
  });

  it("reports how far each run has got", async () => {
    const { owner, project, cases } = await seed();
    const run = await createRun(project.id, { name: "Sprint 1" }, owner.id);
    await addCasesToRun(run.id, cases.map((testCase) => testCase.id), owner.id);
    await setRunCaseResult(run.id, cases[0].id, { testResult: "PASSED" }, owner.id);

    const page = await listRunsForProjectPage(project.id);
    const row = page.items.find((item) => item.id === run.id);

    expect(row?._count.cases).toBe(3);
    expect(row?.ranCount).toBe(1);
  });
  it("lists a round's cases by the hierarchy, whatever order they were added in, carrying the Requirement and its Feature", async () => {
    const { owner, project } = await seed();

    // Two Modules, so the ordering has something to sort across. "Billing"
    // sorts after "Access" by name, and both carry sequence 0 by default.
    const [access, billing] = await Promise.all([
      prisma.module.create({ data: { projectId: project.id, name: "Access" } }),
      prisma.module.create({ data: { projectId: project.id, name: "Billing" } }),
    ]);

    async function caseUnder(mod: { id: string }, requirement: string, feature: string | null) {
      const req = await prisma.requirement.create({
        data: { projectId: project.id, moduleId: mod.id, name: requirement, feature },
      });
      const scenario = await createScenario(
        project.id,
        {
          name: `Scenario for ${requirement}`,
          requirementId: req.id,
          expectedResult: "ok",
          priority: "MEDIUM",
        },
        owner.id,
      );
      const group = await createTestGroup(scenario.id, { name: `Group ${requirement}` }, owner.id);
      return createTestCase(
        group.id,
        {
          name: `Case ${requirement}`,
          expectedResult: "ok",
          priority: "MEDIUM",
          steps: [{ step: "s", expectedResult: "r" }],
        },
        owner.id,
      );
    }

    const accessCase = await caseUnder(access, "Sign in", "Sharing Dashboard");
    const billingCase = await caseUnder(billing, "Issue invoice", null);

    const run = await createRun(project.id, { name: "Ordering" }, owner.id);
    // Added Billing first, which is where the old `createdAt` ordering put it.
    await addCasesToRun(run.id, [billingCase.id], owner.id);
    await addCasesToRun(run.id, [accessCase.id], owner.id);

    const { items } = await listCasesInRunPage(run.id);
    expect(items.map((row) => row.testCase.name)).toEqual([
      "Case Sign in",
      "Case Issue invoice",
    ]);

    // The page heads each group with these, so the query has to carry them.
    const first = items[0].testCase.testGroup.scenario.requirement;
    expect(first.module.name).toBe("Access");
    expect(first.name).toBe("Sign in");
    expect(first.feature).toBe("Sharing Dashboard");
    expect(items[1].testCase.testGroup.scenario.requirement.feature).toBeNull();
  });
  it("says which Modules and how many Requirements a round reaches across", async () => {
    const { owner, project } = await seed();

    const [access, billing] = await Promise.all([
      prisma.module.create({ data: { projectId: project.id, name: "Access" } }),
      prisma.module.create({ data: { projectId: project.id, name: "Billing" } }),
    ]);

    async function caseUnder(mod: { id: string }, requirement: string) {
      const req = await prisma.requirement.create({
        data: { projectId: project.id, moduleId: mod.id, name: requirement },
      });
      const scenario = await createScenario(
        project.id,
        {
          name: `Scenario ${requirement}`,
          requirementId: req.id,
          expectedResult: "ok",
          priority: "MEDIUM",
        },
        owner.id,
      );
      const group = await createTestGroup(scenario.id, { name: `Group ${requirement}` }, owner.id);
      return createTestCase(
        group.id,
        {
          name: `Case ${requirement}`,
          expectedResult: "ok",
          priority: "MEDIUM",
          steps: [{ step: "s", expectedResult: "r" }],
        },
        owner.id,
      );
    }

    const inRun = await Promise.all([
      caseUnder(access, "Sign in"),
      caseUnder(access, "Sign out"),
      caseUnder(billing, "Issue invoice"),
    ]);
    // A fourth Requirement that exists but is not in the round — the counts
    // are about this round, not about the project.
    await caseUnder(billing, "Refund");

    const run = await createRun(project.id, { name: "Scope" }, owner.id);
    await addCasesToRun(
      run.id,
      inRun.map((testCase) => testCase.id),
      owner.id,
    );

    const scope = await summariseRunScope(run.id);
    expect(scope.modules.map((mod) => mod.name)).toEqual(["Access", "Billing"]);
    expect(scope.requirementCount).toBe(3);

    // Each Module carries how it is going, counted only over its own cases.
    await setRunCaseResult(run.id, inRun[0].id, { testResult: "FAILED" }, owner.id);
    const after = await summariseRunScope(run.id);
    expect(after.modules.find((mod) => mod.name === "Access")!.results).toEqual([
      { result: "NOT_RUN", count: 1 },
      { result: "FAILED", count: 1 },
    ]);
    expect(after.modules.find((mod) => mod.name === "Billing")!.results).toEqual([
      { result: "NOT_RUN", count: 1 },
    ]);
  });
  it("saves a note without recording another answer", async () => {
    /* The two shared a form, so correcting a typo resubmitted the result and
     * appended an answer identical to the last — and Problem Cases, which
     * sorts by how many failures a case has cost, counted every pass over the
     * wording as another one. */
    const { owner, project, cases } = await seed();
    const run = await createRun(project.id, { name: "Noting" }, owner.id);
    await addCasesToRun(run.id, [cases[0].id], owner.id);
    await setRunCaseResult(
      run.id,
      cases[0].id,
      { testResult: "FAILED", notes: "sort by brokn" },
      owner.id,
    );

    const before = await prisma.testResultEvent.count({ where: { testCaseId: cases[0].id } });
    await updateRunCaseNote(run.id, cases[0].id, "sort by broken", owner.id);

    // No new answer.
    expect(await prisma.testResultEvent.count({ where: { testCaseId: cases[0].id } })).toBe(before);

    /* And the answer already recorded carries the corrected words, or the row
     * would say one thing and the square beside it another. */
    const event = await prisma.testResultEvent.findFirstOrThrow({
      where: { testCaseId: cases[0].id },
      orderBy: { recordedAt: "desc" },
    });
    expect(event.notes).toBe("sort by broken");
    expect(event.testResult).toBe("FAILED");

    const row = await prisma.testRunCase.findFirstOrThrow({
      where: { testRunId: run.id, testCaseId: cases[0].id },
    });
    expect(row.notes).toBe("sort by broken");
    // Mirrored onto the case too, the way a result is.
    expect((await prisma.testCase.findUniqueOrThrow({ where: { id: cases[0].id } })).notes).toBe(
      "sort by broken",
    );
  });

  it("keeps an actual result written before the answer was recorded", async () => {
    /* The order people work in: see what happened, write it down, then say
     * whether it passed. Splitting the two Saves meant the result's form no
     * longer carried the words — so recording the answer sent nothing for
     * them, and nothing overwrote what had been written. */
    const { owner, project, cases } = await seed();
    const run = await createRun(project.id, { name: "Writing first" }, owner.id);
    await addCasesToRun(run.id, [cases[0].id], owner.id);

    await updateRunCaseNote(run.id, cases[0].id, "Domain ไม่ขึ้นหลังกด Save", owner.id);
    await setRunCaseResult(run.id, cases[0].id, { testResult: "FAILED" }, owner.id);

    const row = await prisma.testRunCase.findFirstOrThrow({
      where: { testRunId: run.id, testCaseId: cases[0].id },
    });
    expect(row.notes).toBe("Domain ไม่ขึ้นหลังกด Save");
    expect(row.testResult).toBe("FAILED");

    /* And the answer carries them, so the square drawn for it has something
     * to say when somebody hovers it. */
    const event = await prisma.testResultEvent.findFirstOrThrow({
      where: { testCaseId: cases[0].id },
      orderBy: { recordedAt: "desc" },
    });
    expect(event.notes).toBe("Domain ไม่ขึ้นหลังกด Save");

    // An explicit empty note still clears it — only silence means "leave it".
    await setRunCaseResult(run.id, cases[0].id, { testResult: "PASSED", notes: null }, owner.id);
    expect(
      (await prisma.testRunCase.findFirstOrThrow({ where: { id: row.id } })).notes,
    ).toBeNull();
  });

  it("does not carry one answer's words onto the next", async () => {
    /* Only a round's first answer inherits what the row is holding. After
     * that the row still carries whatever described the answer before, and
     * putting "Domain did not appear" under a green square would be worse
     * than a square with nothing to say. */
    const { owner, project, cases } = await seed();
    const run = await createRun(project.id, { name: "Fixing" }, owner.id);
    await addCasesToRun(run.id, [cases[0].id], owner.id);

    await setRunCaseResult(
      run.id,
      cases[0].id,
      { testResult: "FAILED", notes: "Domain ไม่ขึ้น" },
      owner.id,
    );
    await setRunCaseResult(run.id, cases[0].id, { testResult: "PASSED" }, owner.id);

    const answers = await prisma.testResultEvent.findMany({
      where: { testCaseId: cases[0].id },
      orderBy: { recordedAt: "asc" },
    });
    expect(answers.map((a) => [a.testResult, a.notes])).toEqual([
      ["FAILED", "Domain ไม่ขึ้น"],
      ["PASSED", null],
    ]);

    /* And the row clears with it. It used to keep the old words while the new
     * answer got nothing, so the field said one thing and the history beside
     * it said another about the same moment — and the field is what somebody
     * reads first. */
    const row = await prisma.testRunCase.findFirstOrThrow({
      where: { testRunId: run.id, testCaseId: cases[0].id },
    });
    expect(row.notes).toBeNull();
    expect((await prisma.testCase.findUniqueOrThrow({ where: { id: cases[0].id } })).notes)
      .toBeNull();
  });

  it("still records an answer when the same result is saved again", async () => {
    /* Running it a second time and finding it broken again has taught
     * somebody something, and that is what the Save beside the result is
     * for. Only the words are free. */
    const { owner, project, cases } = await seed();
    const run = await createRun(project.id, { name: "Retesting" }, owner.id);
    await addCasesToRun(run.id, [cases[0].id], owner.id);

    await setRunCaseResult(run.id, cases[0].id, { testResult: "FAILED" }, owner.id);
    await setRunCaseResult(run.id, cases[0].id, { testResult: "FAILED" }, owner.id);

    expect(await prisma.testResultEvent.count({ where: { testCaseId: cases[0].id } })).toBe(2);
  });

  it("removes a case that has a result only when the caller says to", async () => {
    /* The refusal used to be flat, and the only way past it was to set the
     * result to Not Run — which clears `ranAt`, freed the case for removal,
     * and wrote an answer nobody meant to give into its history. The result
     * was destroyed either way; the detour just left a mark. */
    const { owner, project, cases } = await seed();
    const run = await createRun(project.id, { name: "Removing" }, owner.id);
    await addCasesToRun(run.id, [cases[0].id], owner.id);
    await setRunCaseResult(run.id, cases[0].id, { testResult: "PASSED" }, owner.id);

    // Still refused by default: nothing discards a result by accident.
    await expect(removeCaseFromRun(run.id, cases[0].id, owner.id)).rejects.toBeInstanceOf(
      TestRunValidationError,
    );
    expect(await listCaseIdsInRun(run.id)).toEqual([cases[0].id]);

    // Said out loud, it goes, and takes the round's record of it with it.
    await removeCaseFromRun(run.id, cases[0].id, owner.id, { discardResult: true });
    expect(await listCaseIdsInRun(run.id)).toEqual([]);
    expect(
      await prisma.testResultEvent.count({ where: { testCase: { id: cases[0].id } } }),
    ).toBe(0);
  });

  it("hands back every id a filter matches, not just the page in view", async () => {
    /* What "Select all N that match" acts on. The browser has only ever seen
     * one page, so the set is read here from the same filters the list was
     * drawn with — if the two ever came apart, a bulk action would touch rows
     * nobody had looked at. */
    const { owner, project, cases } = await seed();
    const run = await createRun(project.id, { name: "Selecting" }, owner.id);
    await addCasesToRun(
      run.id,
      cases.map((testCase) => testCase.id),
      owner.id,
    );
    await setRunCaseResult(run.id, cases[0].id, { testResult: "FAILED" }, owner.id);

    // Unfiltered: everything in the round, however the pages fall.
    const everything = await listCaseIdsInRun(run.id);
    expect(everything.sort()).toEqual(cases.map((testCase) => testCase.id).sort());

    // The page shows one at a time; the ids do not care.
    const firstPage = await listCasesInRunPage(run.id, { pageSize: 1 });
    expect(firstPage.items).toHaveLength(1);
    expect(everything.length).toBeGreaterThan(firstPage.items.length);

    // And a filter narrows both the same way.
    expect(await listCaseIdsInRun(run.id, { result: "FAILED" })).toEqual([cases[0].id]);
    expect(await listCaseIdsInRun(run.id, { search: "nothing like this" })).toEqual([]);
  });

  it("filters a round by result and by case name, without letting either touch the round's own totals", async () => {
    const { owner, project, cases } = await seed();
    const run = await createRun(project.id, { name: "Filtering" }, owner.id);
    await addCasesToRun(
      run.id,
      cases.map((testCase) => testCase.id),
      owner.id,
    );
    await setRunCaseResult(run.id, cases[0].id, { testResult: "FAILED" }, owner.id);
    await setRunCaseResult(run.id, cases[1].id, { testResult: "PASSED" }, owner.id);

    const failed = await listCasesInRunPage(run.id, { result: "FAILED" });
    expect(failed.items.map((row) => row.testCase.id)).toEqual([cases[0].id]);
    expect(failed.total).toBe(1);
    /* The point of the test: "N of M run" is a statement about the round, so
     * neither number may follow the filter. Reading "1 of 1 run" while the
     * round holds three cases would be worse than having no filter. */
    expect(failed.totalInRun).toBe(3);
    expect(failed.ranCount).toBe(2);

    const notRun = await listCasesInRunPage(run.id, { result: "NOT_RUN" });
    expect(notRun.items.map((row) => row.testCase.id)).toEqual([cases[2].id]);

    // Case-insensitive, and matched against the name, which carries the code.
    const byName = await listCasesInRunPage(run.id, { search: "case b" });
    expect(byName.items.map((row) => row.testCase.id)).toEqual([cases[1].id]);
    expect(byName.totalInRun).toBe(3);

    const both = await listCasesInRunPage(run.id, { result: "PASSED", search: "Case A" });
    expect(both.items).toHaveLength(0);

    const totals = await summariseRunResults(run.id);
    expect(totals).toEqual([
      { result: "NOT_RUN", count: 1 },
      { result: "PASSED", count: 1 },
      { result: "FAILED", count: 1 },
    ]);
  });
  it("gives each round in the list its result breakdown, and a ran count that agrees with it", async () => {
    const { owner, project, cases } = await seed();

    const worked = await createRun(project.id, { name: "Worked on" }, owner.id);
    await addCasesToRun(
      worked.id,
      cases.map((testCase) => testCase.id),
      owner.id,
    );
    await setRunCaseResult(worked.id, cases[0].id, { testResult: "PASSED" }, owner.id);
    await setRunCaseResult(worked.id, cases[1].id, { testResult: "FAILED" }, owner.id);

    // A round with no cases at all still has to come back, with nothing in it.
    await createRun(project.id, { name: "Untouched" }, owner.id);

    const { items } = await listRunsForProjectPage(project.id);
    const byName = new Map(items.map((run) => [run.name, run]));

    expect(byName.get("Worked on")!.results).toEqual([
      { result: "NOT_RUN", count: 1 },
      { result: "PASSED", count: 1 },
      { result: "FAILED", count: 1 },
    ]);
    // Derived from the same rows as the breakdown, so the two cannot disagree.
    expect(byName.get("Worked on")!.ranCount).toBe(2);

    expect(byName.get("Untouched")!.results).toEqual([]);
    expect(byName.get("Untouched")!.ranCount).toBe(0);
  });
  it("refuses to remove a case whose result is already recorded, and still removes one that is not", async () => {
    const { owner, project, cases } = await seed();
    const run = await createRun(project.id, { name: "Guarded" }, owner.id);
    await addCasesToRun(
      run.id,
      cases.map((testCase) => testCase.id),
      owner.id,
    );
    await setRunCaseResult(run.id, cases[0].id, { testResult: "PASSED" }, owner.id);

    /* The page only ever rendered Remove for a case with no `ranAt`, so this
     * was never reachable from a table row — but the rule lived in that markup
     * and nowhere else, and removing the case discards the result and every
     * attachment with it. */
    await expect(removeCaseFromRun(run.id, cases[0].id, owner.id)).rejects.toBeInstanceOf(
      TestRunValidationError,
    );
    // Nothing was taken on the way to refusing.
    expect(
      await prisma.testRunCase.count({ where: { testRunId: run.id, testCaseId: cases[0].id } }),
    ).toBe(1);

    await removeCaseFromRun(run.id, cases[1].id, owner.id);
    expect(
      await prisma.testRunCase.count({ where: { testRunId: run.id, testCaseId: cases[1].id } }),
    ).toBe(0);
  });
  it("acts on several cases at once, skipping the removes it must not do", async () => {
    const { owner, project, group, cases } = await seed();
    const run = await createRun(project.id, { name: "Bulk" }, owner.id);
    await addCasesToRun(
      run.id,
      cases.map((testCase) => testCase.id),
      owner.id,
    );

    const all = cases.map((testCase) => testCase.id);
    await setRunCaseResults(run.id, all, { testResult: "PASSED" }, owner.id);

    const recorded = await prisma.testRunCase.findMany({ where: { testRunId: run.id } });
    expect(recorded.every((row) => row.testResult === "PASSED")).toBe(true);
    // Looped through the single-case function, so the mirror onto the Test
    // Case still happens — an updateMany would have skipped it silently.
    const mirrored = await prisma.testCase.findMany({ where: { id: { in: all } } });
    expect(mirrored.every((row) => row.testResult === "PASSED")).toBe(true);

    // Every one of them now has a result, so none may be removed.
    expect(await removeCasesFromRun(run.id, all, owner.id)).toEqual({ removed: 0, skipped: 3 });
    expect(await prisma.testRunCase.count({ where: { testRunId: run.id } })).toBe(3);

    // A mixed selection: the unrun one goes, the rest are kept and counted.
    const fresh = await createTestCase(
      /* The group `seed()` built, handed over directly. This used to look it
       * up by name across the whole database, which would have found any
       * other project's group of the same name just as happily. */
      group.id,
      {
        name: "Not run yet",
        expectedResult: "ok",
        priority: "MEDIUM",
        steps: [{ step: "s", expectedResult: "r" }],
      },
      owner.id,
    );
    await addCasesToRun(run.id, [fresh.id], owner.id);

    expect(await removeCasesFromRun(run.id, [...all, fresh.id], owner.id)).toEqual({
      removed: 1,
      skipped: 3,
    });
    expect(await prisma.testRunCase.count({ where: { testRunId: run.id } })).toBe(3);
  });
});

/**
 * A name an archived round still holds.
 *
 * The unique key covers archived rounds, and the list shows Active ones by
 * default — so the plain "already exists" named a round that was nowhere on
 * the page the reader was looking at. A round is a record of what happened,
 * so it is not quietly revived the way an empty Module is; it is explained.
 */
describe("a name an archived round still holds", () => {
  it("says the clash is with an archived round, and where to find it", async () => {
    const { owner, project } = await seed();
    const run = await createRun(project.id, { name: "แดชบอร์ด" }, owner.id);
    await setRunDeletedAt(run.id, new Date(), owner.id);

    await expect(
      createRun(project.id, { name: "แดชบอร์ด" }, owner.id),
    ).rejects.toThrow(/archived round/);
    /* Not revived behind the reader's back: the round they archived is still
       archived, with whatever it recorded. */
    const after = await prisma.testRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(after.deletedAt).not.toBeNull();
  });

  it("still says the plain thing when the clash is with a live round", async () => {
    const { owner, project } = await seed();
    await createRun(project.id, { name: "Sprint 1" }, owner.id);

    await expect(createRun(project.id, { name: "Sprint 1" }, owner.id)).rejects.toThrow(
      /already exists in this project/,
    );
  });
});
