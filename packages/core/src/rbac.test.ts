import { describe, expect, it } from "vitest";
import { CreateRoleBindingInput, roleAllows } from "./rbac.js";

describe("roles", () => {
  it("keeps developers away from approvals and admin work", () => {
    expect(roleAllows("developer", "project.deploy")).toBe(true);
    expect(roleAllows("developer", "promotion.approve")).toBe(false);
    expect(roleAllows("developer", "role_binding.manage")).toBe(false);
    expect(roleAllows("viewer", "project.update")).toBe(false);
    expect(roleAllows("platform_admin", "role_binding.manage")).toBe(true);
  });

  it("only binds platform_admin globally", () => {
    expect(
      CreateRoleBindingInput.safeParse({ subjectType: "group", subject: "admins", role: "platform_admin", scopeType: "global" })
        .success,
    ).toBe(true);
    expect(
      CreateRoleBindingInput.safeParse({
        subjectType: "user",
        subject: "x",
        role: "platform_admin",
        scopeType: "project",
        scopeId: "6f1c1f0e-8e47-4d2a-9d8e-0f6b7c2a1b3c",
      }).success,
    ).toBe(false);
    expect(
      CreateRoleBindingInput.safeParse({ subjectType: "user", subject: "x", role: "viewer", scopeType: "project" }).success,
    ).toBe(false);
  });
});
