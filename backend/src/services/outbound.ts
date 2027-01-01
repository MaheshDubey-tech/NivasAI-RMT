import { Priority, Role, TicketStatus } from "@prisma/client";
import { prisma } from "../lib/prisma";

export type OutboundMode =
  | "outbound_service_dispatch"
  | "outbound_resident_update"
  | "outbound_service_confirmation";

export type OutboundProvider = {
  index: number;
  authorityId: string;
  name: string;
  phone: string;
  available?: boolean;
  eta?: string;
  notes?: string;
};

export type TicketDispatchState = {
  ticketId: string;
  ticketNumber: string;
  societyId: string;
  residentId: string;
  residentName: string;
  residentPhone: string | null;
  department: string;
  category: string;
  issue: string;
  location: string;
  priority: Priority;
  description: string;
  summary: string;
  providers: OutboundProvider[];
  currentProviderIndex: number;
  stage: "awaiting_provider" | "awaiting_resident_slot" | "awaiting_provider_confirmation" | "completed";
  bookedProviderIndex?: number;
  bookedEta?: string;
  createdAt: number;
  updatedAt: number;
};

export type OutboundDispatchContext = {
  mode: OutboundMode;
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
  attemptNumber?: number;
  totalProviders?: number;
  outcome?: "booked" | "none_available";
  availabilitySummary?: string;
  selectedSlot?: string;
  createdAt: number;
};

const DISPATCH_TTL_MS = 60 * 60 * 1000;
const pendingDispatches = new Map<string, OutboundDispatchContext>();
const ticketStates = new Map<string, TicketDispatchState>();

const DEFAULT_FALLBACK_PROVIDER_2_PHONE = "+919270127664";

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
  for (const [ticketId, state] of ticketStates) {
    if (now - state.updatedAt > DISPATCH_TTL_MS) ticketStates.delete(ticketId);
  }
}

export function clearPendingDispatch(phone: string) {
  const normalized = normalizePhoneE164(phone);
  if (normalized) pendingDispatches.delete(normalized);
}

export function getTicketDispatchState(ticketId: string) {
  pruneExpired();
  return ticketStates.get(ticketId) ?? null;
}

function formatAvailabilitySummary(providers: OutboundProvider[]) {
  const parts = providers.map((p) => {
    const slot = p.eta?.trim() || p.notes?.trim() || "no time mentioned";
    return `${p.name} is available at ${slot}`;
  });
  return parts.join("; ");
}

function sanitizeSarvamKey(raw: string) {
  return raw.trim().replace(/^Bearer\s+/i, "").replace(/^["']|["']$/g, "");
}

async function placeSarvamOutboundCall(toPhone: string, meta: { ticketId: string; mode: OutboundMode; label: string }) {
  const status = outboundEnvStatus();
  if (!status.configured) {
    console.info("Sarvam outbound skipped: missing env vars", { ...meta, missing: status.missing });
    return { triggered: false, reason: "outbound_not_configured", missing: status.missing };
  }
  const apiKey = sanitizeSarvamKey(process.env.SARVAM_OUTBOUND_API_KEY!);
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
        user_phone_number: toPhone,
      },
    }),
  });
  const text = await response.text();
  if (!response.ok) {
    console.error("Sarvam outbound call failed", { ...meta, status: response.status, keyLength: apiKey.length, keyPrefix: apiKey.slice(0, 4), body: text.slice(0, 300) });
    return { triggered: false, reason: "sarvam_error", status: response.status };
  }
  console.info("Sarvam outbound call triggered", { ...meta, phoneSuffix: toPhone.slice(-4), body: text.slice(0, 200) });
  return { triggered: true };
}

function buildContextFromState(
  state: TicketDispatchState,
  mode: OutboundMode,
  targetPhone: string,
  provider: OutboundProvider,
  extra?: Partial<Pick<OutboundDispatchContext, "outcome" | "availabilitySummary" | "selectedSlot">>,
): OutboundDispatchContext {
  return {
    mode,
    ticketId: state.ticketId,
    ticketNumber: state.ticketNumber,
    societyId: state.societyId,
    authorityId: provider.authorityId,
    technicianName: provider.name,
    technicianPhone: targetPhone,
    department: state.department,
    category: state.category,
    issue: state.issue,
    location: state.location,
    priority: state.priority,
    description: state.description,
    summary: state.summary,
    residentName: state.residentName,
    attemptNumber: provider.index + 1,
    totalProviders: state.providers.length,
    ...extra,
    createdAt: Date.now(),
  };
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
        mode: "outbound_service_dispatch",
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
        attemptNumber: 1,
        totalProviders: 2,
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
    mode: "outbound_service_dispatch",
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
    attemptNumber: 1,
    totalProviders: 1,
    createdAt: Date.now(),
  };
}

export async function triggerServiceOutboundCall(ticketId: string, options?: { authorityId?: string; reason?: string }) {
  try {
    const ticket = await prisma.ticket.findUnique({
      where: { id: ticketId },
      include: {
        resident: { select: { id: true, name: true, phone: true } },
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

    const adminActor = await prisma.user.findFirst({ where: { societyId: ticket.societyId, role: Role.ADMIN }, select: { id: true } });
    const fallbackActorId = ticket.assignments[0]?.authority.id ?? adminActor?.id ?? ticket.residentId;

    const testPhoneRaw = process.env.SARVAM_TEST_DISPATCH_PHONE?.trim() || "";
    const testPhone = testPhoneRaw ? normalizePhoneE164(testPhoneRaw) : null;
    const testName = process.env.SARVAM_TEST_DISPATCH_NAME?.trim() || "Rohit";

    const testPhone2Raw = process.env.SARVAM_TEST_DISPATCH_PHONE_2?.trim() || (testPhone ? DEFAULT_FALLBACK_PROVIDER_2_PHONE : "");
    const testPhone2 = testPhone2Raw ? normalizePhoneE164(testPhone2Raw) : null;
    const testName2 = process.env.SARVAM_TEST_DISPATCH_NAME_2?.trim() || "Backup Technician";

    const providers: OutboundProvider[] = [];
    const seenPhones = new Set<string>();
    const addProvider = (authorityId: string, name: string, rawPhone: string | null | undefined) => {
      if (!rawPhone) return;
      const phone = normalizePhoneE164(rawPhone);
      if (!phone || seenPhones.has(phone)) return;
      seenPhones.add(phone);
      providers.push({ index: providers.length, authorityId, name, phone });
    };

    if (testPhone) {
      addProvider(fallbackActorId, testName, testPhone);
      if (testPhone2) addProvider(fallbackActorId, testName2, testPhone2);
    } else {
      if (options?.authorityId) {
        const explicit = await prisma.user.findFirst({
          where: { id: options.authorityId, societyId: ticket.societyId, role: Role.AUTHORITY },
          select: { id: true, name: true, phone: true },
        });
        if (explicit) addProvider(explicit.id, explicit.name, explicit.phone);
      }
      for (const assignment of ticket.assignments) {
        addProvider(assignment.authority.id, assignment.authority.name, assignment.authority.phone);
      }
      if (ticket.departmentId) {
        const deptAuthorities = await prisma.user.findMany({
          where: { societyId: ticket.societyId, role: Role.AUTHORITY, departmentId: ticket.departmentId, phone: { not: null } },
          orderBy: { createdAt: "asc" },
          select: { id: true, name: true, phone: true },
        });
        for (const auth of deptAuthorities) addProvider(auth.id, auth.name, auth.phone);
      }
    }

    if (providers.length === 0) {
      console.info("Sarvam outbound skipped: no service staff phone number", { ticketId: ticket.id, departmentId: ticket.departmentId });
      return { triggered: false, reason: "no_authority_phone" };
    }

    const residentPhone = ticket.resident.phone ? normalizePhoneE164(ticket.resident.phone) : null;
    const state: TicketDispatchState = {
      ticketId: ticket.id,
      ticketNumber: ticket.ticketNumber,
      societyId: ticket.societyId,
      residentId: ticket.resident.id,
      residentName: ticket.resident.name,
      residentPhone,
      department: ticket.department?.name ?? "Maintenance",
      category: ticket.category.name,
      issue: ticket.issue?.name ?? ticket.customIssue ?? ticket.category.name,
      location: `${ticket.flat.floor.building.name}, Floor ${ticket.flat.floor.number}, Flat ${ticket.flat.number}`,
      priority: ticket.priority,
      description: ticket.description,
      summary: ticket.summary ?? ticket.description.slice(0, 200),
      providers,
      currentProviderIndex: 0,
      stage: "awaiting_provider",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    pruneExpired();
    ticketStates.set(ticket.id, state);
    const first = providers[0];
    pendingDispatches.set(first.phone, buildContextFromState(state, "outbound_service_dispatch", first.phone, first));

    return await placeSarvamOutboundCall(first.phone, {
      ticketId: ticket.id,
      mode: "outbound_service_dispatch",
      label: `${first.name} (1/${providers.length})`,
    });
  } catch (error) {
    console.error("Sarvam outbound call exception", { ticketId, error: error instanceof Error ? error.message : "unknown error" });
    return { triggered: false, reason: "exception" };
  }
}

export async function advanceDispatchAfterProviderResponse(
  ticketId: string,
  phone: string,
  accepted: boolean,
  eta?: string,
  notes?: string,
): Promise<{ nextAction: string; message: string }> {
  const state = getTicketDispatchState(ticketId);
  if (!state) return { nextAction: "done", message: "Dispatch update recorded." };

  const normalized = normalizePhoneE164(phone);
  const current = state.providers[state.currentProviderIndex]
    ?? (normalized ? state.providers.find((p) => p.phone === normalized) : undefined)
    ?? state.providers[0];

  if (!current) return { nextAction: "done", message: "Dispatch update recorded." };

  // Handle final confirmation call to chosen provider after resident approved a later slot.
  if (state.stage === "awaiting_provider_confirmation") {
    state.stage = "completed";
    state.updatedAt = Date.now();
    if (normalized) pendingDispatches.delete(normalized);
    return { nextAction: "completed", message: `Final confirmation from ${current.name} recorded.` };
  }

  // Record this provider's response.
  current.available = accepted;
  current.eta = eta?.trim() || current.eta;
  current.notes = notes?.trim() || current.notes;
  state.updatedAt = Date.now();
  if (normalized) pendingDispatches.delete(normalized);

  if (accepted) {
    state.stage = "completed";
    state.bookedProviderIndex = current.index;
    state.bookedEta = current.eta;
    if (state.residentPhone) {
      pendingDispatches.set(
        state.residentPhone,
        buildContextFromState(state, "outbound_resident_update", state.residentPhone, current, {
          outcome: "booked",
          availabilitySummary: current.eta ? `${current.name} is available around ${current.eta}` : `${current.name} is available now`,
        }),
      );
      void placeSarvamOutboundCall(state.residentPhone, {
        ticketId: state.ticketId,
        mode: "outbound_resident_update",
        label: `resident_booked_${current.name}`,
      });
    }
    return {
      nextAction: state.residentPhone ? "calling_resident_booked" : "booked_no_resident_phone",
      message: `${current.name} confirmed. ${state.residentPhone ? "Calling resident back with confirmation." : "Update saved."}`,
    };
  }

  // Provider NOT available -> try next provider if any.
  const nextIndex = current.index + 1;
  if (nextIndex < state.providers.length) {
    const nextProvider = state.providers[nextIndex];
    state.currentProviderIndex = nextIndex;
    state.stage = "awaiting_provider";
    pendingDispatches.set(
      nextProvider.phone,
      buildContextFromState(state, "outbound_service_dispatch", nextProvider.phone, nextProvider),
    );
    void placeSarvamOutboundCall(nextProvider.phone, {
      ticketId: state.ticketId,
      mode: "outbound_service_dispatch",
      label: `${nextProvider.name} (${nextIndex + 1}/${state.providers.length})`,
    });
    return {
      nextAction: "calling_next_provider",
      message: `${current.name} is unavailable. Calling ${nextProvider.name} next.`,
    };
  }

  // All providers unavailable -> call resident back with their next available times.
  state.stage = "awaiting_resident_slot";
  const summary = formatAvailabilitySummary(state.providers);
  if (state.residentPhone) {
    pendingDispatches.set(
      state.residentPhone,
      buildContextFromState(state, "outbound_resident_update", state.residentPhone, state.providers[0], {
        outcome: "none_available",
        availabilitySummary: summary,
      }),
    );
    void placeSarvamOutboundCall(state.residentPhone, {
      ticketId: state.ticketId,
      mode: "outbound_resident_update",
      label: "resident_availability_options",
    });
  }
  return {
    nextAction: state.residentPhone ? "calling_resident_options" : "all_unavailable_no_resident_phone",
    message: `No providers available right now. ${state.residentPhone ? "Calling resident back with available timings." : "Availability saved."}`,
  };
}

export async function confirmResidentSelectedSlot(
  ticketId: string,
  residentPhone: string,
  acceptedSlot: boolean,
  preferredProvider?: string,
  selectedSlot?: string,
  notes?: string,
): Promise<{ nextAction: string; message: string; providerName?: string }> {
  const state = getTicketDispatchState(ticketId);
  if (!state) return { nextAction: "done", message: "No active dispatch state found." };

  const normalizedResident = normalizePhoneE164(residentPhone);
  if (normalizedResident) pendingDispatches.delete(normalizedResident);

  if (!acceptedSlot) {
    state.stage = "completed";
    state.updatedAt = Date.now();
    return { nextAction: "declined", message: "Resident declined the proposed timings." };
  }

  const wanted = preferredProvider?.toLowerCase().trim() ?? "";
  const chosen = (wanted ? state.providers.find((p) => p.name.toLowerCase().includes(wanted)) : undefined)
    ?? state.providers.find((p) => Boolean(p.eta))
    ?? state.providers[0];

  const finalSlot = selectedSlot?.trim() || chosen.eta || notes?.trim() || "the agreed time";
  state.stage = "awaiting_provider_confirmation";
  state.bookedProviderIndex = chosen.index;
  state.bookedEta = finalSlot;
  state.updatedAt = Date.now();

  pendingDispatches.set(
    chosen.phone,
    buildContextFromState(state, "outbound_service_confirmation", chosen.phone, chosen, {
      selectedSlot: finalSlot,
      availabilitySummary: `Resident approved ${finalSlot}`,
    }),
  );
  void placeSarvamOutboundCall(chosen.phone, {
    ticketId: state.ticketId,
    mode: "outbound_service_confirmation",
    label: `confirm_${chosen.name}`,
  });

  return {
    nextAction: "calling_provider_confirmation",
    providerName: chosen.name,
    message: `Calling ${chosen.name} back to confirm the booking for ${finalSlot}.`,
  };
}
