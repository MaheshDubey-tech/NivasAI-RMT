import assert from "node:assert/strict";
import test from "node:test";
import { Role } from "@prisma/client";
import { mayAccessTicket, ownsConversation, toolsForRole } from "../src/ai/access";

test("assistant tool access is role scoped", () => {
  assert.ok(toolsForRole(Role.RESIDENT).includes("submit_complaint"));
  assert.ok(!toolsForRole(Role.RESIDENT).includes("admin_assign_authority"));
  assert.ok(toolsForRole(Role.ADMIN).includes("admin_assign_authority"));
  assert.ok(!toolsForRole(Role.AUTHORITY).includes("admin_assign_authority"));
  assert.ok(toolsForRole(Role.AUTHORITY).includes("authority_submit_progress_update"));
});

test("conversations remain private to their owner and society", () => {
  const resident = { id: "resident-1", role: Role.RESIDENT, societyId: "society-1" };
  assert.equal(ownsConversation(resident, { userId: "resident-1", societyId: "society-1" }), true);
  assert.equal(ownsConversation(resident, { userId: "resident-2", societyId: "society-1" }), false);
  assert.equal(ownsConversation(resident, { userId: "resident-1", societyId: "society-2" }), false);
});

test("authority ticket access requires an active assignment in the same society", () => {
  const authority = { id: "auth-1", role: Role.AUTHORITY, societyId: "society-1" };
  assert.equal(mayAccessTicket(authority, { societyId: "society-1", residentId: "r-1", assignments: [{ authorityId: "auth-1", endedAt: null }] }), true);
  assert.equal(mayAccessTicket(authority, { societyId: "society-1", residentId: "r-1", assignments: [{ authorityId: "auth-1", endedAt: new Date() }] }), false);
  assert.equal(mayAccessTicket(authority, { societyId: "society-2", residentId: "r-1", assignments: [{ authorityId: "auth-1", endedAt: null }] }), false);
});
