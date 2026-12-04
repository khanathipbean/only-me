import Link from "next/link";
import { EmptyState } from "@/components/ui/EmptyState";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/auth";
import { rolesFor, can, requireCapabilityOrNotFound } from "@/lib/permissions";
import {
  ValidationError,
  archiveScenario,
  createScenario,
  deleteScenario,
  duplicateScenario,
  getScenarioDescendantCountsForMany,
  isScenarioSortField,
  listScenariosForProjectPage,
  moveScenario,
  restoreScenario,
  updateScenario,
} from "@/lib/scenarios";
import { getProjectById, listProjectsForUserWithRole } from "@/lib/projects";
import { getRequirementById, listRequirementsForProject } from "@/lib/requirements";
import { FormSubmitButton } from "@/components/FormSubmitButton";
import { DialogCloseButton } from "@/components/ui/DialogCloseButton";
import { EntityMoveSection } from "@/components/EntityMoveSection";
import { RowMenuActions } from "@/components/RowMenuActions";
import { Breadcrumb } from "@/components/Breadcrumb";
import { DismissibleAlert } from "@/components/DismissibleAlert";
import { FilterForm } from "@/components/FilterForm";
import { ResultCount } from "@/components/ui/ResultCount";
import { Pagination } from "@/components/ui/Pagination";
import { nameOr, scenariosListBreadcrumb } from "@/lib/breadcrumb";
import { withToast } from "@/lib/toast";
import { PageHeader } from "@/components/ui/PageHeader";
import { Select } from "@/components/ui/Select";
import { Modal } from "@/components/ui/Modal";
import { ScenarioForm } from "@/components/forms/ScenarioForm";
import { Badge, priorityTone, workflowStatusTone } from "@/components/ui/Badge";
import { DetailField, DetailFields } from "@/components/ui/DetailFields";
import { ExpandableRow } from "@/components/ui/ExpandableRow";
import { RowActions } from "@/components/ui/RowActions";
import {
  labelClass,
  pageClass,
  inputClass,
  tableClass,
  tableWrapClass,
  tdCenterClass,
  tdClass,
  thCenterClass,
  thClass,
} from "@/lib/ui";
import type { Priority, WorkflowStatus } from "@/generated/prisma/client";
import { invalidateRouteCache } from "@/lib/revalidate";
import { listHrefWithFilters } from "@/lib/hrefs";
import { ChoiceError, PRIORITY_VALUES, WORKFLOW_STATUS_VALUES, readChoice } from "@/lib/enums";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string; requirementId: string }>;
}) {
  const { id, requirementId } = await params;
  const [project, requirement] = await Promise.all([
    getProjectById(id),
    getRequirementById(requirementId),
  ]);
  const scope = requirement ? `${requirement.name} · ${project?.name ?? ""}` : project?.name;
  return { title: scope ? `Scenarios · ${scope}` : "Scenarios" };
}

export default async function ScenariosPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string; moduleId: string; requirementId: string }>;
  searchParams: Promise<{
    search?: string;
    status?: string;
    priority?: string;
    sortBy?: string;
    sortOrder?: string;
    /** `?archived=1` lists archived Scenarios so they can be restored. */
    archived?: string;
    /** Set by clicking a Requirement, so its Scenarios open filtered. */
    page?: string;
    pageSize?: string;
    error?: string;
    /** A refused archive. Its own parameter, not `error`: that one reopens
     * the New dialog, and a refusal has nothing to do with creating one. */
    archiveError?: string;
    /** Surfaced inside the row's Manage section when a Move is rejected. */
    moveError?: string;
    /** Which row's inline Edit modal to reopen after a failed save. Without it
     * a validation error would reopen every row's modal at once, since each
     * only knows `?error=` is present. */
    editId?: string;
    /** `?new=1` opens the New Scenario modal straight away — lets other pages
     * (e.g. the Dashboard's empty state) link to "create a Scenario" without
     * needing a standalone create page. */
    new?: string;
  }>;
}) {
  const { id: projectId, moduleId, requirementId } = await params;
  const {
    search,
    status,
    priority,
    sortBy,
    sortOrder,
    archived,
    page,
    pageSize,
    error,
    archiveError,
    moveError,
    editId,
    new: openNew,
  } = await searchParams;
  const session = await auth();

  const membership = await requireCapabilityOrNotFound(
    session!.user.id,
    projectId,
    "authoring.view",
  );
  /* Every action below already refuses a non-editor; this is so the page
   * stops offering them. A control that answers 404 is worse than one that
   * is not there: it reads as the app being broken rather than as the reader
   * not being allowed. */
  const canEdit = await can(membership.role, "authoring.edit");

  const [project, requirement] = await Promise.all([
    getProjectById(projectId),
    getRequirementById(requirementId),
  ]);

  // Ids from another project (or another Module) would otherwise render that
  // Requirement's name and list; the role check above only covers the project.
  if (
    !requirement ||
    requirement.projectId !== projectId ||
    requirement.moduleId !== moduleId ||
    !requirement.module
  ) {
    notFound();
  }

  const showArchived = archived === "1";
  const hasFilters = Boolean(search || status || priority || showArchived);
  const result = await listScenariosForProjectPage(projectId, {
    search,
    status: status as WorkflowStatus | undefined,
    priority: priority as Priority | undefined,
    sortBy: isScenarioSortField(sortBy) ? sortBy : undefined,
    sortOrder: sortOrder === "asc" ? "asc" : undefined,
    archived: showArchived,
    requirementId,
    page: page ? Number(page) : undefined,
    pageSize: pageSize ? Number(pageSize) : undefined,
  });
  const scenarios = result.items;

  // Batched, not per row: the Manage section needs each Scenario's descendant
  // counts to word its confirmations, and one query per row would be N round
  // trips to a remote database.
  const [descendantCounts, editableProjects, requirements] = await Promise.all([
    getScenarioDescendantCountsForMany(scenarios.map((scenario) => scenario.id)),
    listProjectsForUserWithRole(session!.user.id, await rolesFor("authoring.edit")),
    listRequirementsForProject(projectId),
  ]);
  const requirementOptions = requirements.map((requirement) => ({
    id: requirement.id,
    name: requirement.name,
    code: requirement.code,
  }));
  const moveTargets = editableProjects
    .filter((target) => target.id !== projectId)
    .map((target) => ({ value: target.id, label: `${target.code} — ${target.name}` }));

  /** The list URL with the active filters/sort kept, so an inline save (or a
   * failed one) returns to the same view the user was looking at. */
  const listPath = `/projects/${projectId}/modules/${moduleId}/requirements/${requirementId}/scenarios`;
  /** Plain strings, because a server action may only close over serialisable
   * values. Capturing a helper *function* here made React give up encoding
   * these actions and render `action="javascript:throw …"` — the form then
   * only works once JS has loaded, with no no-JS fallback at all. The helper
   * below is imported rather than captured, and what it returns is strings. */
  const { query: listQueryString, href: listHref } = listHrefWithFilters(listPath, {
    search,
    status,
    priority,
    sortBy,
    sortOrder,
    archived,
    page,
    pageSize,
  });


  function impact(scenarioId: string) {
    const counts = descendantCounts.get(scenarioId) ?? { testGroups: 0, testCases: 0 };
    return `${counts.testGroups} Test Group(s) and ${counts.testCases} Test Case(s)`;
  }

  /** Manage actions bound to one row. They live here now that the Scenario
   * detail page is gone — its only unique content was this Manage card. */
  function manageActions(scenarioId: string) {
    return {
      async move(formData: FormData) {
        "use server";
        invalidateRouteCache();
        const session = await auth();
        await requireCapabilityOrNotFound(session!.user.id, projectId, "authoring.edit");
        const actorId = session!.user.id;
        const targetProjectId = formData.get("targetProjectId") as string;
        const targetProject = targetProjectId ? await getProjectById(targetProjectId) : null;
        if (!targetProject || targetProject.deletedAt) {
          const query = new URLSearchParams(listQueryString);
          query.set("moveError", "Target Project not found or archived");
          query.set("editId", scenarioId);
          redirect(`${listPath}?${query}`);
        }
        await requireCapabilityOrNotFound(actorId, targetProjectId, "authoring.edit");
        await moveScenario(scenarioId, targetProjectId, actorId);
        // Re-filed on arrival, so its new home is that project's Modules list.
        // A different project's Modules list looks nothing like where the user
        // pressed the button, so the toast has to say where they ended up.
        redirect(
          withToast(
            `/projects/${targetProjectId}/modules`,
            `Scenario moved to ${targetProject.name}`,
          ),
        );
      },
      async duplicate() {
        "use server";
        invalidateRouteCache();
        const session = await auth();
        await requireCapabilityOrNotFound(session!.user.id, projectId, "authoring.edit");
        const actorId = session!.user.id;
        await duplicateScenario(scenarioId, actorId);
        // The copy sorts wherever its name puts it, which on a filtered or
        // paged list is often not on the page you are looking at.
        redirect(withToast(listHref, "Scenario duplicated"));
      },
      async archive() {
        "use server";
        invalidateRouteCache();
        const session = await auth();
        await requireCapabilityOrNotFound(session!.user.id, projectId, "authoring.edit");
        const actorId = session!.user.id;
        try {
          await archiveScenario(scenarioId, actorId);
        } catch (err) {
          // Refused for still carrying live Test Groups. There is no row
          // dialog to land back in, so it is shown against the list.
          if (err instanceof ValidationError || err instanceof ChoiceError) {
            const query = new URLSearchParams(listQueryString);
            query.set("archiveError", err.message);
            redirect(`${listPath}?${query}`);
          }
          throw err;
        }
        redirect(withToast(listHref, "Scenario archived"));
      },
      async restore() {
        "use server";
        invalidateRouteCache();
        const session = await auth();
        await requireCapabilityOrNotFound(session!.user.id, projectId, "authoring.edit");
        const actorId = session!.user.id;
        await restoreScenario(scenarioId, actorId);
        redirect(withToast(listHref, "Scenario restored"));
      },
      async removeForever() {
        "use server";
        invalidateRouteCache();
        const session = await auth();
        await requireCapabilityOrNotFound(session!.user.id, projectId, "authoring.edit");
        const actorId = session!.user.id;
        await deleteScenario(scenarioId, actorId, true);
        redirect(withToast(listHref, "Scenario deleted"));
      },
    };
  }

  /** Bound per row: an inline Edit modal on a list needs one action per
   * Scenario, unlike the detail page where a single closed-over id suffices. */
  function updateAction(scenarioId: string) {
    return async function update(formData: FormData) {
      "use server";
      invalidateRouteCache();

      const session = await auth();
      await requireCapabilityOrNotFound(session!.user.id, projectId, "authoring.edit");

      const tags = (formData.get("tags") as string)
        .split(",")
        .map((tag) => tag.trim())
        .filter(Boolean);

      try {
        await updateScenario(
          scenarioId,
          {
            requirementId: formData.get("requirementId") as string,
            name: formData.get("name") as string,
            description: (formData.get("description") as string) || null,
            preconditions: (formData.get("preconditions") as string) || null,
            testData: (formData.get("testData") as string) || null,
            steps: (formData.get("steps") as string) || null,
            expectedResult: formData.get("expectedResult") as string,
            priority: readChoice(formData.get("priority"), PRIORITY_VALUES, "Priority"),
            status: readChoice(formData.get("status"), WORKFLOW_STATUS_VALUES, "Status"),
            tags,
          },
          session!.user.id,
        );
      } catch (err) {
        if (err instanceof ValidationError || err instanceof ChoiceError) {
          const query = new URLSearchParams(listQueryString);
          query.set("error", err.message);
          query.set("editId", scenarioId);
          redirect(`${listPath}?${query}`);
        }
        throw err;
      }

      // Everything else the form changed is visible in the row the user lands
      // back on — except a change of Requirement, which takes the row out of
      // this list altogether. Looked up here rather than read off the page's
      // own list: an action may only close over serialisable values.
      const nextRequirementId = formData.get("requirementId") as string;
      if (nextRequirementId && nextRequirementId !== requirementId) {
        const target = await getRequirementById(nextRequirementId);
        redirect(
          withToast(
            listHref,
            target ? `Moved to ${target.code ?? target.name}` : "Moved to another Requirement",
          ),
        );
      }

      redirect(listHref);
    };
  }

  async function create(formData: FormData) {
    "use server";
    invalidateRouteCache();

    const session = await auth();
    await requireCapabilityOrNotFound(session!.user.id, projectId, "authoring.edit");

    const tags = (formData.get("tags") as string)
      .split(",")
      .map((tag) => tag.trim())
      .filter(Boolean);

    try {
      await createScenario(
        projectId,
        {
          requirementId: formData.get("requirementId") as string,
          name: formData.get("name") as string,
          description: (formData.get("description") as string) || null,
          preconditions: (formData.get("preconditions") as string) || null,
          testData: (formData.get("testData") as string) || null,
          steps: (formData.get("steps") as string) || null,
          expectedResult: formData.get("expectedResult") as string,
          priority: readChoice(formData.get("priority"), PRIORITY_VALUES, "Priority"),
          status: readChoice(formData.get("status"), WORKFLOW_STATUS_VALUES, "Status"),
          tags,
        },
        session!.user.id,
      );
    } catch (err) {
      if (err instanceof ValidationError || err instanceof ChoiceError) {
        const query = new URLSearchParams(listQueryString);
        query.set("error", err.message);
        redirect(`${listPath}?${query}`);
      }
      throw err;
    }

    redirect(withToast(listHref, "Scenario created"));
  }

  return (
    <main className={pageClass}>
      <Breadcrumb
        segments={scenariosListBreadcrumb(
          { id: projectId, name: nameOr(project, projectId) },
          requirement.module,
          requirement,
        )}
      />
      <PageHeader
        title={
          <>
            Scenarios{" "}
            <span className="text-base font-normal text-muted">({requirement.name})</span>
          </>
        }
        actions={
          canEdit && (
          <Modal
            triggerLabel="+ New Scenario"
            title="New Scenario"
            openOnMount={(!!error && !editId) || openNew === "1"}
          >
            {/* The Requirement defaults to this page's own: without it the
                picker opens on the project's first Requirement, and a
                Scenario created without touching it lands in another list. */}
            <ScenarioForm
              action={create}
              submitLabel="Create Scenario"
              error={editId ? undefined : error}
              requirements={requirementOptions}
              defaults={{ requirementId }}
            />
          </Modal>
          )
        }
      />

      {/* A refused archive has no row dialog to land back in, so the reason is
          shown against the list itself. */}
      {archiveError && (
        <DismissibleAlert clearParams={["archiveError"]}>{archiveError}</DismissibleAlert>
      )}

      <div className="flex flex-wrap items-end justify-between gap-3">
        <FilterForm showClear={hasFilters} className="flex-1">
          <input
            type="text"
            name="search"
            placeholder="Search by name"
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
                { value: "DRAFT", label: "Draft" },
                { value: "READY", label: "Ready" },
                { value: "IN_PROGRESS", label: "In Progress" },
                { value: "COMPLETED", label: "Completed" },
              ]}
              ariaLabel="Status"
              className="max-w-44"
            />
          </label>
          <label className={labelClass}>
            Priority
            <Select
              name="priority"
              defaultValue={priority ?? ""}
              options={[
                { value: "", label: "All" },
                { value: "CRITICAL", label: "Critical" },
                { value: "HIGH", label: "High" },
                { value: "MEDIUM", label: "Medium" },
                { value: "LOW", label: "Low" },
              ]}
              ariaLabel="Priority"
              className="max-w-40"
            />
          </label>
          <label className={labelClass}>
            Sort By
            <Select
              name="sortBy"
              defaultValue={sortBy ?? "createdAt"}
              options={[
                { value: "createdAt", label: "Created date" },
                { value: "name", label: "Name" },
                { value: "priority", label: "Priority" },
                { value: "status", label: "Status" },
              ]}
              ariaLabel="Sort By"
              className="max-w-48"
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
            Order
            <Select
              name="sortOrder"
              defaultValue={sortOrder ?? "desc"}
              options={[
                { value: "desc", label: "Descending" },
                { value: "asc", label: "Ascending" },
              ]}
              ariaLabel="Order"
              className="max-w-36"
            />
          </label>
        </FilterForm>
        <ResultCount total={result.total} />
      </div>

      {scenarios.length === 0 ? (
        <EmptyState filtered={hasFilters}>
          {showArchived
            ? "No archived Scenarios."
            : hasFilters
              ? "No scenarios match your search/filters."
              : "No scenarios yet. Create one to get started."}
        </EmptyState>
      ) : (
        <div className={tableWrapClass}>
          <table className={tableClass}>
            {/* The badge columns hold one short word each and were taking a
                fifth of the table apiece, which left the names — the only
                column with anything long in it — wrapping against dead space.
                */}
            <colgroup>
              <col className="w-[66%]" />
              <col className="w-[12%]" />
              <col className="w-[12%]" />
              <col className="w-[10%]" />
            </colgroup>
            <thead>
              <tr>
                <th className={thClass}>Name</th>
                <th className={thCenterClass}>Priority</th>
                <th className={thCenterClass}>Status</th>
                <th className={thCenterClass}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {scenarios.map((scenario) => (
                <ExpandableRow
                  key={scenario.id}
                  colSpan={4}
                  detailLabel={scenario.name}
                  cells={
                    <>
                      <td className={tdClass}>
                        {/* A row, not a run of inline text: the count is one
                            phrase and must not break across lines. */}
                        <div className="flex items-baseline gap-2">
                          {/* Straight to the children, not this Scenario's own
                              detail page: drilling down is the common move, and
                              the panel below covers a quick look. */}
                          <Link
                            href={`${listPath}/${scenario.id}/test-groups`}
                            className="min-w-0 font-medium text-foreground hover:text-brand hover:underline"
                          >
                            {scenario.name}
                          </Link>
                          <span className="shrink-0 text-xs whitespace-nowrap text-muted">
                            {descendantCounts.get(scenario.id)?.testGroups ?? 0} test group(s)
                          </span>
                        </div>
                      </td>
                      <td className={tdCenterClass}>
                        <Badge tone={priorityTone(scenario.priority)}>{scenario.priority}</Badge>
                      </td>
                      <td className={tdCenterClass}>
                        <Badge tone={workflowStatusTone(scenario.status)}>{scenario.status}</Badge>
                      </td>
                    </>
                  }
                  actions={
                    canEdit ? (
                    <RowActions
                      /* Keyed on the flag so a redirect that turns it on remounts the
                         component: `openOnMount` seeds state and is never read again,
                         so a reused instance would ignore it and stay shut. */
                      key={`${scenario.id}-${editId === scenario.id}`}
                      label={scenario.name}
                      title="Edit Scenario"
                      openOnMount={!!error && editId === scenario.id}
                      extraItems={
                        <RowMenuActions
                          duplicateAction={manageActions(scenario.id).duplicate}
                          duplicateConfirm="Duplicate this Scenario?"
                          archiveAction={manageActions(scenario.id).archive}
                          archiveConfirm={`Archive this Scenario? It carries ${impact(scenario.id)}, kept and restorable later.`}
                          restoreAction={manageActions(scenario.id).restore}
                          restoreConfirm="Restore this Scenario?"
                          deleteAction={manageActions(scenario.id).removeForever}
                          deleteConfirm={`Delete this Scenario? It carries ${impact(scenario.id)}. This cannot be undone from the UI.`}
                          isArchived={showArchived}
                        />
                      }
                    >
                      <ScenarioForm
                        action={updateAction(scenario.id)}
                        submitLabel="Save"
                        formId={`edit-scenario-${scenario.id}`}
                        hideActions
                        statusFromChildren={
                          (descendantCounts.get(scenario.id)?.testGroups ?? 0) > 0
                        }
                        error={editId === scenario.id ? error : undefined}
                        requirements={requirementOptions}
                        defaults={{
                          requirementId: scenario.requirementId,
                          name: scenario.name,
                          description: scenario.description,
                          preconditions: scenario.preconditions,
                          testData: scenario.testData,
                          steps: scenario.steps,
                          expectedResult: scenario.expectedResult,
                          priority: scenario.priority,
                          status: scenario.status,
                          tags: scenario.tags.join(", "),
                        }}
                      />
                      <EntityMoveSection
                        moveLabel="Move to another Project"
                        moveFieldName="targetProjectId"
                        moveOptions={moveTargets}
                        movePlaceholder="Select a Project…"
                        moveAction={manageActions(scenario.id).move}
                        moveConfirm={`Move this Scenario? It carries ${impact(scenario.id)} with it.`}
                        moveError={editId === scenario.id ? moveError : undefined}
                        trailing={
                          <>
                            <DialogCloseButton />
                            <FormSubmitButton formId={`edit-scenario-${scenario.id}`}>
                              Save
                            </FormSubmitButton>
                          </>
                        }
                      />
                    </RowActions>
                    ) : undefined
                  }
                  detail={
                    <DetailFields>
                      <DetailField label="Expected Result" wide>
                        {scenario.expectedResult}
                      </DetailField>
                      <DetailField label="Description">{scenario.description}</DetailField>
                      <DetailField label="Preconditions">{scenario.preconditions}</DetailField>
                      <DetailField label="Test Data">{scenario.testData}</DetailField>
                      <DetailField label="Steps">{scenario.steps}</DetailField>
                      <DetailField label="Tags">
                        {scenario.tags.length > 0 ? scenario.tags.join(", ") : null}
                      </DetailField>
                    </DetailFields>
                  }
                />
              ))}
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
