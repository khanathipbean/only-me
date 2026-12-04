import Link from "next/link";
import { EmptyState } from "@/components/ui/EmptyState";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/auth";
import { requireCapabilityOrNotFound } from "@/lib/permissions";
import { getProjectById } from "@/lib/projects";
import { listModulesForProject } from "@/lib/modules";
import { listRequirementsForProject } from "@/lib/requirements";
import {
  TestRunValidationError,
  addCasesToRun,
  listCaseIdsInRun,
  updateRunCaseNote,
  getRunById,
  listCandidateCases,
  listCasesInRunPage,
  removeCaseFromRun,
  removeCasesFromRun,
  setRunCaseResult,
  setRunCaseResults,
  setRunStatus,
  summariseRunResults,
  summariseRunScope,
} from "@/lib/test-runs";
import { Pagination } from "@/components/ui/Pagination";
import { withToast } from "@/lib/toast";
import {
  AttachmentValidationError,
  deleteAttachment,
  getRunCaseAttachmentWithProjectId,
  saveRunCaseAttachment,
} from "@/lib/attachments";
import { previewMode, getFileKind } from "@/lib/project-files";
import { Breadcrumb } from "@/components/Breadcrumb";
import { formatDate } from "@/lib/dates";
import { CasePicker } from "@/components/CasePicker";
import {
  RunCaseSelectCell,
  RunCaseSelectHeader,
  RunCaseSelectToggle,
  RunCaseSelection,
} from "@/components/RunCaseSelection";
import { ConfirmForm } from "@/components/ConfirmForm";
import { DismissibleAlert } from "@/components/DismissibleAlert";
import { FilePreview } from "@/components/FilePreview";
import { RunHistoryList } from "@/components/RunHistoryList";
import { listRunHistoryForCases } from "@/lib/run-history";
import { FilterForm } from "@/components/FilterForm";
import { nameOr, testRunBreadcrumb } from "@/lib/breadcrumb";
import { PageHeader } from "@/components/ui/PageHeader";
import { Modal } from "@/components/ui/Modal";
import { ExpandableRow } from "@/components/ui/ExpandableRow";
import { DetailField, DetailFields } from "@/components/ui/DetailFields";
import { Badge, priorityTone, testResultFieldClass, testResultTone } from "@/components/ui/Badge";
import { IconButton } from "@/components/ui/Button";
import { TrashIcon } from "@/components/icons";
import { isTestRunOverdue, isWorkOverdue } from "@/lib/deadlines";

import { SubmitButton } from "@/components/SubmitButton";
import { Select } from "@/components/ui/Select";
import { TEST_RESULT_OPTIONS, PRIORITY_OPTIONS } from "@/lib/enums";
import {
  formRowClass,
  inputClass,
  labelClass,
  mutedTextClass,
  pageClass,
  tableClass,
  tableWrapClass,
  tdCenterClass,
  tdClass,
  thCenterClass,
  thClass,
} from "@/lib/ui";
import type { TestResult } from "@/generated/prisma/client";
import { invalidateRouteCache } from "@/lib/revalidate";
import { listAllMembers } from "@/lib/members";
import {
  WORK_STATE_LABELS,
  WorkValidationError,
  assignCase,
  assignCases,
} from "@/lib/work";
import { InlineSelect } from "@/components/InlineSelect";
import { errorHref, listHrefWithFilters } from "@/lib/hrefs";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string; runId: string }>;
}) {
  const { id, runId } = await params;
  const [project, run] = await Promise.all([getProjectById(id), getRunById(runId)]);
  return { title: run ? `${run.name} · ${project?.name ?? "Test Run"}` : "Test Run" };
}

export default async function TestRunPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string; runId: string }>;
  searchParams: Promise<{
    moduleId?: string;
    requirementId?: string;
    priority?: string;
    lastResult?: string;
    search?: string;
    error?: string;
    picking?: string;
    attachmentError?: string;
    /* The run list's own two, deliberately not sharing names with the picker's
       `search`/`lastResult` above — both sets live in the same query string,
       and one form clearing the other's field is the bug that shape invites. */
    result?: string;
    caseSearch?: string;
    page?: string;
    pageSize?: string;
  }>;
}) {
  const { id: projectId, runId } = await params;
  const {
    moduleId,
    requirementId,
    priority,
    lastResult,
    search,
    error,
    picking,
    attachmentError,
    result,
    caseSearch,
    page,
    pageSize,
  } = await searchParams;
  const session = await auth();

  await requireCapabilityOrNotFound(session!.user.id, projectId, "runs.view");

  const [project, run] = await Promise.all([getProjectById(projectId), getRunById(runId)]);
  if (!run || run.projectId !== projectId) {
    notFound();
  }

  // `picking` only survives a filter change so the dialog reopens after the
  // navigation it causes; it no longer decides whether the list is loaded.
  const isPicking = picking === "1";
  const hasFilters = Boolean(moduleId || requirementId || priority || lastResult || search);

  const [casePage, resultTotals, scope, modules, requirements, candidates, members] =
    await Promise.all([
    listCasesInRunPage(runId, {
      page: page ? Number(page) : undefined,
      pageSize: pageSize ? Number(pageSize) : undefined,
      result: result as TestResult | undefined,
      search: caseSearch,
    }),
    summariseRunResults(runId),
    summariseRunScope(runId),
    listModulesForProject(projectId),
    listRequirementsForProject(projectId),
    listCandidateCases(projectId, runId, {
      moduleId,
      requirementId,
      priority,
      lastResult: lastResult as TestResult | undefined,
      search,
    }),
    /* Who a failure can be handed to. Everybody on the project rather than
     * the Devs alone: a case is handed to whoever is going to look at it,
     * and which role they hold is the wrong question to answer with a
     * disappearing name. */
    listAllMembers({ projectId }),
  ]);
  const cases = casePage.items;

  /* One query for every case on this page, not one per row: a round shows
   * dozens at a time, and a round trip per row is how a page gets slow
   * without anyone being able to say which change did it. */
  const runHistory = await listRunHistoryForCases(cases.map((row) => row.testCase.id));

  /* "Unassigned" first, and named rather than blank: an empty first option
   * reads as "nothing chosen yet" when what it means is "nobody is on this".
   * The name, falling back to the email — an account created but never named
   * would otherwise be an empty row in the list. */
  const assigneeOptions = [
    { value: "", label: "Unassigned" },
    ...members.map((member) => ({
      value: member.user.id,
      label: member.user.name || member.user.email,
    })),
  ];

  const isOpen = run.status === "OPEN";
  const ran = casePage.ranCount;

  const basePath = `/projects/${projectId}/runs/${runId}`;

  /**
   * Where an action sends the reader back to: the page they were on, with the
   * filters they had set.
   *
   * Every action used to redirect to `basePath` bare, so recording a result
   * on page three of a filtered list put the reader back on page one with the
   * filters cleared — then they had to find their place again before the next
   * case. Only the list's own view state is carried; the picker's fields and
   * the one-shot `error`/`toast` are left behind on purpose.
   */
  const { query: listQueryString, href: listHref } = listHrefWithFilters(basePath, {
    result,
    caseSearch,
    page,
    pageSize,
  });
  /* Grouped by Scenario then Test Group: the chain above a case is what tells
   * two cases of the same name apart, and repeating four levels on every row
   * would bury the case itself.
   *
   * Above that heading goes where the group came from — Module, Requirement
   * and its Feature — because a round draws on several Requirements and
   * nothing stops it drawing on several Modules, and two groups can carry the
   * same Scenario name under different ones. It prints only where it differs
   * from the group before: a round confined to one Requirement would
   * otherwise repeat the same line down the whole page. That collapsing is
   * only honest because the query now returns cases in hierarchy order
   * (`RUN_CASE_ORDER`), so everything sharing a Requirement is contiguous. */
  const groups = new Map<
    string,
    {
      moduleId: string;
      module: string;
      requirement: string;
      feature: string | null;
      scenario: string;
      testGroup: string;
      rows: typeof cases;
    }
  >();
  for (const row of cases) {
    const key = row.testCase.testGroup.id;
    const bucket = groups.get(key);
    if (bucket) {
      bucket.rows.push(row);
    } else {
      const { scenario } = row.testCase.testGroup;
      groups.set(key, {
        moduleId: scenario.requirement.module.id,
        module: scenario.requirement.module.name,
        requirement: scenario.requirement.name,
        feature: scenario.requirement.feature,
        scenario: scenario.name,
        testGroup: row.testCase.testGroup.name,
        rows: [row],
      });
    }
  }

  async function addCases(formData: FormData) {
    "use server";
    invalidateRouteCache();
    const session = await auth();
    await requireCapabilityOrNotFound(session!.user.id, projectId, "runs.manage");
    const ids = formData.getAll("testCaseId").map(String).filter(Boolean);
    let added = 0;
    try {
      ({ added } = await addCasesToRun(runId, ids, session!.user.id));
    } catch (err) {
      if (err instanceof TestRunValidationError) {
        redirect(withToast(listHref, err.message));
      }
      throw err;
    }
    // The service's own count, not `ids.length`: a case already in the round,
    // or one since archived, is skipped. And the count is the point — added to
    // a long grouped list, a dozen new rows are not something anyone can spot.
    redirect(
      withToast(
        listHref,
        added === 0
          ? "Nothing added — those Test Cases are already in this run"
          : `Added ${added} Test Case${added === 1 ? "" : "s"}`,
      ),
    );
  }

  /* The panel's two actions. Page-level rather than bound per row: the panel
   * belongs to the selection, not to any one case, and the ids arrive in the
   * form it submits. */
  async function recordSelected(formData: FormData) {
    "use server";
    invalidateRouteCache();
    const session = await auth();
    await requireCapabilityOrNotFound(session!.user.id, projectId, "runs.manage");
    /* Which cases this touches. "Select all on this page" sends its ids;
     * "Select all N that match" sends a marker instead, and the set is read
     * from the same filters the list was drawn with — so what is touched is
     * what the reader was looking at, not a list assembled in a browser that
     * has only ever seen one page of it.
     *
     * Written out in both actions rather than shared through a helper in this
     * scope. A server action serialises everything it closes over and a
     * function is not serialisable: closing over one compiled cleanly, passed
     * every test, and then failed on every request to this page with
     * "Functions cannot be passed directly to Client Components". An imported
     * function and the strings beside it are all that may cross that line. */
    const ids =
      formData.get("scope") === "all"
        ? await listCaseIdsInRun(runId, {
            result: result as TestResult | undefined,
            search: caseSearch,
          })
        : formData.getAll("testCaseId").map(String).filter(Boolean);
    const testResult = formData.get("testResult") as TestResult;
    try {
      await setRunCaseResults(runId, ids, { testResult }, session!.user.id);
    } catch (err) {
      if (err instanceof TestRunValidationError) {
        redirect(withToast(listHref, err.message));
      }
      throw err;
    }
    redirect(
      withToast(
        listHref,
        `Recorded ${testResult.replace(/_/g, " ").toLowerCase()} for ${ids.length} case${ids.length === 1 ? "" : "s"}`,
      ),
    );
  }

  /* The same hand-off for everything ticked. Twenty cases failing in one
   * round is the normal shape of a bad round, and assigning them one at a
   * time is twenty trips through the same dialog. */
  async function assignSelected(formData: FormData) {
    "use server";
    invalidateRouteCache();
    const session = await auth();
    await requireCapabilityOrNotFound(session!.user.id, projectId, "runs.manage");
    /* Which cases this touches — see the note in `recordSelected`, which
     * this follows exactly, down to being written out rather than shared. */
    const ids =
      formData.get("scope") === "all"
        ? await listCaseIdsInRun(runId, {
            result: result as TestResult | undefined,
            search: caseSearch,
          })
        : formData.getAll("testCaseId").map(String).filter(Boolean);
    const assigneeId = String(formData.get("assigneeId") ?? "") || null;
    const { assigned, skipped } = await assignCases(ids, assigneeId, session!.user.id);
    /* Counts, not the name: who was chosen is on screen in the panel that
     * was just used, and naming them here would mean closing this action
     * over the whole member list to look it up. */
    const verb = assigneeId ? "Assigned" : "Unassigned";
    redirect(
      withToast(
        listHref,
        skipped > 0
          ? `${verb} ${assigned}; skipped ${skipped} that are no longer there`
          : `${verb} ${assigned} case${assigned === 1 ? "" : "s"}`,
      ),
    );
  }

  async function removeSelected(formData: FormData) {
    "use server";
    invalidateRouteCache();
    const session = await auth();
    await requireCapabilityOrNotFound(session!.user.id, projectId, "runs.manage");
    /* Which cases this touches. "Select all on this page" sends its ids;
     * "Select all N that match" sends a marker instead, and the set is read
     * from the same filters the list was drawn with — so what is touched is
     * what the reader was looking at, not a list assembled in a browser that
     * has only ever seen one page of it.
     *
     * Written out in both actions rather than shared through a helper in this
     * scope. A server action serialises everything it closes over and a
     * function is not serialisable: closing over one compiled cleanly, passed
     * every test, and then failed on every request to this page with
     * "Functions cannot be passed directly to Client Components". An imported
     * function and the strings beside it are all that may cross that line. */
    const ids =
      formData.get("scope") === "all"
        ? await listCaseIdsInRun(runId, {
            result: result as TestResult | undefined,
            search: caseSearch,
          })
        : formData.getAll("testCaseId").map(String).filter(Boolean);
    let removed = 0;
    let skipped = 0;
    try {
      ({ removed, skipped } = await removeCasesFromRun(runId, ids, session!.user.id));
    } catch (err) {
      if (err instanceof TestRunValidationError) {
        redirect(withToast(listHref, err.message));
      }
      throw err;
    }
    /* Says what happened, not what was asked for: a case that gained a result
     * between ticking it and pressing the button is skipped here, and a toast
     * reading "Removed 5" when 4 went would be the lie the counting exists to
     * avoid. */
    redirect(
      withToast(
        listHref,
        skipped > 0
          ? `Removed ${removed}; kept ${skipped} that already had a result`
          : `Removed ${removed} case${removed === 1 ? "" : "s"} from this run`,
      ),
    );
  }

  async function closeRun() {
    "use server";
    invalidateRouteCache();
    const session = await auth();
    await requireCapabilityOrNotFound(session!.user.id, projectId, "runs.manage");
    await setRunStatus(runId, "CLOSED", session!.user.id);
    redirect(basePath);
  }

  async function reopenRun() {
    "use server";
    invalidateRouteCache();
    const session = await auth();
    await requireCapabilityOrNotFound(session!.user.id, projectId, "runs.manage");
    await setRunStatus(runId, "OPEN", session!.user.id);
    redirect(basePath);
  }

  /** Bound per row: one action per case in the run. */
  function caseActions(testCaseId: string) {
    return {
      async record(formData: FormData) {
        "use server";
        invalidateRouteCache();
        const session = await auth();
        await requireCapabilityOrNotFound(session!.user.id, projectId, "runs.manage");
        let mirrorHeldBy: string | null = null;
        try {
          ({ mirrorHeldBy } = await setRunCaseResult(
            runId,
            testCaseId,
            /* The result only. The actual result has its own field and its
               own Save now, and this form no longer carries it — so sending
               anything for it here would send `null` and wipe what somebody
               had already written. Left out, the service keeps it. */
            { testResult: formData.get("testResult") as TestResult },
            session!.user.id,
          ));
        } catch (err) {
          if (err instanceof TestRunValidationError) {
            redirect(withToast(listHref, err.message));
          }
          throw err;
        }
        // Normally the result speaks for itself in the row that just changed.
        // It needs saying only when the Test Case elsewhere will not move,
        // which otherwise reads as a save that didn't take.
        redirect(
          mirrorHeldBy
            ? withToast(
                listHref,
                `Recorded in this run — the Test Case still shows ${mirrorHeldBy}, which is newer`,
              )
            : listHref,
        );
      },
      /* Handing the case over. An editor's action, not a DEV's: a DEV may
         say how far a repair has got, never who is on it. */
      async assign(formData: FormData) {
        "use server";
        invalidateRouteCache();
        const session = await auth();
        await requireCapabilityOrNotFound(session!.user.id, projectId, "runs.manage");
        const assigneeId = String(formData.get("assigneeId") ?? "") || null;
        try {
          await assignCase(testCaseId, assigneeId, session!.user.id);
        } catch (err) {
          if (err instanceof WorkValidationError) {
            redirect(withToast(listHref, err.message));
          }
          throw err;
        }
        redirect(withToast(listHref, assigneeId ? "Assigned" : "Unassigned"));
      },
      /* The words only. Recording the same answer again is a real event and
         still belongs to the Save beside the result; correcting a typo is
         not, and used to append one because the two shared a form. */
      async saveNote(formData: FormData) {
        "use server";
        invalidateRouteCache();
        const session = await auth();
        await requireCapabilityOrNotFound(session!.user.id, projectId, "runs.manage");
        try {
          await updateRunCaseNote(
            runId,
            testCaseId,
            (formData.get("notes") as string) || null,
            session!.user.id,
          );
        } catch (err) {
          if (err instanceof TestRunValidationError) {
            redirect(withToast(listHref, err.message));
          }
          throw err;
        }
        redirect(withToast(listHref, "Actual result saved"));
      },

      async remove(formData: FormData) {
        "use server";
        invalidateRouteCache();
        const session = await auth();
        await requireCapabilityOrNotFound(session!.user.id, projectId, "runs.manage");
        try {
          /* The button only sends this when the case has a result, and its
             confirmation says what goes with it. */
          await removeCaseFromRun(runId, testCaseId, session!.user.id, {
            discardResult: formData.get("discardResult") === "yes",
          });
        } catch (err) {
          if (err instanceof TestRunValidationError) {
            redirect(withToast(listHref, err.message));
          }
          throw err;
        }
        // Dropping the round's record of a case is not reversible by putting
        // it back — a re-added case starts with no result.
        redirect(withToast(listHref, "Test Case removed from this run"));
      },
    };
  }

  /** Bound per row: evidence (a screenshot, a log) attached to one round's
   *  result, not to the Test Case itself — the same Test Case run again next
   *  round gets its own, separate set. */
  function attachmentActions(runCaseId: string) {
    return {
      async upload(formData: FormData) {
        "use server";
        invalidateRouteCache();
        const session = await auth();
        await requireCapabilityOrNotFound(session!.user.id, projectId, "runs.manage");
        const file = formData.get("file");
        if (!(file instanceof File)) {
          redirect(errorHref(basePath, listQueryString, "Choose a file first", {}, "attachmentError"));
        }
        try {
          await saveRunCaseAttachment(runCaseId, file, session!.user.id);
        } catch (err) {
          if (err instanceof AttachmentValidationError || err instanceof TestRunValidationError) {
            redirect(errorHref(basePath, listQueryString, err.message, {}, "attachmentError"));
          }
          throw err;
        }
        redirect(withToast(listHref, "Attachment uploaded"));
      },
      remove(attachmentId: string) {
        return async function removeAttachment() {
          "use server";
          invalidateRouteCache();
          const session = await auth();
          await requireCapabilityOrNotFound(session!.user.id, projectId, "runs.manage");
          const attachment = await getRunCaseAttachmentWithProjectId(attachmentId);
          if (attachment && attachment.runCaseId === runCaseId) {
            try {
              await deleteAttachment(attachmentId);
            } catch (err) {
              if (err instanceof TestRunValidationError) {
                redirect(errorHref(basePath, listQueryString, err.message, {}, "attachmentError"));
              }
              throw err;
            }
          }
          redirect(withToast(listHref, "Attachment deleted"));
        };
      },
    };
  }

  return (
    <main className={pageClass}>
      {/* Wraps the header as well as the list: the Select button belongs with
          the round's other page-level actions, and it reads the same state the
          panel does. */}
      <RunCaseSelection
        cases={cases.map((row) => ({ testCaseId: row.testCase.id, ran: Boolean(row.ranAt) }))}
        totalMatching={casePage.total}
        setResultAction={recordSelected}
        assignAction={assignSelected}
        assigneeOptions={assigneeOptions}
        removeAction={removeSelected}
      >
      <Breadcrumb
        segments={testRunBreadcrumb({ id: projectId, name: nameOr(project, projectId) }, run)}
      />
      <PageHeader
        title={run.name}
        subtitle={
          <span className="flex flex-wrap items-center gap-2">
            <Badge tone={isOpen ? "blue" : "gray"}>{isOpen ? "Open" : "Closed"}</Badge>
            {isTestRunOverdue(run) && <Badge tone="red">Overdue</Badge>}
            {/* Which phase this round belongs to — the list says it too. */}
            {run.phase && (
              <Badge tone="gray" variant="outline">
                {run.phase}
              </Badge>
            )}
            {/* The plan this round answers to, where it has one. A plan reads
                what this round recorded; the link says so in both directions,
                and the round stays usable on its own. */}
            {run.testPlan && (
              <Link
                href={`/projects/${projectId}/plans/${run.testPlan.id}`}
                className="hover:underline"
              >
                <Badge tone="indigo">{run.testPlan.name}</Badge>
              </Link>
            )}
            <span>
              {ran} of {casePage.totalInRun} run
            </span>
            {(run.startsOn || run.endsOn) && (
              <span className="text-muted">
                {run.startsOn ? formatDate(run.startsOn) : "—"} →{" "}
                {run.endsOn ? formatDate(run.endsOn) : "—"}
              </span>
            )}
            {/* What this round reaches across. It is a fact about the whole
                round, but the list below it is paginated and grouped, so it
                could previously only be worked out by scrolling to the end
                and remembering. Naming the Modules matters more than counting
                them — "3 Modules" still leaves you to go and find which. */}
            {/* How the round is going, not just how far along. "30 of 59 run"
                can describe a round that is nearly done and nearly all red.
                Each count links to the filter for exactly those rows, which is
                the question anyone reading the number asks next. Whole-round
                figures, never the filtered view. */}
            {resultTotals.map((entry) => (
              <a
                key={entry.result}
                href={`${basePath}?result=${entry.result}`}
                className="rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
              >
                <Badge tone={testResultTone(entry.result)}>
                  {entry.result.replace(/_/g, " ")} {entry.count}
                </Badge>
              </a>
            ))}
            {scope.modules.length > 0 &&
              (() => {
                const reach =
                  (scope.modules.length === 1
                    ? scope.modules[0].name
                    : `${scope.modules.length} Modules: ${scope.modules
                        .map((m) => m.name)
                        .join(", ")}`) +
                  ` · ${scope.requirementCount} Requirement${
                    scope.requirementCount === 1 ? "" : "s"
                  }`;
                return (
                  /* Capped and cut, with the whole thing on hover. A round
                     drawing on six Modules names all six here, which is a
                     sentence long enough to wrap the badge row above it onto
                     a second line — and the names are what somebody wanted,
                     so shortening it to "6 Modules" would answer a different
                     question. */
                  <span className="max-w-xs truncate text-muted" title={reach}>
                    {reach}
                  </span>
                );
              })()}
          </span>
        }
        actions={
          <>
            {/* Three actions that all looked the same, now weighted by what
                they do. Quietest first: taking a copy away changes nothing
                here, so it wears no border at all. A plain <a> rather than
                LinkButton because this is a file download from an API route,
                not a navigation for the router to intercept. */}
            <a
              href={`/api/projects/${projectId}/runs/${runId}/export`}
              className="inline-flex h-9 items-center gap-1.5 rounded-md px-3.5 text-sm font-medium text-muted transition-colors hover:bg-black/[.05] hover:text-foreground dark:hover:bg-white/[.08]"
            >
              Export results
            </a>
            {isOpen && (
              // The one action that builds the round up - solid, the way
              // "+ New Run" is on the list this page came from.
              <Modal
                triggerLabel="+ Add test cases"
                triggerVariant="primary"
                title="Add test cases to this run"
                width="lg"
                openOnMount={isPicking}
              >
                {/* A fixed grid rather than flex-wrap: the fields have
                    different natural widths, so wrapping left one stranded on
                    a row of its own. The trailing auto column is for the clear
                    button, which would otherwise be that stranded field. */}
                <FilterForm
                  showClear={hasFilters}
                  action={basePath}
                  ownLayout
                  className="grid grid-cols-2 gap-3 sm:grid-cols-[repeat(4,minmax(0,1fr))_auto]"
                >
                  <input type="hidden" name="picking" value="1" />
                  <label className={`${labelClass} col-span-2 sm:col-span-5`}>
                    Search
                    <input
                      type="text"
                      name="search"
                      placeholder="Search case name"
                      defaultValue={search}
                      className={inputClass}
                    />
                  </label>
                  <label className={labelClass}>
                    Module
                    <Select
                      name="moduleId"
                      defaultValue={moduleId ?? ""}
                      options={[
                        { value: "", label: "All" },
                        ...modules.map((row) => ({ value: row.id, label: row.name })),
                      ]}
                      ariaLabel="Module"
                    />
                  </label>
                  <label className={labelClass}>
                    Requirement
                    <Select
                      name="requirementId"
                      defaultValue={requirementId ?? ""}
                      options={[
                        { value: "", label: "All" },
                        ...requirements
                          .filter((row) => !moduleId || row.moduleId === moduleId)
                          .map((row) => ({
                            value: row.id,
                            label: row.code ? `${row.code} — ${row.name}` : row.name,
                          })),
                      ]}
                      ariaLabel="Requirement"
                    />
                  </label>
                  <label className={labelClass}>
                    Priority
                    <Select
                      name="priority"
                      defaultValue={priority ?? ""}
                      options={[{ value: "", label: "All" }, ...PRIORITY_OPTIONS]}
                      ariaLabel="Priority"
                    />
                  </label>
                  <label className={labelClass}>
                    Last result
                    <Select
                      name="lastResult"
                      defaultValue={lastResult ?? ""}
                      options={[{ value: "", label: "All" }, ...TEST_RESULT_OPTIONS]}
                      ariaLabel="Last result"
                    />
                  </label>
                </FilterForm>

                {candidates.length === 0 ? (
                  <p className={`${mutedTextClass} mt-5 border-t border-border pt-5`}>
                    {hasFilters
                      ? "No case matches those filters, or every one that does is already in this run."
                      : "Every test case in this project is already in this run."}
                  </p>
                ) : (
                  <CasePicker
                    candidates={candidates}
                    action={addCases}
                    hasFilters={hasFilters}
                  />
                )}
              </Modal>
            )}
            {isOpen ? (
              <ConfirmForm
                action={closeRun}
                confirmMessage="Close this run? Its results can't be changed until it is reopened."
              >
                {/* Bordered, between the other two: it stops everyone
                    recording results, which is worth a pause — but Reopen is
                    right there, so it is not the red that means "gone". */}
                <SubmitButton variant="secondary" pendingLabel="Closing…">
                  Close run
                </SubmitButton>
              </ConfirmForm>
            ) : (
              <ConfirmForm action={reopenRun} confirmMessage="Reopen this run?">
                <SubmitButton variant="secondary" pendingLabel="Reopening…">
                  Reopen run
                </SubmitButton>
              </ConfirmForm>
            )}
          </>
        }
      />

      {error && (
        <p
          role="alert"
          className="rounded-md bg-red-100 px-3 py-2 text-sm text-red-700 dark:bg-red-900/40 dark:text-red-300"
        >
          {error}
        </p>
      )}

      {attachmentError && (
        <DismissibleAlert clearParams={["attachmentError"]}>{attachmentError}</DismissibleAlert>
      )}

      {!isOpen && (
        <p className={mutedTextClass}>
          This run is closed, so its results are read-only. Reopen it to make changes.
        </p>
      )}

      {/* The round's own filters, separate from the ones inside "Add test
          cases" — those pick from what is not in the round yet, these narrow
          what is. Only shown once there is a round to narrow. */}
      {casePage.totalInRun > 0 && (
        /* Select sits with the filters rather than up in the page header:
           narrowing the list and then acting on what is left is one move, and
           the header's other buttons are about the round as a whole. Open
           rounds only — a closed one is read-only, and offering the mode then
           refusing every action in it is worse than not offering it. */
        <div className="flex flex-wrap items-end justify-between gap-3">
        {/* `formRowClass`, not a grid: two fields don't need columns, and a
            grid track told the search box to fill whatever was left — most of
            the row, on a wide monitor. `flex-1` matters as much: `inputClass`
            is `w-full`, so without a definite width to be full of, the field
            claimed the whole line and pushed Result onto the next one. */}
        <FilterForm
          action={basePath}
          showClear={Boolean(result || caseSearch)}
          className={`${formRowClass} flex-1`}
          ownLayout
        >
          {/* No visible label: the placeholder already says what it searches,
              the way the run list's own search box does, and a label above a
              single wide field only costs a row. `aria-label` keeps the name
              for anyone not reading the placeholder. */}
          <input
            type="text"
            name="caseSearch"
            defaultValue={caseSearch ?? ""}
            placeholder="Search name or code, e.g. TC-PM-044"
            aria-label="Search cases in this run"
            /* `max-w-xs`, the width every other search box on the site takes. */
            className={`${inputClass} max-w-xs self-end`}
          />
          <label className={labelClass}>
            Result
            <Select
              name="result"
              defaultValue={result ?? ""}
              options={[{ value: "", label: "Any result" }, ...TEST_RESULT_OPTIONS]}
              ariaLabel="Result"
              className="max-w-40"
            />
          </label>
        </FilterForm>
        {isOpen && <RunCaseSelectToggle />}
        </div>
      )}

      {casePage.totalInRun === 0 ? (
        <EmptyState>
          No cases in this run yet. Use “Add test cases” to pick the ones to re-test.
        </EmptyState>
      ) : casePage.total === 0 ? (
        <EmptyState filtered>
          No case in this run matches those filters.
        </EmptyState>
      ) : (
        <div className="flex flex-col gap-6">
          {Array.from(groups.entries()).map(([groupId, group], index, all) => {
            const previous = index > 0 ? all[index - 1][1] : undefined;
            /* Two boundaries, drawn with different weight because they carry
               different amounts of news. Crossing into another Module is the
               coarse one and happens two or three times in a round; changing
               Requirement happens constantly. Ruling every Requirement would
               put a line between nearly every table and stop reading as
               structure at all. */
            const newModule = previous?.module !== group.module;
            const newRequirement = newModule || previous?.requirement !== group.requirement;
            return (
            <section key={groupId} className={`flex flex-col gap-2 ${newModule && index > 0 ? "mt-4" : ""}`}>
              {newModule && (
                <div className="flex flex-wrap items-center gap-3">
                  <h2 className="text-sm font-semibold tracking-wide text-foreground uppercase">
                    {group.module}
                  </h2>
                  {/* Takes the rest of the row, so the band reads as a divider
                      across the page rather than a label sitting on its own. */}
                  <span aria-hidden className="h-px min-w-8 flex-1 bg-border" />
                  {/* How this Module is going. The round's own total is in the
                      header, but "40% done" says nothing about which Module is
                      the part that is failing — and these bands are where
                      someone scanning the page already is. Counted over the
                      whole round, so a filtered view does not quietly restate
                      them as something smaller. */}
                  {scope.modules
                    .find((mod) => mod.id === group.moduleId)
                    ?.results.map((entry) => (
                      <Badge key={entry.result} tone={testResultTone(entry.result)}>
                        {entry.result.replace(/_/g, " ")} {entry.count}
                      </Badge>
                    ))}
                </div>
              )}
              {newRequirement && (
                <p className="flex flex-wrap items-center gap-2 text-xs text-muted">
                  {/* No Module here: the band above already said it, and
                      repeating it pushed the Requirement — the part that
                      actually changed — off to the right. */}
                  <span>{group.requirement}</span>
                  {group.feature && (
                    <Badge tone="gray" variant="outline">
                      {group.feature}
                    </Badge>
                  )}
                </p>
              )}
              <h2 className="text-sm font-semibold text-foreground">
                {group.scenario}
                <span className="text-muted"> › {group.testGroup}</span>
              </h2>
              <div className={tableWrapClass}>
                <table className={tableClass}>
                  <colgroup>
                    {/* The checkbox column is always in the grid, empty while
                        select mode is off, so turning it on doesn't reflow
                        every other column. */}
                    <col className="w-[3%]" />
                    {/* The case name gives up what the note needs: a column
                        that was only ever showing "—" can hold a sentence
                        now, and a name that wraps costs less than a note
                        nobody can finish typing. */}
                    <col className="w-[22%]" />
                    <col className="w-[8%]" />
                    <col className="w-[15%]" />
                    <col className="w-[18%]" />
                    <col className="w-[6%]" />
                    {/* Wide enough for a name rather than a truncation: the
                        whole point of the column is which person it is. */}
                    <col className="w-[12%]" />
                    <col className="w-[8%]" />
                    <col className="w-[8%]" />
                  </colgroup>
                  <thead>
                    <tr>
                      <RunCaseSelectHeader
                        className={thCenterClass}
                        testCaseIds={group.rows.map((row) => row.testCase.id)}
                      />
                      <th className={thClass}>Test Case</th>
                      <th className={thCenterClass}>Priority</th>
                      <th className={thCenterClass}>Result in this run</th>
                      <th className={thClass}>Actual Result</th>
                      <th className={thCenterClass}>Attachments</th>
                      {/* Beside the round that found the failure, because
                          this is where somebody decides who looks at it. */}
                      <th className={thClass}>Assigned to</th>
                      {/* Last of the data columns because it doubles as the
                          row's action: a case that has not run yet shows
                          Remove here instead of a date, and an action belongs
                          at the end of the row, not in the middle of it. */}
                      <th className={thCenterClass}>Ran</th>
                      <th className={thCenterClass} />
                    </tr>
                  </thead>
                  <tbody>
                    {group.rows.map((row) => {
                      const actions = caseActions(row.testCase.id);
                      const attachmentActionsForRow = attachmentActions(row.id);
                      return (
                        <ExpandableRow
                          key={row.id}
                          colSpan={9}
                          detailLabel={row.testCase.name}
                          cells={
                            <>
                              <RunCaseSelectCell
                                className={tdCenterClass}
                                testCaseId={row.testCase.id}
                                name={row.testCase.name}
                              />
                              <td className={tdClass}>
                                <span className="text-foreground">{row.testCase.name}</span>
                                {row.testCase.deletedAt && (
                                  <span className="ml-2 text-xs text-muted">(case archived)</span>
                                )}
                              </td>
                              <td className={tdCenterClass}>
                                <Badge tone={priorityTone(row.testCase.priority)}>
                                  {row.testCase.priority}
                                </Badge>
                              </td>
                              <td className={tdCenterClass}>
                                {isOpen ? (
                                  <form
                                    /* Keyed on what the server last said, so
                                       the control is built again whenever it
                                       changes. React resets a form once its
                                       action resolves, handing every
                                       uncontrolled field in it back the value
                                       it was built with — which is the old
                                       answer, over a row that has already
                                       been changed. */
                                    key={`record-${row.id}-${row.testResult}`}
                                    id={`record-${row.id}`}
                                    action={actions.record}
                                    /* Centred under its own heading: the cell
                                       centres its text, but this form is a
                                       flex box filling the cell, so the
                                       control sat against the left edge while
                                       the heading above it sat in the
                                       middle. */
                                    className="flex items-center justify-center gap-2"
                                  >
                                    <Select
                                      name="testResult"
                                      defaultValue={row.testResult}
                                      options={TEST_RESULT_OPTIONS}
                                      ariaLabel={`Result for ${row.testCase.name}`}
                                      className={`max-w-36 ${testResultFieldClass(row.testResult)}`}
                                    />
                                    {/* Back beside the result it records. It
                                        sat in the Notes cell while the two
                                        shared a form; they no longer do. */}
                                    <SubmitButton variant="secondary">Save</SubmitButton>
                                  </form>
                                ) : (
                                  <Badge tone={testResultTone(row.testResult)}>
                                    {row.testResult.replace(/_/g, " ")}
                                  </Badge>
                                )}
                              </td>
                              <td className={tdClass}>
                                {isOpen ? (
                                  /* Its own form and its own Save. The two
                                     used to share one, so correcting a typo
                                     resubmitted the result and appended an
                                     answer identical to the last — which the
                                     report that sorts by how often a case has
                                     failed then counted as another failure.
                                     Recording the same answer again is a real
                                     event and still belongs to the Save
                                     beside the result; this is for the
                                     words. */
                                  <form
                                    /* Same reason as the result beside it.
                                       Without this the field emptied itself
                                       on every save after the first: it had
                                       been built when the round had no actual
                                       result, and the reset kept handing that
                                       back. */
                                    key={`note-${row.id}-${row.notes ?? ""}`}
                                    action={actions.saveNote}
                                    className="flex items-center gap-2"
                                  >
                                    <input
                                      type="text"
                                      name="notes"
                                      defaultValue={row.notes ?? ""}
                                      placeholder="What happened instead?"
                                      aria-label={`Actual result for ${row.testCase.name}`}
                                      className={inputClass}
                                    />
                                    {/* "Save", like the one beside the result.
                                        Each sits under its own heading, which
                                        is what says which is which — and a
                                        label long enough to tell them apart
                                        on its own wrapped onto two lines in a
                                        column this narrow. The toast names
                                        what was saved. */}
                                    <SubmitButton variant="secondary" pendingLabel="Saving…">
                                      Save
                                    </SubmitButton>
                                  </form>
                                ) : (
                                  <span className="text-muted">{row.notes || "—"}</span>
                                )}
                              </td>
                              <td className={`${tdCenterClass} text-xs text-muted`}>
                                {row.attachments.length > 0 ? row.attachments.length : "—"}
                              </td>
                              <td className={tdClass}>
                                {isOpen ? (
                                  <>
                                    {/* Saves on the change, like the status
                                        control on the Test Cases list: a Save
                                        button down a column of twenty rows
                                        goes unpressed, and a row that looks
                                        assigned but is not is worse than
                                        either state. */}
                                    <InlineSelect
                                      action={actions.assign}
                                      name="assigneeId"
                                      defaultValue={row.testCase.assignee?.id ?? ""}
                                      options={assigneeOptions}
                                      ariaLabel={`Assign ${row.testCase.name}`}
                                      className="text-xs"
                                    />
                                    {/* How far the repair has got, under the
                                        name — read-only here. Setting it is
                                        the one thing My Work does, and the
                                        person who sets it is not the person
                                        reading this page. */}
                                    {row.testCase.workState && (
                                      <span className="mt-1 block text-xs text-muted">
                                        {WORK_STATE_LABELS[row.testCase.workState]}
                                        {/* The promise that was made when it
                                            changed hands, so the person
                                            chasing it does not have to open
                                            another page to find out whether
                                            it is late. */}
                                        {row.testCase.dueAt && (
                                          <span
                                            className={
                                              isWorkOverdue(row.testCase)
                                                ? " font-semibold text-red-600 dark:text-red-400"
                                                : ""
                                            }
                                          >
                                            {" · "}
                                            {isWorkOverdue(row.testCase)
                                              ? "overdue"
                                              : `due ${formatDate(row.testCase.dueAt)}`}
                                          </span>
                                        )}
                                      </span>
                                    )}
                                  </>
                                ) : (
                                  <span className="text-xs text-muted">
                                    {row.testCase.assignee?.name ?? "—"}
                                  </span>
                                )}
                              </td>
                              <td className={`${tdCenterClass} text-xs text-muted`}>
                                {row.ranAt ? (
                                  <>
                                    {formatDate(row.ranAt)}
                                    {row.ranBy && <div>{row.ranBy.name}</div>}
                                    {/* Removable even now. Without this the
                                        cell showed a date and nothing else,
                                        so the only way to take a case out of
                                        a round it did not belong in was to
                                        set its result to Not Run — which
                                        cleared `ranAt`, freed the button, and
                                        wrote an answer nobody meant to give
                                        into the case's history on the way
                                        past. The confirmation says what goes
                                        with it instead. */}
                                    {isOpen && (
                                      <ConfirmForm
                                        action={actions.remove}
                                        confirmMessage={
                                          `Remove ${row.testCase.name} from this run? Its result` +
                                          (row.attachments.length > 0
                                            ? ` and ${row.attachments.length} attachment${
                                                row.attachments.length === 1 ? "" : "s"
                                              }`
                                            : "") +
                                          " will be discarded, and putting the case back will not bring them back."
                                        }
                                        variant="danger"
                                      >
                                        <input type="hidden" name="discardResult" value="yes" />
                                        <SubmitButton
                                          variant="ghost"
                                          pendingLabel="Removing…"
                                          className="mt-1 text-xs"
                                        >
                                          Remove
                                        </SubmitButton>
                                      </ConfirmForm>
                                    )}
                                  </>
                                ) : isOpen ? (
                                  <ConfirmForm
                                    action={actions.remove}
                                    confirmMessage="Take this case out of the run?"
                                  >
                                    <SubmitButton variant="secondary" pendingLabel="Removing…">
                                      Remove
                                    </SubmitButton>
                                  </ConfirmForm>
                                ) : (
                                  "—"
                                )}
                              </td>
                            </>
                          }
                          detail={
                            <div className="grid gap-6 px-1 lg:grid-cols-2 lg:gap-8">
                              <section className="flex flex-col gap-3">
                                <h3 className="text-sm font-semibold tracking-wide text-foreground uppercase">
                                  Test Case Details
                                </h3>
                                <DetailFields columns={1}>
                                  <DetailField label="Expected Result">
                                    {row.testCase.expectedResult}
                                  </DetailField>
                                  {row.testCase.condition && (
                                    <DetailField label="Condition">
                                      {row.testCase.condition}
                                    </DetailField>
                                  )}
                                  <DetailField label="Preconditions">
                                    {row.testCase.preconditions}
                                  </DetailField>
                                  {row.testCase.testData && (
                                    <DetailField label="Test Data">
                                      {row.testCase.testData}
                                    </DetailField>
                                  )}
                                  <DetailField label="Test Steps">
                                    {row.testCase.steps.length === 0 ? null : (
                                      <ol className="flex flex-col gap-1">
                                        {row.testCase.steps.map((step, index) => (
                                          <li key={step.id} className="flex gap-2">
                                            <span className="w-5 shrink-0 text-muted">
                                              {index + 1}.
                                            </span>
                                            <span>
                                              <span className="whitespace-pre-wrap">
                                                {step.step}
                                              </span>
                                              {step.expectedResult && (
                                                <>
                                                  {" "}
                                                  <span className="text-muted">→</span>{" "}
                                                  <span className="whitespace-pre-wrap italic">
                                                    {step.expectedResult}
                                                  </span>
                                                </>
                                              )}
                                            </span>
                                          </li>
                                        ))}
                                      </ol>
                                    )}
                                  </DetailField>
                                </DetailFields>
                              </section>

                              <section className="flex flex-col gap-5 border-t border-border pt-4 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-8">
                                {/* Above the attachments, because this is the
                                    thing someone wants a second before they
                                    type a note: has this failed before, and
                                    what did we say last time. */}
                                <div className="flex flex-col gap-2">
                                  <h3 className="text-sm font-semibold tracking-wide text-foreground uppercase">
                                    Run history
                                  </h3>
                                  <RunHistoryList
                                    entries={runHistory.get(row.testCase.id) ?? []}
                                    projectId={projectId}
                                    currentRunId={runId}
                                    emptyMessage="First round to include this case."
                                  />
                                </div>

                                <h3 className="text-sm font-semibold tracking-wide text-foreground uppercase">
                                  Attachments
                                </h3>
                                {row.attachments.length > 0 && (
                                <ul className="grid gap-4 sm:grid-cols-2">
                                  {row.attachments.map((attachment) => (
                                    <li key={attachment.id} className="min-w-0">
                                      <FilePreview
                                        file={{
                                          id: attachment.id,
                                          fileName: attachment.fileName,
                                          uploadedAt: attachment.uploadedAt
                                            .toISOString()
                                            .slice(0, 10),
                                          size: attachment.size,
                                          href: `/api/run-cases/${row.id}/attachments/${attachment.id}`,
                                          mode: previewMode(attachment.contentType, attachment.fileName),
                                          kind: getFileKind(
                                            attachment.contentType,
                                            attachment.fileName,
                                          ),
                                        }}
                                        deleteSlot={
                                          isOpen ? (
                                            <ConfirmForm
                                              action={attachmentActionsForRow.remove(
                                                attachment.id,
                                              )}
                                              confirmMessage={`Remove ${attachment.fileName} from this result?`}
                                              variant="danger"
                                            >
                                              <IconButton
                                                type="submit"
                                                variant="ghost"
                                                aria-label={`Remove ${attachment.fileName}`}
                                                title="Remove"
                                                className="text-muted hover:bg-red-500/10 hover:text-red-600 dark:hover:text-red-400"
                                              >
                                                <TrashIcon />
                                              </IconButton>
                                            </ConfirmForm>
                                          ) : undefined
                                        }
                                      />
                                    </li>
                                  ))}
                                </ul>
                              )}
                              {isOpen && (
                                /* No `encType`: React sets it itself for a
                                   server action and warns on every render
                                   that anything given here is overridden —
                                   the Files page learned this one first. */
                                <form
                                  action={attachmentActionsForRow.upload}
                                  className="flex items-center gap-3"
                                >
                                  <input
                                    type="file"
                                    name="file"
                                    required
                                    className="text-sm text-muted file:mr-3 file:rounded-md file:border-0 file:bg-brand file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-white hover:file:bg-brand-hover"
                                  />
                                  <SubmitButton variant="secondary" pendingLabel="Uploading…">
                                    Upload Attachment
                                  </SubmitButton>
                                </form>
                              )}
                              </section>
                            </div>
                          }
                        />
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
            );
          })}
        </div>
      )}

      </RunCaseSelection>

      <Pagination
        page={casePage.page}
        totalPages={casePage.totalPages}
        total={casePage.total}
        pageSize={casePage.pageSize}
      />
    </main>
  );
}
