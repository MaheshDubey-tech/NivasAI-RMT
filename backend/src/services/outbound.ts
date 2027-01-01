import { Priority, Role, TicketStatus } from "@prisma/client";
import { prisma } from "../lib/prisma";

export type OutboundDispatchContext = {
  ticketId: string;
  ticketNumber: string;
  societyId: string;
  authorityId: string;
  technicianName: string;
  technicianPhone: string;
  department: string;
  category: string;
  issue: string;
  location: string;
  priority: Priority;
  description: string;
  summary: string;
  residentName: string;
  createdAt: number;
};

const DISPATCH_TTL_MS = 30 * 60 * 1000;
const pendingDispatches = new Map<string, OutboundDispatchContext>();

export function normalizePhoneE164(value: string) {
  const digits = value.replace(/\D/g, "");
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 11 && digits.startsWith("0")) return `+91${digits.slice(1)}`;
  if (digits.length === 12 && digits.startsWith("91")) return `+${digits}`;
  if (digits.length >= 11 && digits.length <= 15) return `+${digits}`;
  return null;
}

export function outboundEnvStatus() {
  const required = {
    SARVAM_OUTBOUND_API_KEY: Boolean(process.env.SARVAM_OUTBOUND_API_KEY?.trim()),
    SARVAM_ORG_ID: Boolean(process.env.SARVAM_ORG_ID?.trim()),
    SARVAM_WORKSPACE_ID: Boolean(process.env.SARVAM_WORKSPACE_ID?.trim()),
    SARVAM_OUTBOUND_APP_ID: Boolean(process.env.SARVAM_OUTBOUND_APP_ID?.trim()),
    SARVAM_PLIVO_CONNECTION_ID: Boolean(process.env.SARVAM_PLIVO_CONNECTION_ID?.trim()),
    AGENT_PHONE_NUMBER: Boolean(
      process.env.SARVAM_OUTBOUND_FROM_NUMBER?.trim() ||
      process.env.PLIVO_PHONE_NUMBERS?.split(",")[0]?.trim() ||
      process.env.PLIVO_PHONE_NUMBER?.trim(),
    ),
  };
  const missing = Object.entries(required).filter(([, ok]) => !ok).map(([key]) => key);
  return { configured: missing.length === 0, missing };
}

function pruneExpired() {
  const now = Date.now();
  for (const [phone, entry] of pendingDispatches) {
    if (now - entry.createdAt > DISPATCH_TTL_MS) pendingDispatches.delete(phone);
  }
}

export function clearPendingDispatch(phone: string) {
  const normalized = normalizePhoneE164(phone);
  if (normalized) pendingDispatches.delete(normalized);
}

export async function getOutboundDispatchContext(phone: string): Promise<OutboundDispatchContext | null> {
  pruneExpired();
  const normalized = normalizePhoneE164(phone);
  if (!normalized) return null;

  const cached = pendingDispatches.get(normalized);
  if (cached) return cached;

  // Fallback to DB in case the server restarted while the call was connecting.
  const testPhoneRaw = process.env.SARVAM_TEST_DISPATCH_PHONE?.trim() || "";
  const testPhone = testPhoneRaw ? normalizePhoneE164(testPhoneRaw) : null;
  const testName = process.env.SARVAM_TEST_DISPATCH_NAME?.trim() || "Rohit";

  if (testPhone && normalized === testPhone) {
    const latest = await prisma.ticket.findFirst({
      where: { status: { in: [TicketStatus.SUBMITTED, TicketStatus.UNDER_REVIEW, TicketStatus.ASSIGNED, TicketStatus.REOPENED] } },
      orderBy: { createdAt: "desc" },
      include: {
        resident: { select: { name: true } },
        flat: { include: { floor: { include: { building: true } } } },
        category: true,
        issue: true,
        department: true,
      },
    });
    if (latest) {
      const actor = await prisma.user.findFirst({ where: { societyId: latest.societyId, role: Role.ADMIN }, select: { id: true } });
      return {
        ticketId: latest.id,
        ticketNumber: latest.ticketNumber,
        societyId: latest.societyId,
        authorityId: actor?.id ?? latest.residentId,
        technicianName: testName,
        technicianPhone: normalized,
        department: latest.department?.name ?? "Maintenance",
        category: latest.category.name,
        issue: latest.issue?.name ?? latest.customIssue ?? latest.category.name,
        location: `${latest.flat.floor.building.name}, Floor ${latest.flat.floor.number}, Flat ${latest.flat.number}`,
        priority: latest.priority,
        description: latest.description,
        summary: latest.summary ?? latest.description.slice(0, 200),
        residentName: latest.resident.name,
        createdAt: Date.now(),
      };
    }
  }

  const authorities = await prisma.user.findMany({
    where: { role: Role.AUTHORITY, phone: { not: null } },
    select: { id: true, name: true, phone: true, societyId: true, departmentId: true },
  });
  const authority = authorities.find((item) => item.phone && normalizePhoneE164(item.phone) === normalized);
  if (!authority) return null;

  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const assignment = await prisma.ticketAssignment.findFirst({
    where: {
      authorityId: authority.id,
      endedAt: null,
      assignedAt: { gte: since },
      ticket: { societyId: authority.societyId, status: { in: [TicketStatus.SUBMITTED, TicketStatus.UNDER_REVIEW, TicketStatus.ASSIGNED, TicketStatus.REOPENED] } },
    },
    orderBy: { assignedAt: "desc" },
    include: {
      ticket: {
        include: {
          resident: { select: { name: true } },
          flat: { include: { floor: { include: { building: true } } } },
          category: true,
          issue: true,
          department: true,
        },
      },
    },
  });

  const ticket = assignment?.ticket ?? (authority.departmentId
    ? await prisma.ticket.findFirst({
      where: {
        societyId: authority.societyId,
        departmentId: authority.departmentId,
        createdAt: { gte: since },
        status: { in: [TicketStatus.SUBMITTED, TicketStatus.UNDER_REVIEW, TicketStatus.ASSIGNED, TicketStatus.REOPENED] },
      },
      orderBy: { createdAt: "desc" },
      include: {
        resident: { select: { name: true } },
        flat: { include: { floor: { include: { building: true } } } },
        category: true,
        issue: true,
        department: true,
      },
    })
    : null);

  if (!ticket) return null;

  return {
    ticketId: ticket.id,
    ticketNumber: ticket.ticketNumber,
    societyId: ticket.societyId,
    authorityId: authority.id,
    technicianName: authority.name,
    technicianPhone: normalized,
    department: ticket.department?.name ?? "Maintenance",
    category: ticket.category.name,
    issue: ticket.issue?.name ?? ticket.customIssue ?? ticket.category.name,
    location: `${ticket.flat.floor.building.name}, Floor ${ticket.flat.floor.number}, Flat ${ticket.flat.number}`,
    priority: ticket.priority,
    description: ticket.description,
    summary: ticket.summary ?? ticket.description.slice(0, 200),
    residentName: ticket.resident.name,
    createdAt: Date.now(),
  };
}

export async function triggerServiceOutboundCall(ticketId: string, options?: { authorityId?: string; reason?: string }) {
  try {
    const ticket = await prisma.ticket.findUnique({
      where: { id: ticketId },
      include: {
        resident: { select: { name: true } },
        flat: { include: { floor: { include: { building: true } } } },
        category: true,
        issue: true,
        department: true,
        assignments: {
          where: { endedAt: null },
          include: { authority: { select: { id: true, name: true, phone: true } } },
        },
      },
    });
    if (!ticket) return { triggered: false, reason: "ticket_not_found" };

    const testPhoneRaw = process.env.SARVAM_TEST_DISPATCH_PHONE?.trim() || "";
    const testPhone = testPhoneRaw ? normalizePhoneE164(testPhoneRaw) : null;
    const testName = process.env.SARVAM_TEST_DISPATCH_NAME?.trim() || "Rohit";

    let authority: { id: string; name: string; phone: string | null } | null = null;
    if (options?.authorityId) {
      authority = await prisma.user.findFirst({
        where: { id: options.authorityId, societyId: ticket.societyId, role: Role.AUTHORITY },
        select: { id: true, name: true, phone: true },
      });
    } else if (ticket.assignments[0]?.authority.phone) {
      authority = ticket.assignments[0].authority;
    } else if (ticket.departmentId) {
      authority = await prisma.user.findFirst({
        where: { societyId: ticket.societyId, role: Role.AUTHORITY, departmentId: ticket.departmentId, phone: { not: null } },
        orderBy: { createdAt: "asc" },
        select: { id: true, name: true, phone: true },
      });
    }

    const technicianPhone = testPhone ?? (authority?.phone ? normalizePhoneE164(authority.phone) : null);
    const technicianName = testPhone ? testName : (authority?.name ?? testName);
    const fallbackActorId = authority?.id ?? ticket.assignments[0]?.authority.id ?? (
      await prisma.user.findFirst({ where: { societyId: ticket.societyId, role: Role.ADMIN }, select: { id: true } })
    )?.id ?? ticket.residentId;

    if (!technicianPhone) {
      console.info("Sarvam outbound skipped: no service staff phone number", { ticketId: ticket.id, departmentId: ticket.departmentId });
      return { triggered: false, reason: "no_authority_phone" };
    }

    const context: OutboundDispatchContext = {
      ticketId: ticket.id,
      ticketNumber: ticket.ticketNumber,
      societyId: ticket.societyId,
      authorityId: fallbackActorId,
      technicianName,
      technicianPhone,
      department: ticket.department?.name ?? "Maintenance",
      category: ticket.category.name,
      issue: ticket.issue?.name ?? ticket.customIssue ?? ticket.category.name,
      location: `${ticket.flat.floor.building.name}, Floor ${ticket.flat.floor.number}, Flat ${ticket.flat.number}`,
      priority: ticket.priority,
      description: ticket.description,
      summary: ticket.summary ?? ticket.description.slice(0, 200),
      residentName: ticket.resident.name,
      createdAt: Date.now(),
    };
    pruneExpired();
    pendingDispatches.set(technicianPhone, context);

    const status = outboundEnvStatus();
    if (!status.configured) {
      console.info("Sarvam outbound skipped: missing env vars", { ticketId: ticket.id, missing: status.missing });
      return { triggered: false, reason: "outbound_not_configured", missing: status.missing };
    }

    const apiKey = process.env.SARVAM_OUTBOUND_API_KEY!.trim().replace(/^Bearer\s+/i, "").replace(/^["']|["']$/g, "");
    const orgId = process.env.SARVAM_ORG_ID!.trim();
    const workspaceId = process.env.SARVAM_WORKSPACE_ID!.trim();
    const appId = process.env.SARVAM_OUTBOUND_APP_ID!.trim();
    const appVersion = Number(process.env.SARVAM_OUTBOUND_APP_VERSION?.trim() || "1");
    const connectionId = process.env.SARVAM_PLIVO_CONNECTION_ID!.trim();
    const agentPhoneNumber = (
      process.env.SARVAM_OUTBOUND_FROM_NUMBER?.trim() ||
      process.env.PLIVO_PHONE_NUMBERS?.split(",")[0]?.trim() ||
      process.env.PLIVO_PHONE_NUMBER?.trim() ||
      ""
    );

    const url = `https://apps.sarvam.ai/api/outbounds/v1/orgs/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}/outbounds`;
    const response = await fetch(url, {
      method: "POST",
      headers: { "X-API-Key": apiKey, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        app_config: {
          app_id: appId,
          app_version: Number.isInteger(appVersion) && appVersion > 0 ? appVersion : 1,
          connection_config: {
            connection_id: connectionId,
            agent_phone_number: agentPhoneNumber,
          },
        },
        user_config: {
          user_phone_number: technicianPhone,
        },
      }),
    });
    const text = await response.text();
    if (!response.ok) {
      console.error("Sarvam outbound call failed", { ticketId: ticket.id, status: response.status, keyLength: apiKey.length, keyPrefix: apiKey.slice(0, 4), body: text.slice(0, 300) });
      return { triggered: false, reason: "sarvam_error", status: response.status };
    }
    console.info("Sarvam outbound call triggered", { ticketId: ticket.id, authorityId: fallbackActorId, technicianName, isTestOverride: Boolean(testPhone), reason: options?.reason ?? "new_complaint", body: text.slice(0, 200) });
    return { triggered: true };
  } catch (error) {
    console.error("Sarvam outbound call exception", { ticketId, error: error instanceof Error ? error.message : "unknown error" });
    return { triggered: false, reason: "exception" };
  }
}
