import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { requireCapabilityOrNotFound } from "@/lib/permissions";
import { getProjectById } from "@/lib/projects";
import {
  TestRunValidationError,
  addCasesToRun,
  createRun,
  listPhasesForProject,
  listRunsForProjectPage,
  setRunDeletedAt,
  setRunStatus,
  updateRun,
} from "@/lib/test-runs";
import { Breadcrumb } from "@/components/Breadcrumb";
import { formatDate, toDateInputValue } from "@/lib/dates";
import { ConfirmForm } from "@/components/ConfirmForm";
import { FilterForm } from "@/components/FilterForm";
import { nameOr, testRunsBreadcrumb } from "@/lib/breadcrumb";
import { PageHeader } from "@/components/ui/PageHeader";
import { ResultCount } from "@/components/ui/ResultCount";
import { Modal } from "@/components/ui/Modal";
import { Pagination } from "@/components/ui/Pagination";
import { RequiredMark } from "@/components/forms/RequiredMark";
import { RowActions } from "@/components/ui/RowActions";
import { Badge, testResultTone } from "@/components/ui/Badge";
import { isTestRunOverdue } from "@/lib/deadlines";

import { SubmitButton } from "@/components/SubmitButton";
import { Select } from "@/components/ui/Select";
import { DialogCloseButton } from "@/components/ui/DialogCloseButton";
import { FormSubmitButton } from "@/components/FormSubmitButton";
import {
  linkRunToPlan,
  listTestPlansForProjectPage,
  planCaseIdsForNewRun,
} from "@/lib/test-plans";
import { invalidateRouteCache } from "@/lib/revalidate";
import { listHrefWithFilters } from "@/lib/hrefs";
import {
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
  trHoverClass,
} from "@/lib/ui";

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const project = await getProjectById(id);
  return { title: project ? `Test Runs · ${project.name}` : "Test Runs" };
}

/** A date input hands back "YYYY-MM-DD"; read it as a UTC day so the value
 *  doesn't shift a day either way depending on where the server sits. */
function parseDay(value: FormDataEntryValue | null) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) {
    return null;
  }
  const date = new Date(`${text}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

export default async function TestRunsPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{
    search?: string;
    status?: string;
    archived?: string;
    overdue?: string;
    page?: string;
    pageSize?: string;
    error?: string;
    editId?: string;
  }>;
}) {
  const { id: projectId } = await params;
  const { search, status, archived, overdue, page, pageSize, error, editId } = await searchParams;
  const session = await auth();

  await requireCapabilityOrNotFound(session!.user.id, projectId, "runs.view");

  const showArchived = archived === "1";
  const showOverdue = overdue === "1";
  const hasFilters = Boolean(search || status || showArchived || showOverdue);

  const [project, result, phases] = await Promise.all([
    getProjectById(projectId),
    listRunsForProjectPage(projectId, {
      search,
      status: status === "OPEN" || status === "CLOSED" ? status : undefined,
      archived: showArchived,
      overdue: showOverdue,
      page: page ? Number(page) : undefined,
      pageSize: pageSize ? Number(pageSize) : undefined,
    }),
    listPhasesForProject(projectId),
  ]);
  const runs = result.items;

  /* Plain strings only: a server action may close over serialisable values,
   * and capturing a helper function stops React encoding the action at all. */
  const listPath = `/projects/${projectId}/runs`;
  const { query: listQueryString, href: listHref } = listHrefWithFilters(listPath, {
    search,
    status,
    archived,
    overdue,
    page,
    pageSize,
  });

  /* Every live plan in the project, for the field below. A round belongs to
     at most one, and to none at all is the normal case — rounds existed
     before plans did. */
  const planOptions = (
    await listTestPlansForProjectPage(projectId, { pageSize: 100 })
  ).plans.map((plan) => ({ value: plan.id, label: `${plan.name} · ${plan.phase}` }));

  async function create(formData: FormData) {
    "use server";
    invalidateRouteCache();
    const session = await auth();
    await requireCapabilityOrNotFound(session!.user.id, projectId, "runs.manage");
    const testPlanId = (formData.get("testPlanId") as string) || null;
    try {
      const run = await createRun(
        projectId,
        {
          name: formData.get("name") as string,
          phase: formData.get("phase") as string,
          startsOn: parseDay(formData.get("startsOn")),
          endsOn: parseDay(formData.get("endsOn")),
        },
        session!.user.id,
      );
      /* After the round exists, because the link is on the round. The plan's
         phase is copied onto it here, which is what stops a round sitting
         under a Sprint 12 plan while its own label says Sprint 11. */
      if (testPlanId) {
        await linkRunToPlan(run.id, testPlanId, session!.user.id);

        /* The plan's cases, if the form asked for them. Only on a round being
           created: a round joining a plan later already has results, and
           pouring the scope into it would move the denominator those results
           are read against. `addCasesToRun` drops anything already in the
           round and anything outside the project, so this cannot smuggle a
           case in by way of a plan. */
        const planCases = formData.get("planCases");
        if (planCases === "all" || planCases === "outstanding") {
          const ids = await planCaseIdsForNewRun(testPlanId, planCases);
          await addCasesToRun(run.id, ids, session!.user.id);
        }
      }
    } catch (err) {
      if (err instanceof TestRunValidationError) {
        const query = new URLSearchParams(listQueryString);
        query.set("error", err.message);
        redirect(`${listPath}?${query}`);
      }
      throw err;
    }
    redirect(listHref);
  }

  /** Bound per row: an inline dialog needs one action per run. */
  function rowActions(runId: string) {
    return {
      async update(formData: FormData) {
        "use server";
        invalidateRouteCache();
        const session = await auth();
        await requireCapabilityOrNotFound(session!.user.id, projectId, "runs.manage");
        try {
          await updateRun(
            runId,
            {
              name: formData.get("name") as string,
              phase: formData.get("phase") as string,
              startsOn: parseDay(formData.get("startsOn")),
              endsOn: parseDay(formData.get("endsOn")),
            },
            session!.user.id,
          );
          /* Joining or leaving a plan writes the link and the phase, and
             nothing else: every result this round recorded stays as it is. */
          await linkRunToPlan(
            runId,
            ((formData.get("testPlanId") as string) || null),
            session!.user.id,
          );
        } catch (err) {
          if (err instanceof TestRunValidationError) {
            const query = new URLSearchParams(listQueryString);
            query.set("error", err.message);
            query.set("editId", runId);
            redirect(`${listPath}?${query}`);
          }
          throw err;
        }
        redirect(listHref);
      },
      async close() {
        "use server";
        invalidateRouteCache();
        const session = await auth();
        await requireCapabilityOrNotFound(session!.user.id, projectId, "runs.manage");
        await setRunStatus(runId, "CLOSED", session!.user.id);
        redirect(listHref);
      },
      async reopen() {
        "use server";
        invalidateRouteCache();
        const session = await auth();
        await requireCapabilityOrNotFound(session!.user.id, projectId, "runs.manage");
        await setRunStatus(runId, "OPEN", session!.user.id);
        redirect(listHref);
      },
      async archive() {
        "use server";
        invalidateRouteCache();
        const session = await auth();
        await requireCapabilityOrNotFound(session!.user.id, projectId, "runs.manage");
        await setRunDeletedAt(runId, new Date(), session!.user.id);
        redirect(listHref);
      },
      async restore() {
        "use server";
        invalidateRouteCache();
        const session = await auth();
        await requireCapabilityOrNotFound(session!.user.id, projectId, "runs.manage");
        await setRunDeletedAt(runId, null, session!.user.id);
        redirect(listHref);
      },
    };
  }

  return (
    <main className={pageClass}>
      <Breadcrumb
        segments={testRunsBreadcrumb({ id: projectId, name: nameOr(project, projectId) })}
      />
      <PageHeader
        title="Test Runs"
        subtitle="A round of testing — a Sprint's pass, a release check. Results belong to the round they were recorded in."
        actions={
          <Modal triggerLabel="+ New Run" title="New Test Run" openOnMount={!!error && !editId}>
            {error && !editId && (
              <p
                role="alert"
                className="mb-4 rounded-md bg-red-100 px-3 py-2 text-sm text-red-700 dark:bg-red-900/40 dark:text-red-300"
              >
                {error}
              </p>
            )}
            <form action={create} className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <label className={`${labelClass} sm:col-span-2`}>
                <span>
                  Run name
                  <RequiredMark />
                </span>
                <input name="name" required placeholder="e.g. Sprint 14" className={inputClass} />
              </label>
              <label className={`${labelClass} sm:col-span-2`}>
                Phase
                {/* A suggestion list, not a closed set — the same shape as a
                    Requirement's Feature. A phase is only a name here: the
                    dates and the status belong to the sprints inside it. A
                    spelling that matches one already in use is re-spelled to
                    it server-side, so case can't split a phase in two. */}
                <input
                  name="phase"
                  list="run-phases"
                  placeholder="Six sprints to a phase, e.g. Phase 2"
                  className={inputClass}
                />
                <datalist id="run-phases">
                  {phases.map((value) => (
                    <option key={value} value={value} />
                  ))}
                </datalist>
              </label>
              {planOptions.length > 0 && (
                <label className={`${labelClass} sm:col-span-2`}>
                  Test Plan
                  <Select
                    name="testPlanId"
                    defaultValue=""
                    options={[{ value: "", label: "No plan" }, ...planOptions]}
                    ariaLabel="Test Plan"
                  />
                  <span className={mutedTextClass}>
                    Optional. A plan reads this round&apos;s results; choosing one also takes the
                    plan&apos;s phase, so the two cannot name different ones.
                  </span>
                </label>
              )}
              {planOptions.length > 0 && (
                <label className={`${labelClass} sm:col-span-2`}>
                  Cases from this plan
                  <Select
                    name="planCases"
                    defaultValue="all"
                    options={[
                      { value: "all", label: "All cases in the plan" },
                      { value: "outstanding", label: "Only cases not yet passed" },
                      { value: "none", label: "None — I'll choose them" },
                    ]}
                    ariaLabel="Cases from this plan"
                  />
                  <span className={mutedTextClass}>
                    Ignored when no plan is chosen. The round keeps whatever it starts with — cases
                    added to the plan afterwards do not appear here on their own.
                  </span>
                </label>
              )}
              <label className={labelClass}>
                Starts on
                <input type="date" name="startsOn" className={inputClass} />
              </label>
              <label className={labelClass}>
                Ends on
                <input type="date" name="endsOn" className={inputClass} />
              </label>
              <div className="mt-2 flex flex-wrap justify-end gap-2 sm:col-span-2">
                <DialogCloseButton />
                <SubmitButton pendingLabel="Creating…">Create Run</SubmitButton>
              </div>
            </form>
          </Modal>
        }
      />

      {error && !editId && (
        <p
          role="alert"
          className="rounded-md bg-red-100 px-3 py-2 text-sm text-red-700 dark:bg-red-900/40 dark:text-red-300"
        >
          {error}
        </p>
      )}

      {/* Wrapped with the count the way every other list page does it: the
          number of matching rows beside the filters, rather than only at the
          bottom in Pagination's own "X total". */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <FilterForm showClear={hasFilters} className="flex-1">
          <input
            type="text"
            name="search"
            placeholder="Search run name"
            defaultValue={search}
            className={`${inputClass} max-w-xs`}
          />
          <label className={labelClass}>
            Status
            <Select
              name="status"
              defaultValue={status ?? ""}
              options={[
                { value: "", label: "All" },
                { value: "OPEN", label: "Open" },
                { value: "CLOSED", label: "Closed" },
              ]}
              ariaLabel="Status"
              className="max-w-40"
            />
          </label>
          <label className={labelClass}>
            Show
            <Select
              name="archived"
              defaultValue={archived ?? ""}
              options={[
                { value: "", label: "Active" },
                { value: "1", label: "Archived" },
              ]}
              ariaLabel="Show"
              className="max-w-36"
            />
          </label>
          <label className={labelClass}>
            Deadline
            <Select
              name="overdue"
              defaultValue={overdue ?? ""}
              options={[
                { value: "", label: "All" },
                { value: "1", label: "Overdue only" },
              ]}
              ariaLabel="Deadline"
              className="max-w-36"
            />
            </label>
        </FilterForm>
        <ResultCount total={result.total} />
      </div>

      {runs.length === 0 ? (
        <p className={mutedTextClass}>
          {showArchived
            ? "No archived runs."
            : hasFilters
              ? "No runs match your search."
              : "No runs yet. Create one to re-test cases you already have."}
        </p>
      ) : (
        <div className={tableWrapClass}>
          <table className={tableClass}>
            {/* Progress takes the room the result badges need; Dates gives it
                up, a fixed-width date range having had more than it used. */}
            <colgroup>
              <col className="w-[30%]" />
              <col className="w-[16%]" />
              <col className="w-[26%]" />
              <col className="w-[14%]" />
              <col className="w-[14%]" />
            </colgroup>
            <thead>
              <tr>
                <th className={thClass}>Name</th>
                <th className={thClass}>Dates</th>
                <th className={thCenterClass}>Progress</th>
                <th className={thCenterClass}>Status</th>
                <th className={thCenterClass}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => {
                const actions = rowActions(run.id);
                const total = run._count.cases;
                const pct = total > 0 ? Math.round((run.ranCount / total) * 100) : 0;
                return (
                  <tr key={run.id} className={trHoverClass}>
                    <td className={tdClass}>
                      {/* The phase beside the name, the way a Requirement wears
                          its Feature: six sprints share one, so the name alone
                          ("Sprint 4") never said which round of which phase. */}
                      <div className="flex items-baseline gap-2">
                        <Link
                          href={`${listPath}/${run.id}`}
                          className="min-w-0 font-medium text-foreground hover:text-brand hover:underline"
                        >
                          {run.name}
                        </Link>
                        {run.phase && (
                          <span className="shrink-0">
                            <Badge tone="gray" variant="outline">
                              {run.phase}
                            </Badge>
                          </span>
                        )}
                      </div>
                    </td>
                    <td className={`${tdClass} text-muted`}>
                      {run.startsOn || run.endsOn
                        ? `${run.startsOn ? formatDate(run.startsOn) : "—"} → ${run.endsOn ? formatDate(run.endsOn) : "—"}`
                        : "—"}
                    </td>
                    <td className={`${tdCenterClass} tabular-nums`}>
                      {total === 0 ? (
                        <span className="text-muted">no cases yet</span>
                      ) : (
                        <div className="flex flex-col items-center gap-1.5">
                          <span>
                            {run.ranCount} / {total}
                            <span className="ml-2 text-xs text-muted">{pct}%</span>
                          </span>
                          {/* The fraction says how far along, not how it is
                              going — a round can be finished and still be
                              mostly red. Under it rather than in a column of
                              its own: it is the same question, answered in
                              more detail. */}
                          <span className="flex flex-wrap justify-center gap-1">
                            {run.results.map((entry) => (
                              <Badge key={entry.result} tone={testResultTone(entry.result)}>
                                {entry.result.replace(/_/g, " ")} {entry.count}
                              </Badge>
                            ))}
                          </span>
                        </div>
                      )}
                    </td>
                    <td className={tdCenterClass}>
                      <span className="inline-flex items-center gap-1.5">
                        <Badge tone={run.status === "OPEN" ? "blue" : "gray"}>
                          {run.status === "OPEN" ? "Open" : "Closed"}
                        </Badge>
                        {isTestRunOverdue(run) && <Badge tone="red">Overdue</Badge>}
                      </span>
                    </td>
                    <td className={tdCenterClass}>
                      <div className="inline-flex items-center gap-1">
                        <RowActions
                          key={`${run.id}-${editId === run.id}`}
                          label={run.name}
                          title="Edit Run"
                          openOnMount={!!error && editId === run.id}
                        >
                          {error && editId === run.id && (
                            <p
                              role="alert"
                              className="mb-4 rounded-md bg-red-100 px-3 py-2 text-sm text-red-700 dark:bg-red-900/40 dark:text-red-300"
                            >
                              {error}
                            </p>
                          )}
                          <form
                            id={`edit-run-${run.id}`}
                            action={actions.update}
                            className="grid grid-cols-1 gap-4 sm:grid-cols-2"
                          >
                            <label className={`${labelClass} sm:col-span-2`}>
                              <span>
                                Run name
                                <RequiredMark />
                              </span>
                              <input
                                name="name"
                                required
                                defaultValue={run.name}
                                className={inputClass}
                              />
                            </label>
                            <label className={`${labelClass} sm:col-span-2`}>
                              Phase
                              <input
                                name="phase"
                                list="run-phases"
                                defaultValue={run.phase ?? ""}
                                placeholder="Six sprints to a phase, e.g. Phase 2"
                                className={inputClass}
                              />
                            </label>
                            {planOptions.length > 0 && (
                              <label className={`${labelClass} sm:col-span-2`}>
                                Test Plan
                                <Select
                                  name="testPlanId"
                                  defaultValue={run.testPlanId ?? ""}
                                  options={[{ value: "", label: "No plan" }, ...planOptions]}
                                  ariaLabel="Test Plan"
                                />
                                <span className={mutedTextClass}>
                                  The plan reads what this round recorded. Joining or leaving one
                                  changes no result.
                                </span>
                              </label>
                            )}
                            <label className={labelClass}>
                              Starts on
                              <input
                                type="date"
                                name="startsOn"
                                defaultValue={toDateInputValue(run.startsOn)}
                                className={inputClass}
                              />
                            </label>
                            <label className={labelClass}>
                              Ends on
                              <input
                                type="date"
                                name="endsOn"
                                defaultValue={toDateInputValue(run.endsOn)}
                                className={inputClass}
                              />
                            </label>
                          </form>

                          {/* One row, not two. Close run and Archive used to sit
                              in a section of their own below the form, which put
                              them where the eye expects Cancel and Save — so the
                              button people reach for by position was the one that
                              ends the round. They keep the left, away from that
                              reach; Cancel and Save take the right, where every
                              other dialog in the app puts them.

                              Save reaches the form by id rather than by being
                              inside it, which is what `FormSubmitButton` is for:
                              `useFormStatus` only reports an ancestor form, so a
                              plain SubmitButton out here would never show its
                              pending state. */}
                          <section className="mt-6 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-5">
                            <div className="flex flex-wrap gap-2">
                              {run.status === "OPEN" ? (
                                <ConfirmForm
                                  action={actions.close}
                                  confirmMessage="Close this run? Its results can't be changed until it is reopened."
                                >
                                  <SubmitButton variant="secondary" pendingLabel="Closing…">
                                    Close run
                                  </SubmitButton>
                                </ConfirmForm>
                              ) : (
                                <ConfirmForm
                                  action={actions.reopen}
                                  confirmMessage="Reopen this run so its results can be changed again?"
                                >
                                  <SubmitButton variant="secondary" pendingLabel="Reopening…">
                                    Reopen run
                                  </SubmitButton>
                                </ConfirmForm>
                              )}
                              {showArchived ? (
                                <ConfirmForm
                                  action={actions.restore}
                                  confirmMessage="Restore this run?"
                                >
                                  <SubmitButton variant="secondary" pendingLabel="Restoring…">
                                    Restore
                                  </SubmitButton>
                                </ConfirmForm>
                              ) : (
                                <ConfirmForm
                                  action={actions.archive}
                                  confirmMessage="Archive this run? Its results are kept."
                                >
                                  <SubmitButton variant="secondary" pendingLabel="Archiving…">
                                    Archive
                                  </SubmitButton>
                                </ConfirmForm>
                              )}
                            </div>
                            <div className="flex flex-wrap gap-2">
                              <DialogCloseButton />
                              <FormSubmitButton
                                formId={`edit-run-${run.id}`}
                                disabled={run.status === "CLOSED"}
                              >
                                Save
                              </FormSubmitButton>
                            </div>
                          </section>
                        </RowActions>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <Pagination
        page={result.page}
        totalPages={result.totalPages}
        total={result.total}
        pageSize={result.pageSize}
      />
    </main>
  );
}
