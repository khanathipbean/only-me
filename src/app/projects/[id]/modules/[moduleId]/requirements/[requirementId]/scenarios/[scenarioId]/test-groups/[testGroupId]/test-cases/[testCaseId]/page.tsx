import {
  ChoiceError,
  PRIORITY_VALUES,
  TEST_RESULT_OPTIONS,
  TEST_RESULT_VALUES,
  TEST_TYPE_VALUES,
  WORKFLOW_STATUS_VALUES,
  readChoice,
  readOptionalChoice,
} from "@/lib/enums";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/auth";
import { getProjectMembership } from "@/lib/rbac";
import { can, requireCapabilityOrNotFound } from "@/lib/permissions";
import {
  ValidationError,
  archiveTestCase,
  deleteTestCase,
  duplicateTestCase,
  getTestCaseWithProjectId,
  moveTestCase,
  restoreTestCase,
  updateTestCase,
  updateTestResultAndNotes,
} from "@/lib/test-cases";
import { parseStepsJson } from "@/lib/test-case-form";
import { getTestGroupWithProjectId, listTestGroupsForProject } from "@/lib/test-groups";
import { getScenarioById, getScenarioLocation } from "@/lib/scenarios";
import {
  AttachmentValidationError,
  deleteAttachment,
  getAttachmentWithProjectId,
  saveAttachment,
} from "@/lib/attachments";
import { previewMode, getFileKind } from "@/lib/project-files";
import { FilePreview } from "@/components/FilePreview";
import { ConfirmForm } from "@/components/ConfirmForm";
import { Breadcrumb } from "@/components/Breadcrumb";
import { formatDate } from "@/lib/dates";
import { DismissibleAlert } from "@/components/DismissibleAlert";
import { nameOr, testCaseBreadcrumb } from "@/lib/breadcrumb";
import { withToast } from "@/lib/toast";
import { testCasesListHref } from "@/lib/hrefs";
import { getProjectById } from "@/lib/projects";
import { listAllMembers } from "@/lib/members";
import { InlineSelect } from "@/components/InlineSelect";
import { WORK_STATE_LABELS, WorkValidationError, assignCase } from "@/lib/work";
import { getRequirementById } from "@/lib/requirements";
import { ASSIGNEE_ENABLED } from "@/lib/features";
import { PageHeader } from "@/components/ui/PageHeader";
import { Select } from "@/components/ui/Select";
import { Card } from "@/components/ui/Card";
import { RunHistoryList } from "@/components/RunHistoryList";
import { listRunHistoryForCases } from "@/lib/run-history";
import { IconButton } from "@/components/ui/Button";
import { SubmitButton } from "@/components/SubmitButton";
import { Modal } from "@/components/ui/Modal";
import { TestCaseForm } from "@/components/forms/TestCaseForm";
import { Badge, priorityTone, testResultTone, workflowStatusTone } from "@/components/ui/Badge";
import { ArchiveIcon, CopyIcon, EditIcon, MoveIcon, RestoreIcon, TrashIcon } from "@/components/icons";
import { labelClass, mutedTextClass, pageClass, textareaClass } from "@/lib/ui";
import { invalidateRouteCache } from "@/lib/revalidate";
import { errorHref } from "@/lib/hrefs";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ testCaseId: string }>;
}) {
  const { testCaseId } = await params;
  const testCase = await getTestCaseWithProjectId(testCaseId);
  return { title: testCase?.name ?? "Test Case" };
}

export default async function TestCaseDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{
    id: string;
    moduleId: string;
    requirementId: string;
    scenarioId: string;
    testGroupId: string;
    testCaseId: string;
  }>;
  searchParams: Promise<{ error?: string; moveError?: string; attachmentError?: string }>;
}) {
  const { moduleId, requirementId, scenarioId, testGroupId, testCaseId } = await params;
  const { error, moveError, attachmentError } = await searchParams;
  const session = await auth();

  const testCase = await getTestCaseWithProjectId(testCaseId);
  if (!testCase) {
    notFound();
  }
  const projectId = testCase.projectId;

  await requireCapabilityOrNotFound(session!.user.id, projectId, "authoring.view");
  const membership = await getProjectMembership(session!.user.id, projectId);
  const canEditFully = await can(membership?.role, "authoring.edit");
  const [project, scenario, requirement, allTestGroups, historyByCase, members] =
    await Promise.all([
      getProjectById(projectId),
      getScenarioById(scenarioId),
      getRequirementById(requirementId),
      listTestGroupsForProject(projectId),
      listRunHistoryForCases([testCaseId]),
      listAllMembers({ projectId }),
    ]);

  /* Who the case can be handed to. "Unassigned" named rather than blank: an
   * empty first option reads as "nothing chosen yet" when what it means is
   * "nobody is on this". */
  const assigneeOptions = [
    { value: "", label: "Unassigned" },
    ...members.map((member) => ({
      value: member.user.id,
      label: member.user.name || member.user.email,
    })),
  ];
  const history = historyByCase.get(testCaseId) ?? [];

  // The ancestors in the URL must be this Test Case's actual ancestors.
  if (
    testCase.testGroup.scenarioId !== scenarioId ||
    !scenario ||
    scenario.requirementId !== requirementId ||
    !requirement ||
    requirement.moduleId !== moduleId ||
    !requirement.module
  ) {
    notFound();
  }
  const moveTargets = allTestGroups.filter((tg) => tg.id !== testGroupId);

  const basePath = testCasesListHref({
    projectId,
    moduleId,
    requirementId,
    scenarioId,
    testGroupId,
  });

  async function update(formData: FormData) {
    "use server";
    invalidateRouteCache();

    const session = await auth();
    await requireCapabilityOrNotFound(session!.user.id, projectId, "authoring.edit");

    try {
      await updateTestCase(
        testCaseId,
        {
          name: formData.get("name") as string,
          condition: (formData.get("condition") as string) || null,
          preconditions: (formData.get("preconditions") as string) || null,
          testData: (formData.get("testData") as string) || null,
          expectedResult: formData.get("expectedResult") as string,
          priority: readChoice(formData.get("priority"), PRIORITY_VALUES, "Priority"),
          testType: readOptionalChoice(formData.get("testType"), TEST_TYPE_VALUES, "Test Type"),
          status: readChoice(formData.get("status"), WORKFLOW_STATUS_VALUES, "Status"),
          steps: parseStepsJson(formData.get("stepsJson") as string),
        },
        session!.user.id,
      );
    } catch (err) {
      if (err instanceof ValidationError || err instanceof ChoiceError) {
        redirect(errorHref(`${basePath}/${testCaseId}`, "", err.message));
      }
      throw err;
    }

    redirect(`${basePath}/${testCaseId}`);
  }

  /* Handing the case over. An editor's action: a DEV may say how far a
   * repair has got, never who is on it. */
  async function assign(formData: FormData) {
    "use server";
    invalidateRouteCache();
    const session = await auth();
    await requireCapabilityOrNotFound(session!.user.id, projectId, "authoring.edit");
    const assigneeId = String(formData.get("assigneeId") ?? "") || null;
    try {
      await assignCase(testCaseId, assigneeId, session!.user.id);
    } catch (err: unknown) {
      if (err instanceof WorkValidationError) {
        redirect(withToast(basePath, err.message));
      }
      throw err;
    }
    redirect(withToast(basePath, assigneeId ? "Assigned" : "Unassigned"));
  }

  async function updateResult(formData: FormData) {
    "use server";
    invalidateRouteCache();
    const session = await auth();
    await requireCapabilityOrNotFound(session!.user.id, projectId, "authoring.edit");
    await updateTestResultAndNotes(
      testCaseId,
      {
        testResult: readChoice(formData.get("testResult"), TEST_RESULT_VALUES, "Test Result"),
        notes: (formData.get("notes") as string) || null,
      },
      session!.user.id,
    );
    redirect(`${basePath}/${testCaseId}`);
  }

  async function uploadAttachment(formData: FormData) {
    "use server";
    invalidateRouteCache();
    const session = await auth();
    await requireCapabilityOrNotFound(session!.user.id, projectId, "authoring.edit");
    const file = formData.get("file");
    if (!(file instanceof File)) {
      redirect(
        errorHref(`${basePath}/${testCaseId}`, "", "Choose a file first", {}, "attachmentError"),
      );
    }
    try {
      await saveAttachment(testCaseId, file, session!.user.id);
    } catch (err) {
      // An empty or oversized file used to be dropped in silence, and the
      // page still said "Attachment uploaded".
      if (err instanceof AttachmentValidationError || err instanceof ChoiceError) {
        redirect(
          errorHref(`${basePath}/${testCaseId}`, "", err.message, {}, "attachmentError"),
        );
      }
      throw err;
    }
    redirect(withToast(`${basePath}/${testCaseId}`, "Attachment uploaded"));
  }

  function removeAttachment(attachmentId: string) {
    return async function remove() {
      "use server";
      invalidateRouteCache();
      const session = await auth();
      await requireCapabilityOrNotFound(session!.user.id, projectId, "authoring.edit");
      // Checked against this Test Case too: an id from another Test Case
      // must not be deletable just because the caller belongs to this project.
      const attachment = await getAttachmentWithProjectId(attachmentId);
      if (attachment && attachment.testCaseId === testCaseId) {
        await deleteAttachment(attachmentId);
      }
      redirect(withToast(`${basePath}/${testCaseId}`, "Attachment deleted"));
    };
  }

  async function move(formData: FormData) {
    "use server";
    invalidateRouteCache();
    const session = await auth();
    await requireCapabilityOrNotFound(session!.user.id, projectId, "authoring.edit");
    const targetTestGroupId = formData.get("targetTestGroupId") as string;
    const targetTestGroup = targetTestGroupId ? await getTestGroupWithProjectId(targetTestGroupId) : null;
    if (!targetTestGroup || targetTestGroup.deletedAt) {
      redirect(
        errorHref(`${basePath}/${testCaseId}`, "", "Target Test Group not found or archived", {}, "moveError"),
      );
    }
    await requireCapabilityOrNotFound(session!.user.id, targetTestGroup.projectId, "authoring.edit");
    await moveTestCase(testCaseId, targetTestGroupId, session!.user.id);
    const location = await getScenarioLocation(targetTestGroup.scenarioId);
    // The page looks the same either way — only the breadcrumb changes — so
    // the toast is what tells the user the move actually happened.
    const message = `Moved to ${targetTestGroup.name}`;
    redirect(
      location
        ? withToast(
            `${testCasesListHref({ ...location, testGroupId: targetTestGroupId })}/${testCaseId}`,
            message,
          )
        : withToast(`${basePath}/${testCaseId}`, message),
    );
  }

  async function duplicate() {
    "use server";
    invalidateRouteCache();
    const session = await auth();
    await requireCapabilityOrNotFound(session!.user.id, projectId, "authoring.edit");
    const copy = await duplicateTestCase(testCaseId, session!.user.id);
    // The copy is identical to what was on screen a moment ago, so without
    // this the user has no way to tell they are now editing the copy.
    redirect(withToast(`${basePath}/${copy.id}`, "Duplicated — you are on the copy"));
  }

  async function archive() {
    "use server";
    invalidateRouteCache();
    const session = await auth();
    await requireCapabilityOrNotFound(session!.user.id, projectId, "authoring.edit");
    await archiveTestCase(testCaseId, session!.user.id);
    redirect(`${basePath}/${testCaseId}`);
  }

  async function restore() {
    "use server";
    invalidateRouteCache();
    const session = await auth();
    await requireCapabilityOrNotFound(session!.user.id, projectId, "authoring.edit");
    await restoreTestCase(testCaseId, session!.user.id);
    redirect(`${basePath}/${testCaseId}`);
  }

  async function removeForever() {
    "use server";
    invalidateRouteCache();
    const session = await auth();
    await requireCapabilityOrNotFound(session!.user.id, projectId, "authoring.edit");
    await deleteTestCase(testCaseId, session!.user.id, true);
    redirect(withToast(basePath, "Test Case deleted"));
  }

  return (
    <main className={pageClass}>
      <Breadcrumb
        segments={testCaseBreadcrumb(
          { id: projectId, name: nameOr(project, projectId) },
          requirement.module,
          requirement,
          scenario,
          testCase.testGroup,
          testCase,
        )}
      />
      <PageHeader
        title={testCase.name}
        subtitle={
          <span className="flex flex-wrap items-center gap-2">
            <Badge tone={priorityTone(testCase.priority)}>{testCase.priority}</Badge>
            <Badge tone={workflowStatusTone(testCase.status)}>{testCase.status}</Badge>
            {testCase.testType && <Badge tone="gray">{testCase.testType}</Badge>}
            {testCase.deletedAt && <Badge tone="gray">Archived</Badge>}
          </span>
        }
        actions={
          canEditFully && (
            <Modal
              triggerLabel="Edit"
              triggerVariant="secondary"
              triggerIcon={<EditIcon />}
              title="Edit Test Case"
              width="lg"
              openOnMount={!!error}
            >
              <TestCaseForm
                action={update}
                submitLabel="Save"
                error={error}
                defaults={{
                  name: testCase.name,
                  condition: testCase.condition,
                  preconditions: testCase.preconditions,
                  testData: testCase.testData,
                  expectedResult: testCase.expectedResult,
                  priority: testCase.priority,
                  testType: testCase.testType,
                  status: testCase.status,
                  steps: testCase.steps.map((s) => ({ step: s.step, expectedResult: s.expectedResult })),
                }}
              />
            </Modal>
          )
        }
      />

      <Card className="flex flex-col gap-2 text-sm">
        <p>
          <span className="text-muted">Condition:</span> {testCase.condition ?? "—"}
        </p>
        <p>
          <span className="text-muted">Preconditions:</span> {testCase.preconditions ?? "—"}
        </p>
        <p>
          <span className="text-muted">Test Data:</span> {testCase.testData ?? "—"}
        </p>
        <p>
          <span className="text-muted">Expected Result:</span> {testCase.expectedResult}
        </p>
        {ASSIGNEE_ENABLED && (
          <p className="flex flex-wrap items-center gap-2">
            <span className="text-muted">Assignee:</span>{" "}
            {canEditFully ? (
              /* The same control the round carries, because a failure found
                 here is handed over the same way as one found there — and a
                 case that failed outside a round had no way out of this page
                 at all. Saves on the change, like every other inline control
                 in this app. */
              <InlineSelect
                action={assign}
                name="assigneeId"
                defaultValue={testCase.assignee?.id ?? ""}
                options={assigneeOptions}
                ariaLabel={`Assign ${testCase.name}`}
                className="text-xs"
              />
            ) : (
              (testCase.assignee?.name ?? "Unassigned")
            )}
            {testCase.workState && (
              <span className="text-xs text-muted">
                {WORK_STATE_LABELS[testCase.workState]}
              </span>
            )}
          </p>
        )}
      </Card>

      <Card>
        <h2 className="text-sm font-semibold text-foreground">Test Steps</h2>
        <ol className="mt-3 flex flex-col gap-2">
          {testCase.steps.map((step, index) => (
            <li key={step.id} className="flex gap-3 text-sm">
              <span className="w-5 shrink-0 text-muted">{index + 1}.</span>
              <span>
                <span className="whitespace-pre-wrap">{step.step}</span>
                {/* The arrow separates a step from its own expected result, so
                    it only earns its place when there is one. An imported
                    sheet has a single Expected Result for the whole Test Case
                    and it lands on the last step, which left every step before
                    it ending in an arrow pointing at nothing. */}
                {step.expectedResult && (
                  <>
                    {" "}
                    <span className="text-muted">→</span>{" "}
                    <span className="whitespace-pre-wrap italic">{step.expectedResult}</span>
                  </>
                )}
              </span>
            </li>
          ))}
        </ol>
      </Card>

      <Card>
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-foreground">Test Result</h2>
          <Badge tone={testResultTone(testCase.testResult)}>
            {testCase.testResult.replace(/_/g, " ")}
          </Badge>
        </div>
        {/* Recording a result is a write, so somebody who cannot edit the
            case is shown what it says instead of a form that would be
            refused. Before this the controls were drawn for everybody and
            pressing one answered 404 — a VIEWER had met that for as long as
            the page has existed; a DEV, who has a reason to be on this page
            every day, met it immediately. */}
        {!canEditFully ? (
          <p className="mt-3 text-sm text-muted">
            {testCase.notes || "Nobody has written down what happened."}
          </p>
        ) : (
        /* Keyed on what the server last said, so the whole form is built
            again when either field changes. React resets a form once its
            action resolves, which hands every uncontrolled field in it back
            the value it was built with — the control then showed the old
            answer over a case that had already been changed, and only a
            reload put it right. */
        <form
          key={`${testCase.testResult}-${testCase.notes ?? ""}`}
          action={updateResult}
          className="mt-3 flex flex-col gap-4"
        >
          <label className={labelClass}>
            Test Result
            {/* Sized to the field, not the card: a dropdown of five short
                words does not need the width of a paragraph. */}
            <Select
              name="testResult"
              defaultValue={testCase.testResult}
              options={TEST_RESULT_OPTIONS}
              ariaLabel="Test Result"
              className="max-w-52"
            />
          </label>
          <label className={labelClass}>
            Actual Result
            <textarea name="notes" defaultValue={testCase.notes ?? ""} className={textareaClass} />
          </label>
          <SubmitButton className="self-start">
            Update Result
          </SubmitButton>
        </form>
        )}
      </Card>

      <Card>
        <h2 className="text-sm font-semibold text-foreground">Result history</h2>
        {/* The field above holds the latest answer and nothing else, so
            "why does this case keep failing" could not be asked here at all:
            the rounds before it, and the note somebody typed when it broke,
            were reachable only by opening each round and finding the row.
            This is where that question gets answered. */}
        <p className={`mt-1 ${mutedTextClass}`}>
          Every answer anyone has recorded, newest first.
        </p>
        <div className="mt-3">
          <RunHistoryList
            entries={history}
            projectId={projectId}
            emptyMessage="No result has been recorded for this case yet."
          />
        </div>
      </Card>

      <Card>
        <h2 className="text-sm font-semibold text-foreground">Attachments</h2>
        {testCase.attachments.length > 0 && (
          <ul className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {testCase.attachments.map((attachment) => (
              // min-w-0: a grid item defaults to min-width: auto, sized off
              // its content's min-content — an unbroken filename (no spaces
              // to wrap at) could push this past the viewport on mobile,
              // even with `truncate` on the descendant span (see Files page).
              <li key={attachment.id} className="min-w-0">
                <FilePreview
                  file={{
                    id: attachment.id,
                    fileName: attachment.fileName,
                    uploadedAt: formatDate(attachment.uploadedAt),
                    size: attachment.size,
                    href: `/api/test-cases/${testCaseId}/attachments/${attachment.id}`,
                    mode: previewMode(attachment.contentType, attachment.fileName),
                    kind: getFileKind(attachment.contentType, attachment.fileName),
                  }}
                  deleteSlot={
                    canEditFully ? (
                      <ConfirmForm
                        action={removeAttachment(attachment.id)}
                        confirmMessage={`Remove ${attachment.fileName} from this Test Case?`}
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
        {attachmentError && (
          <DismissibleAlert clearParams={["attachmentError"]}>{attachmentError}</DismissibleAlert>
        )}
        {!canEditFully && testCase.attachments.length === 0 && (
          <p className="mt-3 text-sm text-muted">Nothing is attached to this case.</p>
        )}
        {canEditFully && (
        /* No `encType`: React sets it itself for a server action and warns
           that anything given here is overridden — the Files page learned
           this one first. */
        <form action={uploadAttachment} className="mt-3 flex items-center gap-3">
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
      </Card>

      {canEditFully && (
        <Card className="flex flex-col gap-5">
          <h2 className="text-sm font-semibold text-foreground">Manage</h2>

          {moveError && (
            <DismissibleAlert clearParams={["moveError"]}>{moveError}</DismissibleAlert>
          )}
          <ConfirmForm action={move} confirmMessage="Move this Test Case?">
            <div className="flex flex-wrap items-end gap-3">
              <label className={`${labelClass} max-w-sm`}>
                Move to another Test Group
                <Select
                  name="targetTestGroupId"
                  defaultValue=""
                  required
                  options={[
                    { value: "", label: "Select a Test Group…" },
                    ...moveTargets.map((testGroup) => ({
                      value: testGroup.id,
                      label: `${testGroup.scenario.name} → ${testGroup.name}`,
                    })),
                  ]}
                  ariaLabel="Move to another Test Group"
                />
              </label>
              <SubmitButton variant="secondary" pendingLabel="Moving…">
                <MoveIcon />
                Move
              </SubmitButton>
            </div>
          </ConfirmForm>

          <div className="flex flex-wrap gap-2 border-t border-border pt-4">
            <ConfirmForm action={duplicate} confirmMessage="Duplicate this Test Case?">
              <SubmitButton variant="secondary" pendingLabel="Duplicating…">
                <CopyIcon />
                Duplicate
              </SubmitButton>
            </ConfirmForm>

            {testCase.deletedAt ? (
              <ConfirmForm action={restore} confirmMessage="Restore this Test Case?">
                <SubmitButton variant="secondary" pendingLabel="Restoring…">
                  <RestoreIcon />
                  Restore
                </SubmitButton>
              </ConfirmForm>
            ) : (
              <ConfirmForm
                action={archive}
                confirmMessage="Archive this Test Case? It can be restored later."
              >
                <SubmitButton variant="secondary" pendingLabel="Archiving…">
                  <ArchiveIcon />
                  Archive
                </SubmitButton>
              </ConfirmForm>
            )}

            <ConfirmForm
              action={removeForever}
              confirmMessage="Delete this Test Case? Its steps, attachments and its result in every past Test Run go with it. This cannot be undone from the UI."
              variant="danger"
            >
              {/* The word as well as the glyph. A lone red square beside
                  three labelled buttons was the only action on the page you
                  had to recognise rather than read. */}
              <SubmitButton variant="danger" pendingLabel="Deleting…">
                <TrashIcon />
                Delete
              </SubmitButton>
            </ConfirmForm>
          </div>
        </Card>
      )}
    </main>
  );
}
