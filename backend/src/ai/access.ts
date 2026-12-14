import { Role } from "@prisma/client";
import type { SessionUser } from "../middleware/auth";

export const toolsByRole: Record<Role, readonly string[]> = {
  [Role.RESIDENT]: [
    "get_resident_profile", "search_issue_knowledge", "find_related_complaints",
    "get_my_complaints", "get_ticket_timeline", "submit_complaint",
  ],
  [Role.ADMIN]: [
    "admin_get_dashboard", "admin_search_tickets", "admin_department_workload", "admin_list_authorities",
    "admin_assign_authority", "admin_update_ticket",
  ],
  [Role.AUTHORITY]: [
    "authority_get_assigned_tasks", "authority_get_task_details", "authority_submit_progress_update",
  ],
};

export function toolsForRole(role: Role) {
  return toolsByRole[role];
}

export function ownsConversation(actor: SessionUser, conversation: { userId: string; societyId: string }) {
  return actor.societyId === conversation.societyId && actor.id === conversation.userId;
}

export function mayAccessTicket(actor: SessionUser, ticket: { societyId: string; residentId: string; assignments: { authorityId: string; endedAt: Date | null }[] }) {
  if (actor.societyId !== ticket.societyId) return false;
  if (actor.role === Role.ADMIN) return true;
  if (actor.role === Role.RESIDENT) return actor.id === ticket.residentId;
  return ticket.assignments.some((assignment) => assignment.authorityId === actor.id && assignment.endedAt === null);
}
