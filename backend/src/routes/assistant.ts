import { Router } from "express";
import multer from "multer";
import { ConversationLanguage, ConversationMessageRole, Role, VoiceSessionStatus } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { requireAuth } from "../middleware/auth";
import { createAssistantReply, conversationPayload, hideAdminOnlyFields } from "../ai/assistant";
import { getSarvamApiKey, currentTextModel } from "../ai/client";
import { confirmPreparedAction, executeReadTool, prepareConfirmedTool } from "../ai/tools";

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
const voiceUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 1 } });

assistantRouter.get("/status", (_req, res) => {
  res.json({ configured: Boolean(process.env.SARVAM_API_KEY?.trim()), provider: "Sarvam", textModel: currentTextModel() });
});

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
      if (duplicate) {
        const reply = await prisma.conversationMessage.findFirst({ where: { conversationId: conversation.id, role: ConversationMessageRole.ASSISTANT, toolCallId: null, createdAt: { gt: duplicate.createdAt } }, orderBy: { createdAt: "desc" } });
        if (reply) return res.json({ message: reply, pendingActions: (await conversationPayload(req.user!, conversation.id))?.pendingActions ?? [], duplicate: true });
        const result = await createAssistantReply(req.user!, conversation, duplicate.id);
        return res.json({ ...result, duplicate: true });
      }
    }
    const userMessage = await prisma.conversationMessage.create({ data: { conversationId: conversation.id, role: ConversationMessageRole.USER, content: input.content, language: conversation.language, clientMessageId: input.clientMessageId } });
    if (!conversation.title) await prisma.conversation.update({ where: { id: conversation.id }, data: { title: input.content.slice(0, 72) } });
    const result = await createAssistantReply(req.user!, conversation, userMessage.id);
    res.json(result);
  } catch (error) { next(error); }
});

assistantRouter.post("/conversations/:id/messages/stream", async (req, res, next) => {
  try {
    const conversation = await requireConversation(req.params.id, req.user);
    if (!conversation) return res.status(404).json({ error: "Conversation not found" });
    const input = z.object({ content: z.string().trim().min(1).max(6000), clientMessageId: z.string().max(100).optional() }).parse(req.body);
    let existingUserMessage = null;
    if (input.clientMessageId) {
      const duplicate = await prisma.conversationMessage.findFirst({ where: { conversationId: conversation.id, clientMessageId: input.clientMessageId } });
      if (duplicate) {
        const reply = await prisma.conversationMessage.findFirst({ where: { conversationId: conversation.id, role: ConversationMessageRole.ASSISTANT, toolCallId: null, createdAt: { gt: duplicate.createdAt } }, orderBy: { createdAt: "desc" } });
        if (reply) {
          res.setHeader("Content-Type", "text/event-stream; charset=utf-8"); res.setHeader("Cache-Control", "no-cache, no-transform"); res.setHeader("Connection", "keep-alive"); res.flushHeaders();
          res.write(`event: result\ndata: ${JSON.stringify({ message: reply, pendingActions: (await conversationPayload(req.user!, conversation.id))?.pendingActions ?? [], duplicate: true })}\n\n`); res.end(); return;
        }
        existingUserMessage = duplicate;
      }
    }
    const userMessage = existingUserMessage ?? await prisma.conversationMessage.create({ data: { conversationId: conversation.id, role: ConversationMessageRole.USER, content: input.content, language: conversation.language, clientMessageId: input.clientMessageId } });
    if (!conversation.title) await prisma.conversation.update({ where: { id: conversation.id }, data: { title: input.content.slice(0, 72) } });
    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();
    const writeEvent = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    try {
      const result = await createAssistantReply(req.user!, conversation, userMessage.id, (delta) => writeEvent("delta", delta));
      writeEvent("result", result);
      res.end();
    } catch (error) {
      writeEvent("error", { error: error instanceof Error ? error.message : "AI request failed", code: error && typeof error === "object" && "code" in error ? error.code : undefined });
      res.end();
    }
  } catch (error) { next(error); }
});

assistantRouter.post("/actions/:id/confirm", async (req, res, next) => {
  try {
    const action = await prisma.aIActionLog.findFirst({ where: { id: req.params.id, actorId: req.user!.id, societyId: req.user!.societyId }, include: { conversation: true } });
    if (!action || !action.conversation || action.conversation.userId !== req.user!.id) return res.status(404).json({ error: "Action not found" });
    const result = await confirmPreparedAction(req.user!, action.id);
    const visibleResult = hideAdminOnlyFields(result, req.user!.role);
    const message = action.status === "SUCCEEDED" ? null : await prisma.conversationMessage.create({ data: { conversationId: action.conversationId!, role: ConversationMessageRole.ASSISTANT, language: action.conversation.language, content: `Confirmed and completed: ${action.toolName.replaceAll("_", " ")}. ${JSON.stringify(visibleResult)}` } });
    res.json({ result: visibleResult, message, conversation: await conversationPayload(req.user!, action.conversationId!) });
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
    if (!getSarvamApiKey()) return res.status(503).json({ error: "Sarvam voice is not configured. Add SARVAM_API_KEY to backend/.env." });
    const conversation = await requireConversation(req.params.id, req.user);
    if (!conversation) return res.status(404).json({ error: "Conversation not found" });
    const model = currentTextModel();
    const session = await prisma.voiceSession.create({ data: { societyId: req.user!.societyId, userId: req.user!.id, conversationId: conversation.id, model, language: conversation.language } });
    res.status(201).json({ voiceSessionId: session.id, model, provider: "Sarvam" });
  } catch (error) { next(error); }
});

assistantRouter.post("/voice-sessions/:id/turn", voiceUpload.single("audio"), async (req, res, next) => {
  try {
    const session = await prisma.voiceSession.findFirst({ where: { id: req.params.id, userId: req.user!.id, societyId: req.user!.societyId, status: { in: [VoiceSessionStatus.CREATED, VoiceSessionStatus.CONNECTED] } }, include: { conversation: true } });
    if (!session?.conversation) return res.status(404).json({ error: "Active voice session not found" });
    const file = req.file;
    if (!file?.buffer.length) return res.status(400).json({ error: "Record a short voice message first." });
    const apiKey = process.env.SARVAM_API_KEY?.trim();
    if (!apiKey) return res.status(503).json({ error: "Sarvam voice is not configured. Add SARVAM_API_KEY to backend/.env." });
    const audioForm = new FormData();
    const audioBytes = new Uint8Array(file.buffer.byteLength); audioBytes.set(file.buffer);
    audioForm.append("file", new Blob([audioBytes.buffer], { type: file.mimetype || "audio/webm" }), file.originalname || "voice.webm");
    audioForm.append("model", process.env.SARVAM_STT_MODEL?.trim() || "saaras:v4");
    audioForm.append("mode", session.language === "HINGLISH" ? "codemix" : "transcribe");
    if (session.language === "HINDI") audioForm.append("language_code", "hi-IN");
    else if (session.language === "ENGLISH") audioForm.append("language_code", "en-IN");
    audioForm.append("keyterms", JSON.stringify(["Nivas", "society", "maintenance", "water leakage", "plumbing", "lift", "elevator", "electricity", "security", "complaint", "flat number", "tower", "parking", "garbage", "noise"]));
    const stt = await fetch("https://api.sarvam.ai/speech-to-text", { method: "POST", headers: { "api-subscription-key": apiKey }, body: audioForm });
    const sttPayload = await stt.json() as { transcript?: string; error?: { message?: string }; detail?: string };
    if (!stt.ok || !sttPayload.transcript?.trim()) return res.status(502).json({ error: sttPayload.error?.message ?? sttPayload.detail ?? "Sarvam could not transcribe that recording." });
    const transcript = sttPayload.transcript.trim();
    const userMessage = await prisma.conversationMessage.create({ data: { conversationId: session.conversationId!, role: ConversationMessageRole.USER, content: transcript, language: session.language, metadata: { source: "sarvam_voice", detectedLanguage: (sttPayload as { language_code?: string }).language_code } } });
    const result = await createAssistantReply(req.user!, session.conversation, userMessage.id);
    const detectedLanguage = (sttPayload as { language_code?: string }).language_code;
    const languageCode = session.language === "HINDI" || detectedLanguage?.startsWith("hi") ? "hi-IN" : "en-IN";
    const speaker = languageCode === "hi-IN" ? process.env.SARVAM_TTS_HI_SPEAKER?.trim() || "simran_hi_customer" : process.env.SARVAM_TTS_SPEAKER?.trim() || "simran_en_customer";
    const tts = await fetch("https://api.sarvam.ai/text-to-speech", { method: "POST", headers: { "api-subscription-key": apiKey, "Content-Type": "application/json" }, body: JSON.stringify({ text: result.message.content.slice(0, 2500), model: process.env.SARVAM_TTS_MODEL?.trim() || "bulbul:v4-flash", language_code: languageCode, speaker, output_audio_codec: "mp3" }) });
    const ttsPayload = await tts.json() as { audios?: string[]; error?: { message?: string } };
    await prisma.voiceSession.update({ where: { id: session.id }, data: { status: VoiceSessionStatus.ENDED, startedAt: session.startedAt ?? new Date(), endedAt: new Date() } });
    res.json({ transcript, message: result.message, pendingActions: result.pendingActions, audio: tts.ok ? ttsPayload.audios?.[0] ?? null : null, audioMimeType: "audio/mpeg" });
  } catch (error) { next(error); }
});

assistantRouter.post("/voice-sessions/:id/tools", async (req, res, next) => {
  try {
    const input = z.object({ name: z.string().min(1).max(100), arguments: z.string().max(12000), callId: z.string().min(1).max(160) }).parse(req.body);
    const session = await prisma.voiceSession.findFirst({ where: { id: req.params.id, userId: req.user!.id, societyId: req.user!.societyId, status: { in: [VoiceSessionStatus.CREATED, VoiceSessionStatus.CONNECTED] }, conversation: { userId: req.user!.id } } });
    if (!session?.conversationId) return res.status(404).json({ error: "Active voice session not found" });
    try {
      if (input.name === "admin_assign_authority" || input.name === "admin_update_ticket" || input.name === "submit_complaint" || input.name === "authority_submit_progress_update") {
        const prepared = await prepareConfirmedTool(req.user!, input.name, input.arguments, input.callId, session.conversationId);
        return res.json({ result: prepared, pendingAction: prepared.pendingAction ? { id: prepared.pendingAction, toolName: prepared.toolName, status: prepared.status, arguments: prepared.arguments, preview: prepared.preview } : null });
      }
      return res.json({ result: await executeReadTool(req.user!, input.name, input.arguments, input.callId) });
    } catch (error) {
      return res.status(200).json({ result: { error: error instanceof Error ? error.message : "Tool execution failed" } });
    }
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
      if (transcript.user?.trim()) await prisma.conversationMessage.create({ data: { conversationId: session.conversationId, role: ConversationMessageRole.USER, content: transcript.user.trim(), language, metadata: { source: "sarvam_voice" } } });
      if (transcript.assistant?.trim()) await prisma.conversationMessage.create({ data: { conversationId: session.conversationId, role: ConversationMessageRole.ASSISTANT, content: transcript.assistant.trim(), language, metadata: { source: "sarvam_voice" } } });
    }
    res.json(updated);
  } catch (error) { next(error); }
});
