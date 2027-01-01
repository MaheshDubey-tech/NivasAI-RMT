import { Router } from "express";
import multer from "multer";
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ConversationLanguage, Prisma, Priority, Role, TicketStatus } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { allowRoles, requireAuth } from "../middleware/auth";
import { analyzeComplaint } from "../services/ai";
import { triggerServiceOutboundCall } from "../services/outbound";

export const apiRouter = Router();
apiRouter.use(requireAuth);
const admin = [Role.ADMIN];
const userBrief = { id: true, name: true, email: true } as const;
const ticketInclude = {
  resident: { select: userBrief }, flat: { include: { floor: { include: { building: true } } } }, category: true, issue: true,
  department: true, assignments: { where: { endedAt: null }, include: { authority: { select: userBrief } } },
  attachments: true, updates: { orderBy: { createdAt: "desc" as const }, include: { actor: { select: userBrief } } },
};

// Public ticket numbers and internal priority are administrator-only fields.
// Keep the opaque database id for authorized detail/update requests, but never
// expose the human-readable ticket number or priority to residents/authorities.
function visibleTicket<T extends { ticketNumber: string; priority: Priority }>(ticket: T, role: Role) {
  if (role === Role.ADMIN) return ticket;
  const { ticketNumber: _ticketNumber, priority: _priority, ...visible } = ticket;
  return visible;
}

apiRouter.get("/society/structure", async (req, res, next) => {
  try {
    const buildings = await prisma.building.findMany({ where: { societyId: req.user!.societyId }, include: { floors: { orderBy: { number: "asc" }, include: { flats: { orderBy: { number: "asc" } } } } }, orderBy: { name: "asc" } });
    res.json(buildings);
  } catch (e) { next(e); }
});

apiRouter.get("/issues", async (req, res, next) => {
  try {
    const categories = await prisma.issueCategory.findMany({ where: { societyId: req.user!.societyId }, include: { issues: { where: { active: true }, include: { department: true }, orderBy: { name: "asc" } } }, orderBy: { name: "asc" } });
    res.json(categories);
  } catch (e) { next(e); }
});

apiRouter.post("/ai/analyze", async (req, res, next) => {
  try {
    const { description } = z.object({ description: z.string().min(10).max(5000) }).parse(req.body);
    const rows = await prisma.issueKnowledgeBase.findMany({ where: { societyId: req.user!.societyId, active: true }, include: { category: true, department: true } });
    const analysis = await analyzeComplaint(description, rows.map((row) => ({ name: row.name, category: row.category.name, department: row.department.name, description: row.description })));
    if (req.user!.role === Role.ADMIN) return res.json(analysis);
    const { priority: _priority, explanation: _explanation, recommendedNextAction: _recommendedNextAction, relatedTicketIds: _relatedTicketIds, ...residentAnalysis } = analysis;
    res.json(residentAnalysis);
  } catch (e) { next(e); }
});

const uploadRoot = path.resolve(process.env.UPLOAD_DIR ?? "uploads");
fs.mkdirSync(uploadRoot, { recursive: true });
const upload = multer({ storage: multer.diskStorage({ destination: uploadRoot, filename: (_req, file, callback) => callback(null, `${randomUUID()}${path.extname(file.originalname).toLowerCase()}`) }), limits: { fileSize: 5 * 1024 * 1024, files: 4 }, fileFilter: (_req, file, callback) => ["image/jpeg", "image/png", "image/webp"].includes(file.mimetype) ? callback(null, true) : callback(new Error("Only JPG, PNG and WEBP photos are supported")) });
apiRouter.post("/uploads", upload.array("photos", 4), (req, res) => {
  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  res.status(201).json(files.map((file) => ({ fileName: file.originalname, mimeType: file.mimetype, storagePath: `/api/v1/attachments/${path.basename(file.path)}` })));
});

apiRouter.get("/attachments/:fileName", async (req, res, next) => {
  try {
    const fileName = path.basename(req.params.fileName);
    const attachment = await prisma.ticketAttachment.findFirst({ where: { storagePath: `/api/v1/attachments/${fileName}`, ticket: { societyId: req.user!.societyId } }, include: { ticket: { include: { assignments: { where: { endedAt: null } } } } } });
    if (!attachment) return res.status(404).json({ error: "Attachment not found" });
    const ticket = attachment.ticket;
    const canRead = req.user!.role === Role.ADMIN || (req.user!.role === Role.RESIDENT && ticket.residentId === req.user!.id) || (req.user!.role === Role.AUTHORITY && ticket.assignments.some((assignment) => assignment.authorityId === req.user!.id));
    if (!canRead) return res.status(403).json({ error: "You cannot view this attachment" });
    res.setHeader("Cache-Control", "private, no-store");
    res.type(attachment.mimeType).sendFile(path.resolve(uploadRoot, fileName));
  } catch (e) { next(e); }
});

apiRouter.post("/tickets", async (req, res, next) => {
  try {
    if (req.user!.role !== Role.RESIDENT) return res.status(403).json({ error: "Residents submit complaints" });
    const input = z.object({ submissionKey: z.string().uuid().optional(), categoryId: z.string(), issueId: z.string().optional(), customIssue: z.string().max(120).optional(), description: z.string().min(10).max(5000), priority: z.nativeEnum(Priority).optional(), departmentId: z.string().optional(), aiAnalysis: z.record(z.unknown()).optional(), attachments: z.array(z.object({ fileName: z.string(), mimeType: z.string(), storagePath: z.string().startsWith("/api/v1/attachments/") })).max(4).default([]) }).refine((v) => !!v.issueId || !!v.customIssue, "Select an issue or enter a custom issue").parse(req.body);
    if (input.submissionKey) {
      const existingSubmission = await prisma.ticket.findUnique({ where: { submissionKey: input.submissionKey }, include: ticketInclude });
      if (existingSubmission) {
        if (existingSubmission.residentId !== req.user!.id || existingSubmission.societyId !== req.user!.societyId) return res.status(409).json({ error: "Submission key is invalid" });
        return res.status(200).json(visibleTicket(existingSubmission, req.user!.role));
      }
    }
    const resident = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!resident?.flatId) return res.status(400).json({ error: "Your profile needs a flat before submitting a complaint" });
    const category = await prisma.issueCategory.findFirst({ where: { id: input.categoryId, societyId: req.user!.societyId } });
    if (!category) return res.status(400).json({ error: "Invalid category" });
    const issue = input.issueId ? await prisma.issueKnowledgeBase.findFirst({ where: { id: input.issueId, societyId: req.user!.societyId, categoryId: category.id, active: true } }) : null;
    if (input.issueId && !issue) return res.status(400).json({ error: "Invalid issue" });
    if (input.departmentId && !await prisma.department.findFirst({ where: { id: input.departmentId, societyId: req.user!.societyId } })) return res.status(400).json({ error: "Invalid department" });
    const activeIssues = await prisma.issueKnowledgeBase.findMany({ where: { societyId: req.user!.societyId, active: true }, include: { category: true, department: true } });
    const privateAnalysis = req.user!.role === Role.RESIDENT && input.aiAnalysis
      ? await analyzeComplaint(input.description, activeIssues.map((row) => ({ name: row.name, category: row.category.name, department: row.department.name, description: row.description })))
      : input.aiAnalysis;
    const parsedAI = privateAnalysis ? z.object({ category: z.string(), issueName: z.string().nullable(), priority: z.nativeEnum(Priority), department: z.string(), summary: z.string(), safetyConcern: z.boolean(), explanation: z.string(), confidence: z.number().min(0).max(1).default(0.5), missingInformation: z.array(z.string()).default([]), followUpQuestions: z.array(z.string()).default([]), relatedTicketIds: z.array(z.string()).default([]), recommendedNextAction: z.string().default("Review the complaint"), provider: z.string(), isFallback: z.boolean() }).safeParse(privateAnalysis) : null;
    const nowYear = new Date().getUTCFullYear();
    const ticket = await prisma.$transaction(async (tx) => {
      const counter = await tx.ticketCounter.upsert({ where: { societyId_year: { societyId: req.user!.societyId, year: nowYear } }, create: { societyId: req.user!.societyId, year: nowYear, value: 1 }, update: { value: { increment: 1 } } });
      const created = await tx.ticket.create({ data: {
        ticketNumber: `NIV-${nowYear}-${String(counter.value).padStart(4, "0")}`, submissionKey: input.submissionKey, societyId: req.user!.societyId, residentId: resident.id, flatId: resident.flatId!, categoryId: category.id,
        issueId: issue?.id, customIssue: input.customIssue, description: input.description, summary: parsedAI?.success ? parsedAI.data.summary : undefined, priority: req.user!.role === Role.RESIDENT ? (parsedAI?.success ? parsedAI.data.priority : issue?.defaultPriority ?? Priority.MEDIUM) : input.priority ?? issue?.defaultPriority ?? Priority.MEDIUM,
        departmentId: input.departmentId ?? issue?.departmentId, status: TicketStatus.SUBMITTED,
        attachments: { create: input.attachments }, updates: { create: { actorId: resident.id, status: TicketStatus.SUBMITTED, comment: "Complaint submitted" } },
      } });
      if (parsedAI?.success) await tx.aIAnalysis.create({ data: { ticketId: created.id, input: input.description, ...parsedAI.data, language: ConversationLanguage.ENGLISH } });
      return created;
    });
    const created = await prisma.ticket.findUnique({ where: { id: ticket.id }, include: ticketInclude });
    void triggerServiceOutboundCall(ticket.id, { reason: "web_complaint" });
    res.status(201).json(created ? visibleTicket(created, req.user!.role) : null);
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002" && typeof req.body?.submissionKey === "string") {
      const existing = await prisma.ticket.findUnique({ where: { submissionKey: req.body.submissionKey }, include: ticketInclude });
      if (existing && existing.residentId === req.user!.id && existing.societyId === req.user!.societyId) return res.status(200).json(visibleTicket(existing, req.user!.role));
    }
    next(e);
  }
});

apiRouter.get("/tickets/mine", async (req, res, next) => {
  try {
    const tickets = await prisma.ticket.findMany({ where: { societyId: req.user!.societyId, residentId: req.user!.id }, include: ticketInclude, orderBy: { updatedAt: "desc" } });
    res.json(tickets.map((ticket) => visibleTicket(ticket, req.user!.role)));
  } catch (e) { next(e); }
});

apiRouter.get("/tickets/:id", async (req, res, next) => {
  try {
    const ticket = await prisma.ticket.findFirst({ where: { id: req.params.id, societyId: req.user!.societyId }, include: ticketInclude });
    if (!ticket) return res.status(404).json({ error: "Complaint not found" });
    if (req.user!.role === Role.RESIDENT && ticket.residentId !== req.user!.id) return res.status(403).json({ error: "Access denied" });
    if (req.user!.role === Role.AUTHORITY && !ticket.assignments.some((a) => a.authorityId === req.user!.id)) return res.status(403).json({ error: "This complaint is not assigned to you" });
    res.json(visibleTicket(ticket, req.user!.role));
  } catch (e) { next(e); }
});

apiRouter.post("/tickets/:id/updates", async (req, res, next) => {
  try {
    if (req.user!.role !== Role.RESIDENT) return res.status(403).json({ error: "Residents can comment only on their own complaints" });
    const input = z.object({ comment: z.string().trim().min(2).max(1000), reopen: z.boolean().default(false) }).parse(req.body);
    const ticket = await prisma.ticket.findFirst({ where: { id: req.params.id, societyId: req.user!.societyId, residentId: req.user!.id } });
    if (!ticket) return res.status(404).json({ error: "Your complaint was not found" });
    if (input.reopen && (ticket.status !== TicketStatus.RESOLVED || Date.now() - ticket.updatedAt.getTime() > 30 * 24 * 60 * 60 * 1000)) return res.status(409).json({ error: "Only complaints resolved in the last 30 days can be reopened" });
    const result = await prisma.$transaction(async (tx) => {
      const status = input.reopen ? TicketStatus.REOPENED : undefined;
      await tx.ticketUpdate.create({ data: { ticketId: ticket.id, actorId: req.user!.id, status, comment: input.comment } });
      if (status) await tx.ticket.update({ where: { id: ticket.id }, data: { status } });
      const administrators = await tx.user.findMany({ where: { societyId: req.user!.societyId, role: Role.ADMIN }, select: { id: true } });
      if (administrators.length) await tx.appNotification.createMany({ data: administrators.map((adminUser) => ({ societyId: req.user!.societyId, userId: adminUser.id, ticketId: ticket.id, type: status ? "STATUS_UPDATE" as const : "AI_REVIEW" as const, title: status ? "Complaint reopened" : "New resident comment", body: `${ticket.ticketNumber}: ${input.comment.slice(0, 220)}`, link: `/tickets/${ticket.id}` })) });
      return tx.ticket.findUnique({ where: { id: ticket.id }, include: ticketInclude });
    });
    res.json(result ? visibleTicket(result, req.user!.role) : null);
  } catch (error) { next(error); }
});

apiRouter.get("/admin/dashboard", allowRoles(...admin), async (req, res, next) => {
  try {
    const [total, groups, recent] = await Promise.all([
      prisma.ticket.count({ where: { societyId: req.user!.societyId } }),
      prisma.ticket.groupBy({ by: ["status"], where: { societyId: req.user!.societyId }, _count: { _all: true } }),
      prisma.ticket.findMany({ where: { societyId: req.user!.societyId }, include: ticketInclude, orderBy: { createdAt: "desc" }, take: 6 }),
    ]);
    res.json({ total, counts: Object.fromEntries(groups.map((g) => [g.status, g._count._all])), recent });
  } catch (e) { next(e); }
});

apiRouter.get("/admin/tickets", allowRoles(...admin), async (req, res, next) => {
  try {
    const q = z.object({ status: z.nativeEnum(TicketStatus).optional(), priority: z.nativeEnum(Priority).optional(), categoryId: z.string().optional(), departmentId: z.string().optional(), buildingId: z.string().optional(), search: z.string().max(100).optional(), take: z.coerce.number().int().min(1).max(100).default(50), skip: z.coerce.number().int().min(0).default(0) }).parse(req.query);
    const tickets = await prisma.ticket.findMany({ where: { societyId: req.user!.societyId, status: q.status, priority: q.priority, categoryId: q.categoryId, departmentId: q.departmentId, flat: q.buildingId ? { floor: { buildingId: q.buildingId } } : undefined, OR: q.search ? [{ ticketNumber: { contains: q.search, mode: "insensitive" } }, { description: { contains: q.search, mode: "insensitive" } }, { resident: { name: { contains: q.search, mode: "insensitive" } } }] : undefined }, include: ticketInclude, orderBy: { updatedAt: "desc" }, take: q.take, skip: q.skip });
    res.json(tickets);
  } catch (e) { next(e); }
});

apiRouter.patch("/admin/tickets/:id", allowRoles(...admin), async (req, res, next) => {
  try {
    const { status, priority, departmentId, categoryId, issueId, customIssue, comment } = z.object({ status: z.nativeEnum(TicketStatus).optional(), priority: z.nativeEnum(Priority).optional(), departmentId: z.string().optional(), categoryId: z.string().optional(), issueId: z.string().nullable().optional(), customIssue: z.string().max(120).nullable().optional(), comment: z.string().max(1000).optional() }).parse(req.body);
    const existing = await prisma.ticket.findFirst({ where: { id: req.params.id, societyId: req.user!.societyId } });
    if (!existing) return res.status(404).json({ error: "Complaint not found" });
    if (departmentId && !await prisma.department.findFirst({ where: { id: departmentId, societyId: req.user!.societyId } })) return res.status(400).json({ error: "Invalid department" });
    const targetCategoryId = categoryId ?? existing.categoryId;
    const targetIssueId = issueId === undefined ? existing.issueId : issueId;
    const targetCustomIssue = customIssue === undefined ? existing.customIssue : customIssue;
    if (!await prisma.issueCategory.findFirst({ where: { id: targetCategoryId, societyId: req.user!.societyId } })) return res.status(400).json({ error: "Invalid category" });
    if (targetIssueId && !await prisma.issueKnowledgeBase.findFirst({ where: { id: targetIssueId, societyId: req.user!.societyId, categoryId: targetCategoryId } })) return res.status(400).json({ error: "Invalid issue" });
    if (!targetIssueId && !targetCustomIssue?.trim()) return res.status(400).json({ error: "Select an issue or enter a custom issue" });
    await prisma.$transaction(async (tx) => {
      await tx.ticket.update({ where: { id: existing.id }, data: { status, priority, departmentId, categoryId: targetCategoryId, issueId: targetIssueId, customIssue: targetIssueId ? null : targetCustomIssue } });
      if (status || comment || priority || departmentId || categoryId || issueId !== undefined || customIssue !== undefined) await tx.ticketUpdate.create({ data: { ticketId: existing.id, actorId: req.user!.id, status, comment: comment ?? (status ? `Status changed to ${status.replaceAll("_", " ").toLowerCase()}` : "Complaint details updated") } });
    });
    res.json(await prisma.ticket.findUnique({ where: { id: existing.id }, include: ticketInclude }));
  } catch (e) { next(e); }
});

apiRouter.post("/admin/tickets/:id/assign", allowRoles(...admin), async (req, res, next) => {
  try {
    const { authorityId, departmentId } = z.object({ authorityId: z.string(), departmentId: z.string().optional() }).parse(req.body);
    const ticket = await prisma.ticket.findFirst({ where: { id: req.params.id, societyId: req.user!.societyId } });
    const authority = await prisma.user.findFirst({ where: { id: authorityId, societyId: req.user!.societyId, role: Role.AUTHORITY } });
    if (!ticket || !authority) return res.status(404).json({ error: "Complaint or authority not found" });
    await prisma.$transaction(async (tx) => {
      await tx.ticketAssignment.updateMany({ where: { ticketId: ticket.id, endedAt: null }, data: { endedAt: new Date() } });
      await tx.ticketAssignment.create({ data: { ticketId: ticket.id, authorityId, assignedBy: req.user!.id } });
      await tx.ticket.update({ where: { id: ticket.id }, data: { status: TicketStatus.ASSIGNED, departmentId: departmentId ?? authority.departmentId } });
      await tx.ticketUpdate.create({ data: { ticketId: ticket.id, actorId: req.user!.id, status: TicketStatus.ASSIGNED, comment: `Assigned to ${authority.name}` } });
      await tx.appNotification.create({ data: { societyId: req.user!.societyId, userId: authority.id, ticketId: ticket.id, type: "ASSIGNED", title: "New maintenance task", body: "A new complaint has been assigned to you.", link: `/tickets/${ticket.id}` } });
      await tx.appNotification.create({ data: { societyId: req.user!.societyId, userId: ticket.residentId, ticketId: ticket.id, type: "STATUS_UPDATE", title: "Complaint assigned", body: `Your complaint has been assigned to ${authority.name}.`, link: `/tickets/${ticket.id}` } });
    });
    void triggerServiceOutboundCall(ticket.id, { authorityId, reason: "assigned" });
    res.json(await prisma.ticket.findUnique({ where: { id: ticket.id }, include: ticketInclude }));
  } catch (e) { next(e); }
});

apiRouter.get("/admin/people", allowRoles(...admin), async (req, res, next) => {
  try {
    const [users, departments] = await Promise.all([
      prisma.user.findMany({ where: { societyId: req.user!.societyId }, select: { id: true, name: true, email: true, phone: true, role: true, passwordHash: true, department: true, flat: { include: { floor: { include: { building: true } } } } }, orderBy: [{ role: "asc" }, { name: "asc" }] }),
      prisma.department.findMany({ where: { societyId: req.user!.societyId }, orderBy: { name: "asc" } }),
    ]);
    res.json({ users: users.map(({ passwordHash, ...user }) => ({ ...user, hasLogin: Boolean(passwordHash) })), departments });
  } catch (e) { next(e); }
});

apiRouter.post("/admin/people", allowRoles(...admin), async (req, res, next) => {
  try {
    const input = z.object({ name: z.string().min(2).max(100), email: z.string().email(), phone: z.string().regex(/^\+[1-9]\d{7,14}$/).optional(), role: z.enum([Role.RESIDENT, Role.AUTHORITY]), flatId: z.string().optional(), departmentId: z.string().optional() }).parse(req.body);
    if (input.role === Role.RESIDENT && !input.flatId) return res.status(400).json({ error: "Residents need a flat assignment" });
    if (input.role === Role.AUTHORITY && !input.departmentId) return res.status(400).json({ error: "Authorities need a department" });
    if (input.flatId && !await prisma.flat.findFirst({ where: { id: input.flatId, floor: { building: { societyId: req.user!.societyId } } } })) return res.status(400).json({ error: "Select a flat in this society" });
    if (input.departmentId && !await prisma.department.findFirst({ where: { id: input.departmentId, societyId: req.user!.societyId } })) return res.status(400).json({ error: "Select a department in this society" });
    const person = await prisma.user.create({ data: { ...input, email: input.email.toLowerCase(), societyId: req.user!.societyId } });
    res.status(201).json({ id: person.id, name: person.name, email: person.email, phone: person.phone, role: person.role });
  } catch (e) { next(e); }
});

apiRouter.patch("/admin/people/:id/phone", allowRoles(...admin), async (req, res, next) => {
  try {
    const { phone } = z.object({ phone: z.string().regex(/^\+[1-9]\d{7,14}$/) }).parse(req.body);
    const person = await prisma.user.findFirst({ where: { id: req.params.id, societyId: req.user!.societyId, role: { in: [Role.RESIDENT, Role.AUTHORITY] } } });
    if (!person) return res.status(404).json({ error: "Person not found" });
    const duplicate = await prisma.user.findFirst({ where: { id: { not: person.id }, societyId: req.user!.societyId, role: person.role, phone } });
    if (duplicate) return res.status(409).json({ error: `That phone number is already linked to another ${person.role.toLowerCase()} in this society` });
    res.json(await prisma.user.update({ where: { id: person.id }, data: { phone }, select: { id: true, name: true, phone: true } }));
  } catch (e) { next(e); }
});

apiRouter.post("/admin/buildings", allowRoles(...admin), async (req, res, next) => {
  try {
    const input = z.object({ name: z.string().min(2).max(50), floors: z.number().int().min(1).max(30).default(5), flatsPerFloor: z.number().int().min(1).max(30).default(4) }).parse(req.body);
    const building = await prisma.building.create({
      data: {
        societyId: req.user!.societyId,
        name: input.name,
        floors: { create: Array.from({ length: input.floors }, (_, floorIndex) => ({
          number: floorIndex + 1,
          flats: { create: Array.from({ length: input.flatsPerFloor }, (_, flatIndex) => ({ number: `${floorIndex + 1}${String(flatIndex + 1).padStart(2, "0")}` })) },
        })) },
      },
      include: { floors: { include: { flats: true } } },
    });
    res.status(201).json(building);
  } catch (e) { next(e); }
});

apiRouter.post("/admin/departments", allowRoles(...admin), async (req, res, next) => {
  try {
    const { name } = z.object({ name: z.string().min(2).max(80) }).parse(req.body);
    const department = await prisma.department.create({ data: { name, societyId: req.user!.societyId } });
    res.status(201).json(department);
  } catch (e) { next(e); }
});

apiRouter.post("/admin/categories", allowRoles(...admin), async (req, res, next) => {
  try {
    const { name } = z.object({ name: z.string().min(2).max(80) }).parse(req.body);
    const category = await prisma.issueCategory.create({ data: { name, societyId: req.user!.societyId } });
    res.status(201).json(category);
  } catch (e) { next(e); }
});

apiRouter.post("/admin/issues", allowRoles(...admin), async (req, res, next) => {
  try {
    const input = z.object({ name: z.string().min(2).max(100), description: z.string().min(5).max(500), categoryId: z.string(), departmentId: z.string(), defaultPriority: z.nativeEnum(Priority) }).parse(req.body);
    const [category, department] = await Promise.all([
      prisma.issueCategory.findFirst({ where: { id: input.categoryId, societyId: req.user!.societyId } }),
      prisma.department.findFirst({ where: { id: input.departmentId, societyId: req.user!.societyId } }),
    ]);
    if (!category || !department) return res.status(400).json({ error: "Select a category and department in this society" });
    const issue = await prisma.issueKnowledgeBase.create({ data: { ...input, societyId: req.user!.societyId } });
    res.status(201).json(issue);
  } catch (e) { next(e); }
});

apiRouter.get("/admin/issues", allowRoles(...admin), async (req, res, next) => {
  try {
    const [allCategories, allDepartments] = await Promise.all([
      prisma.issueCategory.findMany({ where: { societyId: req.user!.societyId }, include: { issues: { include: { department: true }, orderBy: { name: "asc" } } }, orderBy: { name: "asc" } }),
      prisma.department.findMany({ where: { societyId: req.user!.societyId }, orderBy: { name: "asc" } }),
    ]);
    res.json({ categories: allCategories, departments: allDepartments });
  } catch (e) { next(e); }
});

apiRouter.patch("/admin/issues/:id", allowRoles(...admin), async (req, res, next) => {
  try {
    const { active } = z.object({ active: z.boolean() }).parse(req.body);
    const issue = await prisma.issueKnowledgeBase.findFirst({ where: { id: req.params.id, societyId: req.user!.societyId } });
    if (!issue) return res.status(404).json({ error: "Issue not found" });
    res.json(await prisma.issueKnowledgeBase.update({ where: { id: issue.id }, data: { active } }));
  } catch (e) { next(e); }
});

apiRouter.get("/authority/tickets", allowRoles(Role.AUTHORITY), async (req, res, next) => {
  try {
    const tickets = await prisma.ticket.findMany({ where: { societyId: req.user!.societyId, assignments: { some: { authorityId: req.user!.id, endedAt: null } } }, include: ticketInclude, orderBy: { updatedAt: "desc" } });
    res.json(tickets.map((ticket) => visibleTicket(ticket, req.user!.role)));
  } catch (e) { next(e); }
});

apiRouter.post("/authority/tickets/:id/updates", allowRoles(Role.AUTHORITY), async (req, res, next) => {
  try {
    const { status, comment } = z.object({ status: z.enum([TicketStatus.IN_PROGRESS, TicketStatus.REOPENED]).optional(), comment: z.string().min(2).max(1000) }).parse(req.body);
    const ticket = await prisma.ticket.findFirst({ where: { id: req.params.id, societyId: req.user!.societyId, assignments: { some: { authorityId: req.user!.id, endedAt: null } } } });
    if (!ticket) return res.status(404).json({ error: "Assigned complaint not found" });
    await prisma.$transaction(async (tx) => {
      await tx.ticketUpdate.create({ data: { ticketId: ticket.id, actorId: req.user!.id, status, comment } });
      if (status) await tx.ticket.update({ where: { id: ticket.id }, data: { status } });
      await tx.appNotification.create({ data: { societyId: req.user!.societyId, userId: ticket.residentId, ticketId: ticket.id, type: "STATUS_UPDATE", title: "Complaint progress updated", body: "Your complaint received a new maintenance update.", link: `/tickets/${ticket.id}` } });
    });
    const updated = await prisma.ticket.findUnique({ where: { id: ticket.id }, include: ticketInclude });
    res.json(updated ? visibleTicket(updated, req.user!.role) : null);
  } catch (e) { next(e); }
});

apiRouter.get("/profile", async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { id: true, name: true, email: true, role: true, society: true, flat: { include: { floor: { include: { building: true } } } }, department: true } });
    res.json(user);
  } catch (e) { next(e); }
});
