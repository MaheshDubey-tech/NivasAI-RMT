import { Router } from "express";
import { ConversationLanguage, ConversationMessageRole, Role, VoiceSessionStatus } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { requireAuth } from "../middleware/auth";
import { createAssistantReply, conversationPayload } from "../ai/assistant";
import { getOpenAIClient, currentRealtimeModel } from "../ai/client";
import { assistantInstructions } from "../ai/prompts";
import { confirmPreparedAction } from "../ai/tools";

export const assistantRouter = Router();
assistantRouter.use(requireAuth);

const rateBuckets = new Map<string, { count: number; expiresAt: number }>();
assistantRouter.use((req, res, next) => {
  const key = `${req.user!.id}:${Math.floor(Date.now() / 60_000)}`;
  const bucket = rateBuckets.get(key) ?? { count: 0, expiresAt: Date.now() + 60_000 };
  bucket.count += 1;
  rateBuckets.set(key, bucket);
  for (const [id, value] of rateBuckets) if (value.expiresAt < Date.now()) rateBuckets.delete(id);
  if (bucket.count > 15) return res.status(429).json({ error: "Please wait a minute before sending another AI request." });
  next();
});

const languageSchema = z.nativeEnum(ConversationLanguage);
const requireConversation = async (id: string, actor: Express.Request["user"]) => prisma.conversation.findFirst({ where: { id, societyId: actor!.societyId, userId: actor!.id } });

assistantRouter.get("/conversations", async (req, res, next) => {
  try {
    const items = await prisma.conversation.findMany({ where: { societyId: req.user!.societyId, userId: req.user!.id }, orderBy: { updatedAt: "desc" }, take: 40, select: { id: true, title: true, language: true, ticketId: true, updatedAt: true, createdAt: true } });
    res.json(items);
  } catch (error) { next(error); }
});

assistantRouter.post("/conversations", async (req, res, next) => {
  try {
    const input = z.object({ language: languageSchema.default("ENGLISH"), title: z.string().max(100).optional() }).parse(req.body);
    const conversation = await prisma.conversation.create({ data: { societyId: req.user!.societyId, userId: req.user!.id, language: input.language, title: input.title } });
    res.status(201).json(await conversationPayload(req.user!, conversation.id));
  } catch (error) { next(error); }
});

assistantRouter.get("/conversations/:id", async (req, res, next) => {
  try {
    const conversation = await conversationPayload(req.user!, req.params.id);
    if (!conversation) return res.status(404).json({ error: "Conversation not found" });
    res.json(conversation);
  } catch (error) { next(error); }
});

assistantRouter.patch("/conversations/:id", async (req, res, next) => {
  try {
    const conversation = await requireConversation(req.params.id, req.user);
    if (!conversation) return res.status(404).json({ error: "Conversation not found" });
    const input = z.object({ language: languageSchema.optional(), title: z.string().max(100).optional() }).parse(req.body);
    await prisma.conversation.update({ where: { id: conversation.id }, data: input });
    res.json(await conversationPayload(req.user!, conversation.id));
  } catch (error) { next(error); }
});

assistantRouter.post("/conversations/:id/messages", async (req, res, next) => {
  try {
    const conversation = await requireConversation(req.params.id, req.user);
    if (!conversation) return res.status(404).json({ error: "Conversation not found" });
    const input = z.object({ content: z.string().trim().min(1).max(6000), clientMessageId: z.string().max(100).optional() }).parse(req.body);
    if (input.clientMessageId) {
      const duplicate = await prisma.conversationMessage.findFirst({ where: { conversationId: conversation.id, clientMessageId: input.clientMessageId } });
      if (duplicate) return res.status(200).json({ message: duplicate, pendingActions: [], duplicate: true });
    }
    const userMessage = await prisma.conversationMessage.create({ data: { conversationId: conversation.id, role: ConversationMessageRole.USER, content: input.content, language: conversation.language, clientMessageId: input.clientMessageId } });
    if (!conversation.title) await prisma.conversation.update({ where: { id: conversation.id }, data: { title: input.content.slice(0, 72) } });
    const result = await createAssistantReply(req.user!, conversation, userMessage.id);
    res.json(result);
  } catch (error) { next(error); }
});

assistantRouter.post("/actions/:id/confirm", async (req, res, next) => {
  try {
    const action = await prisma.aIActionLog.findFirst({ where: { id: req.params.id, actorId: req.user!.id, societyId: req.user!.societyId }, include: { conversation: true } });
    if (!action || !action.conversation || action.conversation.userId !== req.user!.id) return res.status(404).json({ error: "Action not found" });
    const result = await confirmPreparedAction(req.user!, action.id);
    const message = action.status === "SUCCEEDED" ? null : await prisma.conversationMessage.create({ data: { conversationId: action.conversationId!, role: ConversationMessageRole.ASSISTANT, language: action.conversation.language, content: `Confirmed and completed: ${action.toolName.replaceAll("_", " ")}. ${JSON.stringify(result)}` } });
    res.json({ result, message, conversation: await conversationPayload(req.user!, action.conversationId!) });
  } catch (error) { next(error); }
});

assistantRouter.get("/notifications", async (req, res, next) => {
  try {
    const notifications = await prisma.appNotification.findMany({ where: { userId: req.user!.id, societyId: req.user!.societyId }, orderBy: { createdAt: "desc" }, take: 50 });
    res.json(notifications);
  } catch (error) { next(error); }
});

assistantRouter.patch("/notifications/:id/read", async (req, res, next) => {
  try {
    const updated = await prisma.appNotification.updateMany({ where: { id: req.params.id, userId: req.user!.id, societyId: req.user!.societyId, readAt: null }, data: { readAt: new Date() } });
    if (!updated.count) return res.status(404).json({ error: "Unread notification not found" });
    res.status(204).end();
  } catch (error) { next(error); }
});

assistantRouter.post("/conversations/:id/voice-sessions", async (req, res, next) => {
  try {
    if (!getOpenAIClient() || !process.env.OPENAI_API_KEY) return res.status(503).json({ error: "Voice AI is not configured. Add OPENAI_API_KEY to the backend environment." });
    const conversation = await requireConversation(req.params.id, req.user);
    if (!conversation) return res.status(404).json({ error: "Conversation not found" });
    const model = currentRealtimeModel();
    const session = await prisma.voiceSession.create({ data: { societyId: req.user!.societyId, userId: req.user!.id, conversationId: conversation.id, model, language: conversation.language } });
    const response = await fetch("https://api.openai.com/v1/realtime/client_secrets", {
      method: "POST", headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ session: { type: "realtime", model, instructions: `${assistantInstructions(req.user!.role, conversation.language)}\n\nVOICE SESSION LIMITS: This voice connection has no database tools. Do not claim you looked up any current complaint, building record, authority or task. Do not claim to submit, assign, update or confirm an action. Provide conversational help only, and direct the user to text chat for live records and confirmation-gated actions.`, audio: { input: { transcription: { model: "gpt-4o-mini-transcribe" } }, output: { voice: process.env.OPENAI_VOICE ?? "marin" } } } }),
    });
    const payload = await response.json() as { value?: string; expires_at?: number; error?: { message?: string } };
    if (!response.ok || !payload.value) {
      await prisma.voiceSession.update({ where: { id: session.id }, data: { status: VoiceSessionStatus.ERROR, endedAt: new Date() } });
      return res.status(502).json({ error: payload.error?.message ?? "Could not initialize live voice." });
    }
    res.status(201).json({ voiceSessionId: session.id, clientSecret: payload.value, expiresAt: payload.expires_at, model });
  } catch (error) { next(error); }
});

assistantRouter.patch("/voice-sessions/:id", async (req, res, next) => {
  try {
    const { status, transcript } = z.object({ status: z.enum(["CONNECTED", "ENDED", "ERROR"]), transcript: z.object({ user: z.string().max(12000).optional(), assistant: z.string().max(12000).optional() }).optional() }).parse(req.body);
    const session = await prisma.voiceSession.findFirst({ where: { id: req.params.id, userId: req.user!.id, societyId: req.user!.societyId } });
    if (!session) return res.status(404).json({ error: "Voice session not found" });
    const updated = await prisma.voiceSession.update({ where: { id: session.id }, data: { status, startedAt: status === "CONNECTED" ? new Date() : undefined, endedAt: status === "ENDED" || status === "ERROR" ? new Date() : undefined } });
    if (session.conversationId && status === "ENDED" && transcript) {
      const language = session.language;
      if (transcript.user?.trim()) await prisma.conversationMessage.create({ data: { conversationId: session.conversationId, role: ConversationMessageRole.USER, content: transcript.user.trim(), language, metadata: { source: "realtime_voice" } } });
      if (transcript.assistant?.trim()) await prisma.conversationMessage.create({ data: { conversationId: session.conversationId, role: ConversationMessageRole.ASSISTANT, content: transcript.assistant.trim(), language, metadata: { source: "realtime_voice" } } });
    }
    res.json(updated);
  } catch (error) { next(error); }
});
