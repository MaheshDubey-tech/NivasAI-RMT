import { ConversationLanguage, Priority, Prisma, Role, TicketStatus, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import type { SessionUser } from "../middleware/auth";
import { prisma } from "../lib/prisma";
import { toolsForRole } from "./access";

type Database = Prisma.TransactionClient | PrismaClient;
type ToolDefinition = {
  name: string;
  description: string;
  roles: Role[];
  parameters: Record<string, unknown>;
  input: z.ZodType;
  requiresConfirmation?: boolean;
  execute: (actor: SessionUser, input: any, db: Database) => Promise<unknown>;
};

const empty = z.object({});
const text = (max = 300) => z.string().min(1).max(max);
const priority = z.nativeEnum(Priority);
const status = z.nativeEnum(TicketStatus);
const roleGroup: Record<"resident" | "admin" | "authority", Role[]> = {
  resident: [Role.RESIDENT], admin: [Role.ADMIN], authority: [Role.AUTHORITY],
};
const object = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required, additionalProperties: false });
const str = { type: "string" };
const nullableStr = { type: ["string", "null"] };

const definitions: ToolDefinition[] = [
  {
    name: "get_resident_profile", description: "Retrieve the authenticated resident's verified name, society, building, flat, and preferred language. Takes no arguments.", roles: roleGroup.resident,
    parameters: object({}, []), input: empty,
    execute: async (actor, _input, db) => db.user.findFirst({ where: { id: actor.id, societyId: actor.societyId }, select: { name: true, preferredLanguage: true, society: { select: { name: true } }, flat: { select: { number: true, floor: { select: { number: true, building: { select: { name: true } } } } } } } }),
  },
  {
    name: "search_issue_knowledge", description: "Search active issue names and descriptions in the society issue catalogue.", roles: roleGroup.resident,
    parameters: object({ query: str }, ["query"]), input: z.object({ query: text(120) }),
    execute: async (actor, input, db) => db.issueKnowledgeBase.findMany({ where: { societyId: actor.societyId, active: true, OR: [{ name: { contains: input.query, mode: "insensitive" } }, { description: { contains: input.query, mode: "insensitive" } }, { category: { name: { contains: input.query, mode: "insensitive" } } }] }, include: { category: { select: { name: true } }, department: { select: { name: true } } }, take: 8 }),
  },
  {
    name: "find_related_complaints", description: "Check for similar active complaints without revealing other residents' identities or ticket details.", roles: roleGroup.resident,
    parameters: object({ description: str, category: nullableStr }, ["description", "category"]), input: z.object({ description: text(800), category: z.string().max(80).nullable() }),
    execute: async (actor, input, db) => {
      const words = input.description.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word: string) => word.length > 4).slice(0, 5);
      const category = input.category ? await db.issueCategory.findFirst({ where: { societyId: actor.societyId, name: { equals: input.category, mode: "insensitive" } } }) : null;
      const rows = await db.ticket.findMany({ where: { societyId: actor.societyId, status: { not: TicketStatus.RESOLVED }, ...(category ? { categoryId: category.id } : {}), ...(words.length ? { OR: words.map((word: string) => ({ description: { contains: word, mode: "insensitive" as const } })) } : {}) }, select: { status: true, flat: { select: { floor: { select: { building: { select: { name: true } } } } } }, createdAt: true }, take: 30, orderBy: { createdAt: "desc" } });
      return { similarOpenCount: rows.length, buildings: [...new Set(rows.map((row) => row.flat.floor.building.name))] };
    },
  },
  {
    name: "get_my_complaints", description: "Retrieve the authenticated resident's recent complaints and real status values.", roles: roleGroup.resident,
    parameters: object({}, []), input: empty,
    execute: async (actor, _input, db) => db.ticket.findMany({ where: { societyId: actor.societyId, residentId: actor.id }, select: { summary: true, customIssue: true, status: true, updatedAt: true, category: { select: { name: true } }, issue: { select: { name: true } } }, orderBy: { updatedAt: "desc" }, take: 20 }),
  },
  {
    name: "get_ticket_timeline", description: "Retrieve status and progress history for one of the authenticated resident's complaints by a short description of the issue, without asking for or revealing a ticket number.", roles: roleGroup.resident,
    parameters: object({ complaint: str }, ["complaint"]), input: z.object({ complaint: text(120) }),
    execute: async (actor, input, db) => {
      const ticket = await db.ticket.findFirst({ where: { societyId: actor.societyId, residentId: actor.id, description: { contains: input.complaint, mode: "insensitive" } }, orderBy: { updatedAt: "desc" }, include: { updates: { orderBy: { createdAt: "asc" }, select: { status: true, comment: true, createdAt: true, actor: { select: { name: true, role: true } } } } } });
      return ticket ? { status: ticket.status, updates: ticket.updates } : { found: false };
    },
  },
  {
    name: "submit_complaint", description: "Prepare a new complaint for resident confirmation. This tool never writes a ticket; the resident must confirm using the app's action card.", roles: roleGroup.resident, requiresConfirmation: true,
    parameters: object({ category: str, issueName: nullableStr, customIssue: nullableStr, description: str, priority: { type: "string", enum: Object.values(Priority) }, department: str, summary: str, safetyConcern: { type: "boolean" }, confidence: { type: "number" } }, ["category", "issueName", "customIssue", "description", "priority", "department", "summary", "safetyConcern", "confidence"]),
    input: z.object({ category: text(80), issueName: z.string().max(100).nullable(), customIssue: z.string().max(120).nullable(), description: z.string().min(10).max(5000), priority, department: text(100), summary: text(500), safetyConcern: z.boolean(), confidence: z.number().min(0).max(1) }).refine((value) => !!value.issueName || !!value.customIssue, "Choose a known issue or provide a custom issue"),
    execute: async (actor, input, db) => {
      if (actor.role !== Role.RESIDENT) throw new Error("Only residents can submit complaints");
      const category = await db.issueCategory.findFirst({ where: { societyId: actor.societyId, name: { equals: input.category, mode: "insensitive" } } });
      const issue = input.issueName && category ? await db.issueKnowledgeBase.findFirst({ where: { societyId: actor.societyId, categoryId: category.id, name: { equals: input.issueName, mode: "insensitive" }, active: true }, include: { department: true } }) : null;
      const department = issue?.department ?? await db.department.findFirst({ where: { societyId: actor.societyId, name: { equals: input.department, mode: "insensitive" } } });
      if (!category || (input.issueName && !issue)) throw new Error("The suggested category or issue is not in the active catalogue");
      if (!department) throw new Error("The suggested department is not in this society's directory");
      const resident = await db.user.findFirst({ where: { id: actor.id, societyId: actor.societyId, role: Role.RESIDENT }, select: { id: true, flatId: true } });
      if (!resident?.flatId) throw new Error("Your profile needs a verified flat before a complaint can be submitted");
      return { categoryId: category.id, issueId: issue?.id ?? null, customIssue: issue ? null : input.customIssue, flatId: resident.flatId, priority: input.priority, departmentId: department.id, description: input.description, summary: input.summary, safetyConcern: input.safetyConcern, confidence: input.confidence };
    },
  },
  {
    name: "admin_get_dashboard", description: "Retrieve real society complaint statistics for the authenticated administrator.", roles: roleGroup.admin,
    parameters: object({}, []), input: empty,
    execute: async (actor, _input, db) => {
      const [total, groups, urgentOpen] = await Promise.all([
        db.ticket.count({ where: { societyId: actor.societyId } }),
        db.ticket.groupBy({ by: ["status"], where: { societyId: actor.societyId }, _count: { _all: true } }),
        db.ticket.count({ where: { societyId: actor.societyId, priority: Priority.URGENT, status: { not: TicketStatus.RESOLVED } } }),
      ]);
      return { total, urgentOpen, counts: Object.fromEntries(groups.map((group) => [group.status, group._count._all])) };
    },
  },
  {
    name: "admin_search_tickets", description: "Search society complaints by terms and optional status. Returns records visible to this administrator's society.", roles: roleGroup.admin,
    parameters: object({ query: str, status: nullableStr }, ["query", "status"]), input: z.object({ query: z.string().max(100), status: z.string().max(32).nullable() }),
    execute: async (actor, input, db) => db.ticket.findMany({ where: { societyId: actor.societyId, ...(input.status && Object.values(TicketStatus).includes(input.status as TicketStatus) ? { status: input.status as TicketStatus } : {}), ...(input.query ? { OR: [{ ticketNumber: { contains: input.query, mode: "insensitive" } }, { description: { contains: input.query, mode: "insensitive" } }, { resident: { name: { contains: input.query, mode: "insensitive" } } }] } : {}) }, select: { ticketNumber: true, status: true, priority: true, summary: true, description: true, category: { select: { name: true } }, resident: { select: { name: true } }, flat: { select: { number: true, floor: { select: { building: { select: { name: true } } } } } }, updatedAt: true }, orderBy: { updatedAt: "desc" }, take: 25 }),
  },
  {
    name: "admin_department_workload", description: "Show current open complaint counts grouped by responsible department.", roles: roleGroup.admin,
    parameters: object({}, []), input: empty,
    execute: async (actor, _input, db) => {
      const departments = await db.department.findMany({ where: { societyId: actor.societyId }, select: { id: true, name: true } });
      const counts = await db.ticket.groupBy({ by: ["departmentId"], where: { societyId: actor.societyId, status: { not: TicketStatus.RESOLVED } }, _count: { _all: true } });
      return departments.map((department) => ({ department: department.name, openComplaints: counts.find((count) => count.departmentId === department.id)?._count._all ?? 0 }));
    },
  },
  {
    name: "admin_list_authorities", description: "List real authority team members in the administrator's society so the administrator can choose an assignee by name.", roles: roleGroup.admin,
    parameters: object({}, []), input: empty,
    execute: async (actor, _input, db) => db.user.findMany({ where: { societyId: actor.societyId, role: Role.AUTHORITY }, select: { name: true, department: { select: { name: true } } }, orderBy: { name: "asc" } }),
  },
  {
    name: "admin_assign_authority", description: "Prepare a manual authority assignment. The administrator must confirm the action in the app before it is applied.", roles: roleGroup.admin, requiresConfirmation: true,
    parameters: object({ ticketNumber: str, authorityName: str, comment: str }, ["ticketNumber", "authorityName", "comment"]), input: z.object({ ticketNumber: text(32), authorityName: text(100), comment: z.string().max(500) }),
    execute: async (actor, input, db) => {
      const ticket = await db.ticket.findFirst({ where: { ticketNumber: input.ticketNumber, societyId: actor.societyId }, select: { id: true, ticketNumber: true } });
      const authority = await db.user.findFirst({ where: { societyId: actor.societyId, role: Role.AUTHORITY, name: { equals: input.authorityName, mode: "insensitive" } }, select: { id: true, name: true } });
      if (!ticket || !authority) throw new Error("Ticket or authority was not found in this society");
      return { ticketId: ticket.id, ticketNumber: ticket.ticketNumber, authorityId: authority.id, authorityName: authority.name, comment: input.comment };
    },
  },
  {
    name: "admin_update_ticket", description: "Prepare a ticket status or priority change. The administrator must confirm the action before it is applied.", roles: roleGroup.admin, requiresConfirmation: true,
    parameters: object({ ticketNumber: str, status: nullableStr, priority: nullableStr, comment: str }, ["ticketNumber", "status", "priority", "comment"]), input: z.object({ ticketNumber: text(32), status: z.nativeEnum(TicketStatus).nullable(), priority: z.nativeEnum(Priority).nullable(), comment: z.string().max(500) }).refine((value) => value.status !== null || value.priority !== null, "Set a status or priority"),
    execute: async (actor, input, db) => {
      const ticket = await db.ticket.findFirst({ where: { ticketNumber: input.ticketNumber, societyId: actor.societyId }, select: { id: true, ticketNumber: true } });
      if (!ticket) throw new Error("Complaint not found in this society");
      return { ticketId: ticket.id, ticketNumber: ticket.ticketNumber, status: input.status, priority: input.priority, comment: input.comment };
    },
  },
  {
    name: "authority_get_assigned_tasks", description: "Retrieve active tasks assigned to the authenticated authority.", roles: roleGroup.authority,
    parameters: object({}, []), input: empty,
    execute: async (actor, _input, db) => db.ticket.findMany({ where: { societyId: actor.societyId, assignments: { some: { authorityId: actor.id, endedAt: null } }, status: { not: TicketStatus.RESOLVED } }, select: { status: true, summary: true, description: true, category: { select: { name: true } }, flat: { select: { number: true, floor: { select: { building: { select: { name: true } } } } } }, updatedAt: true }, orderBy: [{ priority: "desc" }, { updatedAt: "desc" }], take: 30 }),
  },
  {
    name: "authority_get_task_details", description: "Retrieve details and history for a task currently assigned to the authenticated authority.", roles: roleGroup.authority,
    parameters: object({ ticketNumber: str }, ["ticketNumber"]), input: z.object({ ticketNumber: text(32) }),
    execute: async (actor, input, db) => db.ticket.findFirst({
      where: { ticketNumber: input.ticketNumber, societyId: actor.societyId, assignments: { some: { authorityId: actor.id, endedAt: null } } },
      select: {
        status: true, description: true, summary: true,
        category: { select: { name: true } }, resident: { select: { name: true } },
        flat: { select: { number: true, floor: { select: { number: true, building: { select: { name: true } } } } } },
        updates: { orderBy: { createdAt: "asc" }, select: { status: true, comment: true, createdAt: true } },
      },
    }),
  },
  {
    name: "authority_submit_progress_update", description: "Prepare a progress note for an assigned task. The authority must confirm before it is saved.", roles: roleGroup.authority, requiresConfirmation: true,
    parameters: object({ ticketNumber: str, comment: str, status: nullableStr }, ["ticketNumber", "comment", "status"]), input: z.object({ ticketNumber: text(32), comment: z.string().min(2).max(1000), status: z.enum([TicketStatus.IN_PROGRESS, TicketStatus.REOPENED]).nullable() }),
    execute: async (actor, input, db) => {
      const ticket = await db.ticket.findFirst({ where: { ticketNumber: input.ticketNumber, societyId: actor.societyId, assignments: { some: { authorityId: actor.id, endedAt: null } } }, select: { id: true, ticketNumber: true } });
      if (!ticket) throw new Error("This task is not actively assigned to you");
      return { ticketId: ticket.id, ticketNumber: ticket.ticketNumber, comment: input.comment, status: input.status };
    },
  },
];

const registry = new Map(definitions.map((definition) => [definition.name, definition]));

export function isConfirmationTool(name: string): boolean {
  return registry.get(name)?.requiresConfirmation === true;
}

export type SarvamTool = { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown>; strict: true } };

export function sarvamToolsForRole(role: Role): SarvamTool[] {
  const allowed = new Set(toolsForRole(role));
  return definitions.filter((definition) => allowed.has(definition.name)).map((definition) => ({
    type: "function" as const, function: { name: definition.name, description: definition.description, parameters: definition.parameters, strict: true },
  }));
}

function jsonSafe(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

export async function executeReadTool(actor: SessionUser, name: string, rawArguments: string, callId: string) {
  const definition = registry.get(name);
  if (!definition || definition.requiresConfirmation || !definition.roles.includes(actor.role) || !toolsForRole(actor.role).includes(name)) throw new Error("This AI action is not allowed for your role");
  let raw: unknown;
  try { raw = JSON.parse(rawArguments); } catch { throw new Error("The AI provided invalid tool arguments"); }
  const input = definition.input.parse(raw);
  const existing = await prisma.aIActionLog.findFirst({ where: { actorId: actor.id, idempotencyKey: callId } });
  if (existing) return existing.result ?? { status: existing.status };
  const result = await definition.execute(actor, input, prisma);
  const safeResult = jsonSafe(result);
  try {
    await prisma.aIActionLog.create({ data: { societyId: actor.societyId, actorId: actor.id, toolName: name, status: "SUCCEEDED", arguments: jsonSafe(input), result: safeResult, idempotencyKey: callId, finishedAt: new Date() } });
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
  }
  return result;
}

export async function prepareConfirmedTool(actor: SessionUser, name: string, rawArguments: string, callId: string, conversationId: string) {
  const definition = registry.get(name);
  if (!definition?.requiresConfirmation || !definition.roles.includes(actor.role) || !toolsForRole(actor.role).includes(name)) throw new Error("This AI action is not allowed for your role");
  let raw: unknown;
  try { raw = JSON.parse(rawArguments); } catch { throw new Error("The AI provided invalid tool arguments"); }
  const input = definition.input.parse(raw);
  const existing = await prisma.aIActionLog.findFirst({ where: { actorId: actor.id, idempotencyKey: callId } });
  if (existing) return { pendingAction: existing.id, toolName: existing.toolName, status: existing.status, arguments: existing.arguments };
  const preview = await definition.execute(actor, input, prisma);
  const log = await prisma.aIActionLog.create({ data: { societyId: actor.societyId, actorId: actor.id, conversationId, ticketId: "ticketId" in (preview as object) ? String((preview as { ticketId: unknown }).ticketId) : undefined, toolName: name, status: "AWAITING_CONFIRMATION", arguments: jsonSafe(input), result: jsonSafe(preview), idempotencyKey: callId } });
  return { pendingAction: log.id, toolName: name, status: log.status, preview };
}

export async function confirmPreparedAction(actor: SessionUser, actionId: string) {
  return prisma.$transaction(async (tx) => {
    const action = await tx.aIActionLog.findFirst({ where: { id: actionId, actorId: actor.id, societyId: actor.societyId } });
    if (!action) throw new Error("Confirmation action not found");
    if (action.status === "SUCCEEDED") return action.result;
    if (action.status !== "AWAITING_CONFIRMATION") throw new Error("This action is no longer awaiting confirmation");
    const definition = registry.get(action.toolName);
    if (!definition?.requiresConfirmation || !definition.roles.includes(actor.role)) throw new Error("This action is not allowed for your role");
    const input = definition.input.parse(action.arguments);
    const preview = await definition.execute(actor, input, tx);
    const conversation = action.conversationId ? await tx.conversation.findUnique({ where: { id: action.conversationId }, select: { language: true } }) : null;
    let result: unknown;
    if (action.toolName === "submit_complaint") {
      result = await createConfirmedComplaint(actor, preview, tx, conversation?.language ?? ConversationLanguage.ENGLISH);
    } else if (action.toolName === "admin_assign_authority") {
      result = await assignAuthority(actor, input, tx);
    } else if (action.toolName === "admin_update_ticket") {
      result = await updateTicket(actor, input, tx);
    } else if (action.toolName === "authority_submit_progress_update") {
      result = await submitAuthorityUpdate(actor, input, tx);
    } else throw new Error("This action handler is unavailable");
    const safeResult = jsonSafe(result);
    await tx.aIActionLog.update({ where: { id: action.id }, data: { status: "SUCCEEDED", result: safeResult, finishedAt: new Date(), ticketId: "ticketId" in (result as object) ? String((result as { ticketId: unknown }).ticketId) : action.ticketId } });
    return result;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

async function createConfirmedComplaint(actor: SessionUser, input: any, tx: Prisma.TransactionClient, language: ConversationLanguage) {
  if (actor.role !== Role.RESIDENT) throw new Error("Only residents can submit complaints");
  const nowYear = new Date().getUTCFullYear();
  const resident = await tx.user.findFirst({ where: { id: actor.id, societyId: actor.societyId, role: Role.RESIDENT }, select: { id: true, flatId: true } });
  if (!resident?.flatId) throw new Error("Your verified profile needs a flat before complaint submission");
  const category = await tx.issueCategory.findFirst({ where: { id: input.categoryId, societyId: actor.societyId } });
  if (!category) throw new Error("The complaint category is no longer available");
  const issue = input.issueId ? await tx.issueKnowledgeBase.findFirst({ where: { id: input.issueId, societyId: actor.societyId, categoryId: category.id, active: true }, include: { department: true } }) : null;
  if (input.issueId && !issue) throw new Error("The complaint issue is no longer available");
  const department = issue?.department ?? await tx.department.findFirst({ where: { id: input.departmentId, societyId: actor.societyId } });
  if (!department) throw new Error("The maintenance department is no longer available");
  const counter = await tx.ticketCounter.upsert({ where: { societyId_year: { societyId: actor.societyId, year: nowYear } }, create: { societyId: actor.societyId, year: nowYear, value: 1 }, update: { value: { increment: 1 } } });
  const ticket = await tx.ticket.create({ data: {
    ticketNumber: `NIV-${nowYear}-${String(counter.value).padStart(4, "0")}`, societyId: actor.societyId, residentId: resident.id, flatId: resident.flatId,
    categoryId: category.id, issueId: issue?.id, customIssue: issue ? undefined : input.customIssue ?? undefined,
    description: input.description, summary: input.summary, priority: input.priority, departmentId: input.departmentId,
    status: TicketStatus.SUBMITTED, updates: { create: { actorId: actor.id, status: TicketStatus.SUBMITTED, comment: "Complaint submitted through Nivas AI assistant" } },
  } });
  await tx.aIAnalysis.create({ data: { ticketId: ticket.id, input: input.description, category: category.name, issueName: issue?.name ?? input.customIssue ?? null, priority: input.priority, department: department.name, summary: input.summary, safetyConcern: input.safetyConcern, confidence: input.confidence, provider: "sarvam-chat", isFallback: false, language } });
  return { ticketId: ticket.id, ticketNumber: ticket.ticketNumber, status: ticket.status, confirmed: true };
}

async function assignAuthority(actor: SessionUser, input: any, tx: Prisma.TransactionClient) {
  const authority = await tx.user.findFirst({ where: { name: { equals: input.authorityName, mode: "insensitive" }, societyId: actor.societyId, role: Role.AUTHORITY } });
  const ticket = await tx.ticket.findFirst({ where: { ticketNumber: input.ticketNumber, societyId: actor.societyId } });
  if (!authority || !ticket) throw new Error("Ticket or authority is no longer available");
  await tx.ticketAssignment.updateMany({ where: { ticketId: ticket.id, endedAt: null }, data: { endedAt: new Date() } });
  await tx.ticketAssignment.create({ data: { ticketId: ticket.id, authorityId: authority.id, assignedBy: actor.id } });
  await tx.ticket.update({ where: { id: ticket.id }, data: { status: TicketStatus.ASSIGNED, departmentId: authority.departmentId } });
  await tx.ticketUpdate.create({ data: { ticketId: ticket.id, actorId: actor.id, status: TicketStatus.ASSIGNED, comment: input.comment || `Assigned to ${authority.name} by administrator` } });
  await tx.appNotification.create({ data: { societyId: actor.societyId, userId: authority.id, ticketId: ticket.id, type: "ASSIGNED", title: "New maintenance task", body: `${ticket.ticketNumber} has been assigned to you.`, link: `/tickets/${ticket.id}` } });
  return { ticketId: ticket.id, ticketNumber: ticket.ticketNumber, authority: authority.name, assigned: true };
}

async function updateTicket(actor: SessionUser, input: any, tx: Prisma.TransactionClient) {
  const ticket = await tx.ticket.findFirst({ where: { ticketNumber: input.ticketNumber, societyId: actor.societyId } });
  if (!ticket) throw new Error("Complaint is no longer available");
  await tx.ticket.update({ where: { id: ticket.id }, data: { status: input.status ?? undefined, priority: input.priority ?? undefined } });
  await tx.ticketUpdate.create({ data: { ticketId: ticket.id, actorId: actor.id, status: input.status ?? undefined, comment: input.comment || "Updated by administrator assistant" } });
  return { ticketNumber: ticket.ticketNumber, updated: true, status: input.status ?? ticket.status, priority: input.priority ?? ticket.priority };
}

async function submitAuthorityUpdate(actor: SessionUser, input: any, tx: Prisma.TransactionClient) {
  const ticket = await tx.ticket.findFirst({ where: { ticketNumber: input.ticketNumber, societyId: actor.societyId, assignments: { some: { authorityId: actor.id, endedAt: null } } } });
  if (!ticket) throw new Error("Task is no longer actively assigned to you");
  await tx.ticketUpdate.create({ data: { ticketId: ticket.id, actorId: actor.id, status: input.status ?? undefined, comment: input.comment } });
  if (input.status) await tx.ticket.update({ where: { id: ticket.id }, data: { status: input.status } });
  await tx.appNotification.create({ data: { societyId: actor.societyId, userId: ticket.residentId, ticketId: ticket.id, type: "STATUS_UPDATE", title: "Complaint progress updated", body: `${ticket.ticketNumber} received a new progress update.`, link: `/tickets/${ticket.id}` } });
  return { ticketNumber: ticket.ticketNumber, saved: true, status: input.status ?? ticket.status };
}
