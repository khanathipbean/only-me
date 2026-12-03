import { prisma } from "@/lib/prisma";
import { writeAuditLog } from "@/lib/audit";
import { notifyProject } from "@/lib/notifications";
import { paginate, type PageFilters } from "@/lib/pagination";
import { deleteFile } from "@/lib/storage";
import { rollUpAfter, statusFromResult } from "@/lib/status-rollup";
import type { Prisma, TestResult } from "@/generated/prisma/client";
import { notifyBounced, workOpsForResult } from "@/lib/work";

export class TestRunValidationError extends Error {}

export type TestRunInput = {
  name: string;
  /** Six sprints to a phase here. Free text rather than a table: a phase has
   *  no dates and no status of its own — only the rounds inside it do. */
  phase?: string | null;
  startsOn?: Date | null;
  endsOn?: Date | null;
};

/** Every phase this project has used, for the pickers to offer. */
export async function listPhasesForProject(projectId: string) {
  const rows = await prisma.testRun.findMany({
    where: { projectId, deletedAt: null, phase: { not: null } },
    select: { phase: true },
    distinct: ["phase"],
    orderBy: { phase: "asc" },
  });
  return rows.map((row) => row.phase as string);
}

/**
 * Matches an existing phase case-insensitively and answers with the spelling
 * already in use, so "phase 2" typed against a project that says "Phase 2"
 * joins that phase instead of starting a second one beside it. The same guard
 * `Requirement.feature` has, for the same reason.
 */
async function normalizePhase(projectId: string, raw: string | null | undefined) {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return null;
  }
  const known = await listPhasesForProject(projectId);
  return known.find((value) => value.toLowerCase() === trimmed.toLowerCase()) ?? trimmed;
}

function validate(input: TestRunInput) {
  if (!input.name?.trim()) {
    throw new TestRunValidationError("Run name is required");
  }
  if (input.startsOn && input.endsOn && input.startsOn > input.endsOn) {
    throw new TestRunValidationError("The end date cannot be before the start date");
  }
}

/** Live Test Cases only, and only where the whole chain above them is live —
 *  an archived Scenario's cases are not work anyone is being asked to do. */
const LIVE_CASE = {
  deletedAt: null,
  testGroup: { deletedAt: null, scenario: { deletedAt: null } },
} as const;

/* The order the summary reads in, worst-news-first after the unrun ones, and
 * typed rather than borrowed from `TEST_RESULT_OPTIONS` — that list exists to
 * fill a <select> and its values are plain strings. */
const RESULT_ORDER = ["NOT_RUN", "PASSED", "FAILED", "BLOCKED", "SKIPPED"] as const satisfies
  readonly TestResult[];

const RUN_WITH_PROGRESS = {
  _count: { select: { cases: true } },
  createdBy: { select: { id: true, name: true } },
  /* The plan this round answers to, where it has one. Two columns, so the
     list can show it per row without a query each. */
  testPlan: { select: { id: true, name: true } },
} as const;

export type TestRunFilters = {
  search?: string;
  status?: "OPEN" | "CLOSED";
  archived?: boolean;
  overdue?: boolean;
};

/** Same reasoning as `projectListWhere`'s `AND` array: `status` and
 *  `overdue` can each want to constrain `status` (an explicit filter, and
 *  overdue's own "must still be OPEN"), and spreading both into one object
 *  let whichever came last silently win — dropping the overdue exclusion
 *  whenever an explicit status was also chosen, so `status=CLOSED&overdue=1`
 *  returned CLOSED runs despite `isTestRunOverdue` never considering a
 *  CLOSED run overdue. */
function runWhere(projectId: string, filters: TestRunFilters) {
  return {
    projectId,
    deletedAt: filters.archived ? { not: null } : null,
    AND: [
      ...(filters.status ? [{ status: filters.status }] : []),
      ...(filters.overdue
        ? [{ endsOn: { lt: new Date() } }, { status: "OPEN" as const }]
        : []),
      ...(filters.search
        ? [{ name: { contains: filters.search, mode: "insensitive" as const } }]
        : []),
    ],
  };
}

export async function listRunsForProjectPage(
  projectId: string,
  filters: TestRunFilters & PageFilters = {},
) {
  const where = runWhere(projectId, filters);
  const page = await paginate(
    filters,
    () => prisma.testRun.count({ where }),
    ({ skip, take }) =>
      prisma.testRun.findMany({
        where,
        include: RUN_WITH_PROGRESS,
        orderBy: [{ createdAt: "desc" }],
        skip,
        take,
      }),
  );

  /* How each round stands, in one grouped query rather than one per row — a
   * project with many rounds would otherwise be N round trips. Grouped by
   * result as well as by round, so the list can say how a round is going and
   * not only how far along it is: `ranCount` then falls out of the same rows
   * instead of costing a second query. */
  const runIds = page.items.map((run) => run.id);
  const rows = await prisma.testRunCase.groupBy({
    by: ["testRunId", "testResult"],
    where: { testRunId: { in: runIds } },
    _count: { _all: true },
  });
  const byRun = new Map<string, Map<TestResult, number>>();
  for (const row of rows) {
    const counts = byRun.get(row.testRunId) ?? new Map<TestResult, number>();
    counts.set(row.testResult, row._count._all);
    byRun.set(row.testRunId, counts);
  }

  return {
    ...page,
    items: page.items.map((run) => {
      const counts = byRun.get(run.id);
      const results = RESULT_ORDER.map((result) => ({
        result,
        count: counts?.get(result) ?? 0,
      })).filter((entry) => entry.count > 0);
      return {
        ...run,
        results,
        ranCount: results
          .filter((entry) => entry.result !== "NOT_RUN")
          .reduce((sum, entry) => sum + entry.count, 0),
      };
    }),
  };
}

export async function getRunById(id: string) {
  return prisma.testRun.findUnique({ where: { id }, include: RUN_WITH_PROGRESS });
}

/** Plus a synthesized `projectId`, the same shape `getTestCaseWithProjectId`
 *  returns — this is what the run-case attachment routes check role against. */
export async function getRunCaseWithProjectId(id: string) {
  const runCase = await prisma.testRunCase.findUnique({
    where: { id },
    include: { testRun: { select: { projectId: true } } },
  });
  if (!runCase) {
    return null;
  }
  return { ...runCase, projectId: runCase.testRun.projectId };
}

/* Shared by the whole-round and the one-page query below. They were two
 * copies of the same object, with a comment on the second claiming a sameness
 * nothing enforced — and only one of them would have grown the Requirement
 * level. */
const RUN_CASE_INCLUDE = {
  ranBy: { select: { id: true, name: true } },
  attachments: { orderBy: { uploadedAt: "desc" } },
  testCase: {
    select: {
      id: true,
      name: true,
      priority: true,
      deletedAt: true,
      /* Who is fixing it, and how far they have got — the round is where a
       * failure is found, so it is also where one is handed over. A person,
       * not the raw id the column holds. */
      workState: true,
      dueAt: true,
      assignee: { select: { id: true, name: true, email: true } },
      condition: true,
      preconditions: true,
      testData: true,
      expectedResult: true,
      steps: { orderBy: { sequence: "asc" } },
      testGroup: {
        select: {
          id: true,
          name: true,
          sequence: true,
          scenario: {
            select: {
              id: true,
              name: true,
              /* A round draws on several Requirements, and nothing stops it
               * drawing on several Modules — so "Scenario › Test Group" alone
               * leaves two similarly-named groups indistinguishable. Reached
               * through a relation the query already walks: a wider row, not
               * another query. The results export has carried these two
               * levels all along; the page it shares a round with did not. */
              requirement: {
                select: {
                  id: true,
                  name: true,
                  feature: true,
                  module: { select: { id: true, name: true } },
                },
              },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.TestRunCaseInclude;

/* Hierarchy order, not the order cases were added.
 *
 * `createdAt` put a round in the order someone happened to pick cases in,
 * which the page then grouped — so adding from the same Test Group twice gave
 * it two separate headings, and a group larger than one page was split across
 * two of them under a repeated heading. Ordering by the tree keeps every
 * group whole and contiguous, and is what lets the page print a Module and
 * Requirement line only where it changes.
 *
 * Module carries an explicit `sequence`; the levels below it have none that
 * spans siblings, so they fall back to name. */
const RUN_CASE_ORDER = [
  { testCase: { testGroup: { scenario: { requirement: { module: { sequence: "asc" } } } } } },
  { testCase: { testGroup: { scenario: { requirement: { module: { name: "asc" } } } } } },
  { testCase: { testGroup: { scenario: { requirement: { name: "asc" } } } } },
  { testCase: { testGroup: { scenario: { name: "asc" } } } },
  { testCase: { testGroup: { sequence: "asc" } } },
  { testCase: { name: "asc" } },
] satisfies Prisma.TestRunCaseOrderByWithRelationInput[];

/** One page of a round at a time: a round with thousands of cases rendered
 *  every one of them into the DOM at once otherwise, on a page opened
 *  routinely rather than occasionally like the export. `ranCount` is counted
 *  separately rather than derived from the page's own rows, since "N of M
 *  run" has to mean the whole round, not just whichever page is showing. */
export type RunCaseFilters = PageFilters & {
  /** One result to show. During a round the question is almost always "what
   *  is left" or "what failed" — both are this filter. */
  result?: TestResult;
  /** Matched against the Test Case's name, which carries its code
   *  ("TC-PM-044 …"), so typing either finds it. */
  search?: string;
};

/**
 * Just the Test Case ids a filter matches, every page of them.
 *
 * For "select all 200, not just the 25 you can see". The ids are read on the
 * server from the same filters the list was drawn with rather than collected
 * in the browser, so the set a bulk action touches is the set the reader was
 * looking at — and the page the reader is on has nothing to do with it.
 */
export async function listCaseIdsInRun(testRunId: string, filters: RunCaseFilters = {}) {
  const rows = await prisma.testRunCase.findMany({
    where: {
      testRunId,
      ...(filters.result ? { testResult: filters.result } : {}),
      ...(filters.search
        ? { testCase: { name: { contains: filters.search, mode: "insensitive" as const } } }
        : {}),
    },
    select: { testCaseId: true },
  });
  return rows.map((row) => row.testCaseId);
}

export async function listCasesInRunPage(testRunId: string, filters: RunCaseFilters = {}) {
  const where = {
    testRunId,
    ...(filters.result ? { testResult: filters.result } : {}),
    ...(filters.search
      ? { testCase: { name: { contains: filters.search, mode: "insensitive" as const } } }
      : {}),
  };

  /* `ranCount` and `totalInRun` deliberately ignore `where`: "N of M run" is a
   * statement about the round, and a filter that made it read "3 of 5" while
   * the round holds 59 cases would be worse than no filter at all. Same
   * reason `filteredTotal` is reported separately rather than reusing it. */
  const [page, ranCount, totalInRun] = await Promise.all([
    paginate(
      filters,
      () => prisma.testRunCase.count({ where }),
      ({ skip, take }) =>
        prisma.testRunCase.findMany({
          where,
          include: RUN_CASE_INCLUDE,
          orderBy: RUN_CASE_ORDER,
          skip,
          take,
        }),
    ),
    prisma.testRunCase.count({ where: { testRunId, testResult: { not: "NOT_RUN" } } }),
    prisma.testRunCase.count({ where: { testRunId } }),
  ]);
  return { ...page, ranCount, totalInRun };
}

/**
 * How the round stands, by result — the whole round, never the filtered view.
 *
 * "30 of 59 run" says how far along it is but not how it is going; a round
 * can be finished and still be mostly red. One grouped count answers both,
 * and gives the result filter something to hang off: every number here is a
 * link that narrows the list to exactly those rows.
 */
export async function summariseRunResults(testRunId: string) {
  const rows = await prisma.testRunCase.groupBy({
    by: ["testResult"],
    where: { testRunId },
    _count: { _all: true },
  });
  const counts = new Map(rows.map((row) => [row.testResult, row._count._all]));
  return RESULT_ORDER.map((result) => ({ result, count: counts.get(result) ?? 0 })).filter(
    (entry) => entry.count > 0,
  );
}

/**
 * Which Modules and how many Requirements a round actually draws on.
 *
 * The page below it is paginated and grouped, so the fact that a round spans
 * three Modules is something you could previously only work out by scrolling
 * to the end and remembering what you saw. It is a property of the whole
 * round, so it is stated once at the top instead.
 *
 * Asked of the Module and Requirement tables filtered by "has a case in this
 * round", rather than by reading every TestRunCase and folding it here: a
 * round of several thousand cases would otherwise pull several thousand rows
 * across to count a handful of names. The result is bounded by how many
 * Modules the project has.
 */
export async function summariseRunScope(testRunId: string) {
  const inThisRun = {
    some: {
      testGroups: { some: { testCases: { some: { runCases: { some: { testRunId } } } } } },
    },
  };

  const [modules, requirementCount] = await Promise.all([
    prisma.module.findMany({
      where: { requirements: { some: { scenarios: inThisRun } } },
      select: { id: true, name: true },
      orderBy: [{ sequence: "asc" }, { name: "asc" }],
    }),
    prisma.requirement.count({ where: { scenarios: inThisRun } }),
  ]);

  /* And how each Module is going, since the page bands the list by Module and
   * "the round is 40% done" says nothing about whether one of them is the part
   * that is failing.
   *
   * One grouped query per Module rather than one for all of them: Prisma's
   * groupBy takes scalar columns of the table it is on, and the Module here is
   * four relations away. The alternative — reading every TestRunCase with its
   * moduleId and folding in JS — is one query but grows with the round, while
   * this grows with the number of Modules the round touches, which the list
   * above has just shown to be two or three. */
  const withResults = await Promise.all(
    modules.map(async (mod) => {
      const rows = await prisma.testRunCase.groupBy({
        by: ["testResult"],
        where: {
          testRunId,
          testCase: { testGroup: { scenario: { requirement: { moduleId: mod.id } } } },
        },
        _count: { _all: true },
      });
      const counts = new Map(rows.map((row) => [row.testResult, row._count._all]));
      return {
        ...mod,
        results: RESULT_ORDER.map((result) => ({ result, count: counts.get(result) ?? 0 })).filter(
          (entry) => entry.count > 0,
        ),
      };
    }),
  );

  return { modules: withResults, requirementCount };
}

/** Every case in a round with its full ancestor chain, for the results
 *  export. The round's own page stops at Scenario and Test Group, because
 *  that is what it groups by; this needs Requirement and Module too. */
export async function listRunResultsForExport(testRunId: string) {
  return prisma.testRunCase.findMany({
    where: { testRunId },
    include: {
      ranBy: { select: { name: true } },
      testCase: {
        select: {
          name: true,
          priority: true,
          testGroup: {
            select: {
              name: true,
              scenario: {
                select: {
                  name: true,
                  requirement: {
                    select: { name: true, module: { select: { name: true } } },
                  },
                },
              },
            },
          },
        },
      },
    },
    orderBy: [{ createdAt: "asc" }],
  });
}

export async function createRun(projectId: string, input: TestRunInput, actorId: string) {
  validate(input);
  const name = input.name.trim();

  const clash = await prisma.testRun.findUnique({
    where: { projectId_name: { projectId, name } },
  });
  if (clash) {
    /* An archived round keeps its name — the unique key does not ask about
     * `deletedAt`, and a round is a record of what happened, so it is not
     * quietly revived the way an empty Module is. Say which it is: the list
     * shows Active rounds by default, so otherwise this names a round that
     * is nowhere on the page the reader is looking at. */
    if (clash.deletedAt) {
      throw new TestRunValidationError(
        `"${name}" is an archived round in this project. Set Show to Archived to restore it, or pick another name.`,
      );
    }
    throw new TestRunValidationError(`"${name}" already exists in this project`);
  }

  const run = await prisma.testRun.create({
    data: {
      projectId,
      name,
      phase: await normalizePhase(projectId, input.phase),
      startsOn: input.startsOn ?? null,
      endsOn: input.endsOn ?? null,
      createdById: actorId,
    },
  });

  await writeAuditLog({
    entityType: "TestRun",
    entityId: run.id,
    action: "create",
    actorId,
    projectId,
    newValue: run,
  });

  return run;
}

export async function updateRun(id: string, input: TestRunInput, actorId: string) {
  validate(input);
  const before = await prisma.testRun.findUniqueOrThrow({ where: { id } });
  requireOpen(before.status);

  const run = await prisma.testRun.update({
    where: { id },
    data: {
      name: input.name.trim(),
      phase: await normalizePhase(before.projectId, input.phase),
      startsOn: input.startsOn ?? null,
      endsOn: input.endsOn ?? null,
    },
  });

  await writeAuditLog({
    entityType: "TestRun",
    entityId: id,
    action: "update",
    actorId,
    projectId: before.projectId,
    oldValue: before,
    newValue: run,
  });

  return run;
}

/**
 * A closed round is the record of what happened, so nothing in it may change.
 * Every write path calls this first — without it the history this feature
 * exists to keep would be editable after the fact.
 */
function requireOpen(status: "OPEN" | "CLOSED") {
  if (status === "CLOSED") {
    throw new TestRunValidationError("This run is closed. Reopen it to make changes.");
  }
}

/** Same guard, for `attachments.ts` — a round's evidence is part of its
 *  record too, so it stops changing the moment the round closes, exactly
 *  like the result it's attached to. */
export async function assertRunOpenForCase(runCaseId: string) {
  const runCase = await prisma.testRunCase.findUniqueOrThrow({
    where: { id: runCaseId },
    include: { testRun: { select: { status: true } } },
  });
  requireOpen(runCase.testRun.status);
}

export async function setRunStatus(id: string, status: "OPEN" | "CLOSED", actorId: string) {
  const before = await prisma.testRun.findUniqueOrThrow({ where: { id } });
  const run = await prisma.testRun.update({
    where: { id },
    data: { status, closedAt: status === "CLOSED" ? new Date() : null },
  });

  await writeAuditLog({
    entityType: "TestRun",
    entityId: id,
    action: status === "CLOSED" ? "close" : "reopen",
    actorId,
    projectId: before.projectId,
    oldValue: { status: before.status },
    newValue: { status },
  });

  if (status === "CLOSED") {
    const byResult = await prisma.testRunCase.groupBy({
      by: ["testResult"],
      where: { testRunId: id },
      _count: { _all: true },
    });
    const total = byResult.reduce((sum, row) => sum + row._count._all, 0);
    const passed = byResult.find((row) => row.testResult === "PASSED")?._count._all ?? 0;
    const percent = total > 0 ? Math.round((passed / total) * 100) : 0;

    await notifyProject({
      projectId: before.projectId,
      type: "TEST_RUN_CLOSED",
      title: `Test Run "${run.name}" closed`,
      body: `${passed} of ${total} test cases passed (${percent}%).`,
      link: `/projects/${before.projectId}/runs/${id}`,
      actorId,
      excludeUserId: actorId,
    });
  }

  return run;
}

export async function setRunDeletedAt(id: string, deletedAt: Date | null, actorId: string) {
  const before = await prisma.testRun.findUniqueOrThrow({ where: { id } });
  const run = await prisma.testRun.update({ where: { id }, data: { deletedAt } });

  await writeAuditLog({
    entityType: "TestRun",
    entityId: id,
    action: deletedAt ? "archive" : "restore",
    actorId,
    projectId: before.projectId,
  });

  return run;
}

export type RunCandidateFilters = {
  moduleId?: string;
  requirementId?: string;
  scenarioId?: string;
  testGroupId?: string;
  priority?: string;
  lastResult?: TestResult;
  search?: string;
};

/**
 * The Test Cases that could be added to a round: everything live in the
 * project that isn't in this round already. The chain above each one comes
 * back with it so the picker can group rather than repeat it per row.
 */
export async function listCandidateCases(
  projectId: string,
  testRunId: string,
  filters: RunCandidateFilters = {},
) {
  const where: Prisma.TestCaseWhereInput = {
    ...LIVE_CASE,
    testGroup: {
      deletedAt: null,
      ...(filters.testGroupId ? { id: filters.testGroupId } : {}),
      scenario: {
        deletedAt: null,
        projectId,
        ...(filters.scenarioId ? { id: filters.scenarioId } : {}),
        ...(filters.requirementId ? { requirementId: filters.requirementId } : {}),
        ...(filters.moduleId ? { requirement: { moduleId: filters.moduleId } } : {}),
      },
    },
    ...(filters.priority ? { priority: filters.priority as never } : {}),
    ...(filters.lastResult ? { testResult: filters.lastResult } : {}),
    ...(filters.search ? { name: { contains: filters.search, mode: "insensitive" } } : {}),
    runCases: { none: { testRunId } },
  };

  return prisma.testCase.findMany({
    where,
    select: {
      id: true,
      name: true,
      priority: true,
      testResult: true,
      testGroup: {
        select: {
          id: true,
          name: true,
          sequence: true,
          scenario: { select: { id: true, name: true } },
        },
      },
    },
    orderBy: [{ testGroup: { sequence: "asc" } }, { name: "asc" }],
  });
}

/**
 * Adds a batch in one insert. Picking a whole Module can mean well over a
 * hundred cases, and a row-at-a-time loop is what puts the CSV import over
 * the hosting time limit today — the same mistake is not worth repeating.
 */
export async function addCasesToRun(testRunId: string, testCaseIds: string[], actorId: string) {
  const run = await prisma.testRun.findUniqueOrThrow({ where: { id: testRunId } });
  requireOpen(run.status);

  if (testCaseIds.length === 0) {
    return { added: 0 };
  }

  // Only cases that really belong to this project and aren't in the round.
  const eligible = await prisma.testCase.findMany({
    where: {
      id: { in: testCaseIds },
      ...LIVE_CASE,
      testGroup: { deletedAt: null, scenario: { deletedAt: null, projectId: run.projectId } },
      runCases: { none: { testRunId } },
    },
    select: { id: true },
  });

  const result = await prisma.testRunCase.createMany({
    data: eligible.map((testCase) => ({ testRunId, testCaseId: testCase.id })),
  });

  await writeAuditLog({
    entityType: "TestRun",
    entityId: testRunId,
    action: "add-cases",
    actorId,
    projectId: run.projectId,
    newValue: { added: result.count },
  });

  return { added: result.count };
}

export async function removeCaseFromRun(
  testRunId: string,
  testCaseId: string,
  actorId: string,
  options: { discardResult?: boolean } = {},
) {
  const run = await prisma.testRun.findUniqueOrThrow({ where: { id: testRunId } });
  requireOpen(run.status);

  const runCase = await prisma.testRunCase.findUniqueOrThrow({
    where: { testRunId_testCaseId: { testRunId, testCaseId } },
  });

  /* A recorded result is the round's record of what happened, and removing
   * the case takes it — along with whatever was attached as evidence — with
   * no way back. So the caller has to say it means to.
   *
   * It used to be a flat refusal, and that was worse than no rule at all: the
   * only way out was to set the result to Not Run, which clears `ranAt` and
   * made the case removable — so the result was destroyed anyway, and an
   * answer nobody meant to give was written into the case's history on the
   * way past. A rule with no way forward is a rule people route around.
   *
   * The check stays in the function rather than in the page that draws the
   * button: a caller that is not a table row — the bulk panel, a future API
   * route — would otherwise walk straight past it. */
  if (runCase.ranAt && !options.discardResult) {
    throw new TestRunValidationError(
      "This case already has a result in this run. Removing it would discard that result and anything attached to it.",
    );
  }

  // No `onDelete: Cascade` on Attachment.runCase — deleting a TestRunCase
  // that still has one attached would fail on the foreign key. Storage
  // objects are removed after the transaction commits, same reasoning as
  // `purgeTestCases`: an object store isn't part of it, and a failure there
  // must not undo a delete the database has already accepted.
  const attachments = await prisma.attachment.findMany({
    where: { runCaseId: runCase.id },
    select: { storageKey: true },
  });
  await prisma.$transaction([
    prisma.attachment.deleteMany({ where: { runCaseId: runCase.id } }),
    /* Same reasoning as the attachments above: no `onDelete` is declared
     * anywhere in this schema, so the database refuses to delete a row while
     * anything still points at it. */
    /* The round's own answers only. An answer recorded outside a round
     * belongs to the case, not to this row, and taking the case out of the
     * round must not take it. */
    prisma.testResultEvent.deleteMany({ where: { testRunCaseId: runCase.id } }),
    prisma.testRunCase.delete({ where: { id: runCase.id } }),
  ]);
  await Promise.all(attachments.map((attachment) => deleteFile(attachment.storageKey)));

  await writeAuditLog({
    entityType: "TestRun",
    entityId: testRunId,
    action: "remove-case",
    actorId,
    projectId: run.projectId,
    oldValue: { testCaseId },
  });
}

/**
 * The one place a result is written. It records the result against the round,
 * and mirrors it onto `TestCase.testResult` — which every list and the
 * Dashboard's default view read as "the latest result" — in the same
 * transaction, so the two can never disagree.
 *
 * "Latest" means *the newest round*, not the most recent keystroke. Before
 * this guard the mirror was last-write-wins, so recording into an older round
 * after a newer one had already reported stamped the older answer onto the
 * Test Case: four cases ended up showing Sprint 5's SKIPPED while Sprint 6 had
 * them as FAILED. Which round is newer is decided by `createdAt`, the same
 * order the Dashboard's round picker lists them in, and the only ordering
 * every round has — `startsOn` is optional and often unset.
 *
 * A round that merely holds the case does not hold the mirror: it has to have
 * recorded something. An archived round holds nothing at all.
 */
/**
 * The note for a result already recorded, without recording another one.
 *
 * Saving a note used to go through `setRunCaseResult`, because the field
 * shared a form with the result — so correcting a typo appended another
 * answer identical to the last. That is not a lie about the round, but it is
 * a lie about the case: Problem Cases sorts by how many failures a case has
 * cost, and three passes over the wording made a case look three times worse
 * than one that had actually failed once.
 *
 * Recording the same answer again is still a real event and still appends one
 * — a tester who runs it a second time and finds it broken again has learned
 * something. That is what the Save beside the result is for. This is for the
 * words.
 *
 * The latest answer's own note moves with it. The two describe the same
 * attempt, and leaving the event behind would have the row saying one thing
 * and the square beside it another.
 */
export async function updateRunCaseNote(
  testRunId: string,
  testCaseId: string,
  notes: string | null,
  actorId: string,
) {
  const run = await prisma.testRun.findUniqueOrThrow({ where: { id: testRunId } });
  requireOpen(run.status);

  const runCase = await prisma.testRunCase.findUniqueOrThrow({
    where: { testRunId_testCaseId: { testRunId, testCaseId } },
  });

  const latest = await prisma.testResultEvent.findFirst({
    where: { testRunCaseId: runCase.id },
    orderBy: { recordedAt: "desc" },
    select: { id: true },
  });

  /* The same guard the result takes: the case's own columns mirror whichever
   * round spoke last, and a note typed into an older round must not overwrite
   * what a newer one said. */
  const newerRound = await prisma.testRunCase.findFirst({
    where: {
      testCaseId,
      testResult: { not: "NOT_RUN" },
      testRun: { deletedAt: null, createdAt: { gt: run.createdAt } },
    },
    select: { id: true },
  });

  await prisma.$transaction([
    prisma.testRunCase.update({
      where: { id: runCase.id },
      data: { notes },
    }),
    ...(latest
      ? [prisma.testResultEvent.update({ where: { id: latest.id }, data: { notes } })]
      : []),
    ...(newerRound
      ? []
      : [
          prisma.testCase.update({
            where: { id: testCaseId },
            data: { notes, updatedById: actorId },
          }),
        ]),
  ]);

  return { mirrored: !newerRound };
}

export async function setRunCaseResult(
  testRunId: string,
  testCaseId: string,
  input: { testResult: TestResult; notes?: string | null },
  actorId: string,
) {
  const run = await prisma.testRun.findUniqueOrThrow({ where: { id: testRunId } });
  requireOpen(run.status);

  const before = await prisma.testRunCase.findUniqueOrThrow({
    where: { testRunId_testCaseId: { testRunId, testCaseId } },
  });

  const newerRound = await prisma.testRunCase.findFirst({
    where: {
      testCaseId,
      testResult: { not: "NOT_RUN" },
      testRun: { deletedAt: null, createdAt: { gt: run.createdAt } },
    },
    select: { testRun: { select: { name: true } } },
    orderBy: { testRun: { createdAt: "desc" } },
  });

  const ran = input.testResult !== "NOT_RUN";
  const derivedStatus = statusFromResult(input.testResult);

  /* A repair in flight, if there is one. Read here rather than inside the
   * transaction below, which takes prepared queries and so cannot look
   * anything up. */
  const workBefore = await prisma.testCase.findUnique({
    where: { id: testCaseId },
    select: { id: true, name: true, workState: true, assigneeId: true, dueAt: true, priority: true },
  });

  /* What this answer does to a repair in flight — worked out here because the
   * transaction below takes prepared queries and so cannot look anything up,
   * and skipped when a newer round has spoken, for the same reason the case's
   * own columns are: this round is no longer the one being read. */
  const work =
    workBefore && !newerRound
      ? workOpsForResult(prisma, workBefore, actorId, input.testResult)
      : { ops: [], bouncedTo: null };
  const priorAnswers = await prisma.testResultEvent.count({
    where: { testRunCaseId: before.id },
  });

  /**
   * The actual result this answer is recorded with — and the row's, because
   * the two must agree.
   *
   * A round's first answer takes what the row is already carrying. People
   * work in that order: see what happened, write it down, then say whether it
   * passed, and splitting the two Saves meant the result's form stopped
   * carrying the words.
   *
   * Every answer after it starts blank. The row is still holding whatever
   * described the answer before, and keeping it would put "Domain did not
   * appear" under a green square. The row used to keep it while the new
   * answer got nothing, so the field said one thing and the history beside it
   * said another about the same moment.
   */
  const recordedNotes =
    input.notes !== undefined ? input.notes : priorAnswers === 0 ? before.notes : null;

  const [, runCase] = await prisma.$transaction([
    /* The row below holds only the latest answer, so every answer is also
     * appended beside it. A case that failed, was fixed and passed inside one
     * round used to end it reading PASSED with no sign of the rest — which is
     * the normal shape of a round, and the part worth knowing. */
    prisma.testResultEvent.create({
      data: {
        /* Both: the case is what the history is read by, the round is what
         * says where this answer was given. */
        testCase: { connect: { id: testCaseId } },
        testRunCase: {
          connect: { testRunId_testCaseId: { testRunId, testCaseId } },
        },
        testResult: input.testResult,
        notes: recordedNotes,
        recordedBy: { connect: { id: actorId } },
      },
    }),
    prisma.testRunCase.update({
      where: { testRunId_testCaseId: { testRunId, testCaseId } },
      data: {
        testResult: input.testResult,
        notes: recordedNotes,
        ranById: ran ? actorId : null,
        ranAt: ran ? new Date() : null,
      },
    }),
    // Skipped entirely when a newer round has spoken — including the notes,
    // which belong to the result they were written beside.
    ...(newerRound
      ? []
      : [
          prisma.testCase.update({
            where: { id: testCaseId },
            data: {
              testResult: input.testResult,
              notes: recordedNotes,
              /* The result settles the case's status as well, by the same
               * rule the Test Case page uses. Null for NOT_RUN, which leaves
               * a case nobody has reached with the status it was given. */
              ...(derivedStatus ? { status: derivedStatus } : {}),
              updatedById: actorId,
            },
          }),
        ]),
    ...work.ops,
  ]);

  /* After the transaction, not inside it: the array form takes prepared
   * queries, and the walk up has to read each level before it can write the
   * next. A newer round having spoken means this round changed no status, so
   * there is nothing above to settle either. */
  if (derivedStatus && !newerRound) {
    const testCase = await prisma.testCase.findUnique({
      where: { id: testCaseId },
      select: { testGroupId: true },
    });
    if (testCase) {
      await rollUpAfter("testGroup", testCase.testGroupId);
    }
  }

  await writeAuditLog({
    entityType: "TestCase",
    entityId: testCaseId,
    action: "run-result",
    actorId,
    projectId: run.projectId,
    oldValue: { testRunId, testResult: before.testResult },
    newValue: {
      testRunId,
      testResult: input.testResult,
      // Recorded so the trail explains why the Test Case did not move.
      ...(newerRound ? { mirrorHeldBy: newerRound.testRun.name } : {}),
    },
  });

  /* After the transaction, never inside it: a notification about work that
   * was rolled back is worse than none. */
  if (work.bouncedTo && workBefore) {
    await notifyBounced(work.bouncedTo, run.projectId, workBefore.name, actorId);
  }

  if (input.testResult === "FAILED") {
    const testCase = await prisma.testCase.findUniqueOrThrow({
      where: { id: testCaseId },
      select: { name: true },
    });
    await notifyProject({
      projectId: run.projectId,
      type: "TEST_CASE_FAILED",
      title: "Test case failed in latest run",
      body: `"${testCase.name}" failed in ${run.name}.`,
      link: `/projects/${run.projectId}/runs/${testRunId}`,
      actorId,
      excludeUserId: actorId,
    });
  }

  return {
    ...runCase,
    /** The newer round whose result the Test Case keeps showing, if any. The
     *  caller tells the user, so recording into an older round doesn't read as
     *  a save that failed. */
    mirrorHeldBy: newerRound?.testRun.name ?? null,
  };
}

/**
 * The same two actions, over several cases at once.
 *
 * Both loop the single-case functions rather than reaching for `updateMany` /
 * `deleteMany`. Those would be one statement each and would skip everything
 * that makes the single versions correct: the result mirror onto `TestCase`
 * with its newest-round rule, the attachment rows and the storage objects
 * behind them, and an audit entry per case. A bulk path that quietly does
 * less than the path beside it is the kind of difference nobody finds until
 * the numbers disagree.
 */
export async function setRunCaseResults(
  testRunId: string,
  testCaseIds: string[],
  input: { testResult: TestResult },
  actorId: string,
) {
  for (const testCaseId of testCaseIds) {
    await setRunCaseResult(testRunId, testCaseId, input, actorId);
  }
  return { updated: testCaseIds.length };
}

/**
 * Cases with a result are skipped, not refused: someone ticking twenty rows
 * should not have the whole action fail because one of them has been run.
 * What was skipped comes back so the caller can say so — silently doing less
 * than the button promised is the failure this returns a number to avoid.
 */
export async function removeCasesFromRun(
  testRunId: string,
  testCaseIds: string[],
  actorId: string,
) {
  const removable = await prisma.testRunCase.findMany({
    where: { testRunId, testCaseId: { in: testCaseIds }, ranAt: null },
    select: { testCaseId: true },
  });
  const removableIds = new Set(removable.map((row) => row.testCaseId));

  for (const testCaseId of removableIds) {
    await removeCaseFromRun(testRunId, testCaseId, actorId);
  }
  return { removed: removableIds.size, skipped: testCaseIds.length - removableIds.size };
}
