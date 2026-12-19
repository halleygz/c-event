import { expect, test } from "bun:test";
import { permissions, roles, toOperationalRole } from "./authorization";

test("accepts exact operational memberships and deliberately maps owner to admin", () => {
  for (const role of roles) expect(toOperationalRole(role)).toBe(role);
  expect(toOperationalRole("owner")).toBe("admin");
  for (const role of ["member", "super_admin", "owner,member", "seller,admin", " admin", ""]) {
    expect(toOperationalRole(role)).toBeNull();
  }
});

test("non-admin permissions do not confer access to other stations", () => {
  expect(permissions.administer).toEqual(["admin"]);
  expect(permissions.sell).toEqual(["admin", "seller"]);
  expect(permissions.void).toEqual(["admin", "seller"]);
  expect(permissions.booth).toEqual(["admin", "booth_staff"]);
  expect(permissions.prize).toEqual(["admin", "prize_desk"]);
  expect(permissions.kitchen).toEqual(["admin", "kitchen"]);
});
