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
import { addCasesToPlan, createTestPlan, summariseTestPlan } from "@/lib/test-plans";
import { purgeModule } from "@/lib/hard-delete";
import { createUser, jsonRequest, sessionFor, uniqueCode, uniqueEmail } from "./support/fixtures";

const mockAuth = vi.mocked(auth);

/**
 * Deleting a module for real, when a plan names the cases under it.
 *
 * `TestPlanCase.testCaseId` restricts rather than cascades, so a case a plan
 * holds cannot be deleted out from under it by accident. A purge is not an
 * accident, and before this the whole transaction failed on that key — which
 * meant nothing could be deleted at all, not that the plan was protected.
 */
async function setup() {
  const code = uniqueCode("prj-purge");
  const owner = await createUser(uniqueEmail("purge-owner"));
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
    { name: "REQ-1", moduleId: testModule.id, priority: "MEDIUM" },
    owner.id,
  );
  const scenario = await createScenario(
    project.id,
    {
      name: "SC-1",
      requirementId: requirement.id,
      expectedResult: "ผ่าน",
      priority: "MEDIUM",
      tags: [],
    },
    owner.id,
  );
  const group = await createTestGroup(scenario.id, { name: "G-1" }, owner.id);
  const testCase = await createTestCase(
    group.id,
    {
      name: "TC-1",
      expectedResult: "ok",
      priority: "MEDIUM",
      status: "READY",
      steps: [{ step: "s", expectedResult: "r" }],
    },
    owner.id,
  );

  return { owner, project, testModule, testCase };
}

describe("purgeModule", () => {
  beforeEach(() => {
    mockAuth.mockReset();
  });

  it("deletes a module whose cases a plan has in its scope", async () => {
    const { owner, project, testModule, testCase } = await setup();
    const plan = await createTestPlan(
      project.id,
      { name: "UAT", phase: "Sprint 1", objective: "ตรวจรับ", ownerId: owner.id },
      owner.id,
    );
    await addCasesToPlan(plan.id, [testCase.id], owner.id);
    expect((await summariseTestPlan(plan.id)).cases).toBe(1);

    const counts = await purgeModule(testModule.id);

    expect(counts.testCases).toBe(1);
    expect(await prisma.module.count({ where: { id: testModule.id } })).toBe(0);
    expect(await prisma.testCase.count({ where: { id: testCase.id } })).toBe(0);
    /* The scope row goes with the case it named; the plan itself stays, one
       case lighter. Deleting cases must not delete the plan. */
    expect(await prisma.testPlanCase.count({ where: { testCaseId: testCase.id } })).toBe(0);
    expect(await prisma.testPlan.count({ where: { id: plan.id } })).toBe(1);
    expect((await summariseTestPlan(plan.id)).cases).toBe(0);
  });
});
