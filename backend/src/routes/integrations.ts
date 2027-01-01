import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import { ConversationLanguage, ConversationMessageRole, Priority, Role, TicketStatus } from "@prisma/client";
import { type Request, Router } from "express";
import WebSocket, { WebSocketServer } from "ws";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { analyzeComplaint } from "../services/ai";
import { advanceDispatchAfterProviderResponse, clearPendingDispatch, confirmResidentSelectedSlot, getOutboundDispatchContext, outboundEnvStatus, triggerServiceOutboundCall } from "../services/outbound";
import { createAssistantReply, hideAdminOnlyFields } from "../ai/assistant";
import { confirmPreparedAction } from "../ai/tools";
import type { SessionUser } from "../middleware/auth";
import { sarvamChatRequest, currentPhoneModel } from "../ai/client";

export const integrationsRouter = Router();

type PhoneSession = { conversationId: string | null; actor: SessionUser | null; lastActivity: number; streamToken?: string; language?: ConversationLanguage; history: { role: "user" | "assistant"; content: string }[] };
const phoneSessions = new Map<string, PhoneSession>();
const phoneAudio = new Map<string, { bytes: Buffer; expiresAt: number }>();
const phoneSessionMaxAgeMs = 30 * 60 * 1000;

integrationsRouter.get("/plivo/audio/:id", (req, res) => {
  const id = String(req.params.id);
  const clip = phoneAudio.get(id);
  if (!clip || clip.expiresAt < Date.now()) {
    phoneAudio.delete(id);
    return res.sendStatus(404);
  }
  res.set({ "Cache-Control": "private, max-age=60", "Content-Type": "audio/mpeg" });
  return res.send(clip.bytes);
});

function xml(value: string) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\"/g, "&quot;").replace(/'/g, "&apos;");
}

async function phoneXml(text: string, actionUrl?: string) {
  const fallback = (value: string) => `<Speak voice="Polly.Raveena" language="en-IN">${xml(value)}</Speak>`;
  let play = fallback(text);
  const apiKey = process.env.SARVAM_API_KEY?.trim();
  const publicUrl = process.env.PUBLIC_API_URL?.trim()?.replace(/\/$/, "");
  if (apiKey && publicUrl && text.trim()) {
    try {
      const response = await fetch("https://api.sarvam.ai/text-to-speech", {
        method: "POST",
        headers: { "api-subscription-key": apiKey, "Content-Type": "application/json" },
        signal: AbortSignal.timeout(7000),
        body: JSON.stringify({
          text: text.trim().slice(0, 2500),
          model: process.env.SARVAM_TTS_MODEL?.trim() || "bulbul:v4-flash",
          speaker: process.env.SARVAM_TTS_SPEAKER?.trim() || "simran_en_customer",
          language_code: "en-IN",
          output_audio_codec: "mp3",
          speech_sample_rate: 8000,
          pace: 1.03,
        }),
      });
      if (response.ok) {
        const payload = await response.json() as { audios?: string[] };
        const encoded = payload.audios?.[0];
        if (encoded) {
          const id = randomUUID();
          phoneAudio.set(id, { bytes: Buffer.from(encoded, "base64"), expiresAt: Date.now() + 5 * 60_000 });
          for (const [audioId, clip] of phoneAudio) if (clip.expiresAt < Date.now()) phoneAudio.delete(audioId);
          play = `<Play>${xml(`${publicUrl}/api/v1/integrations/plivo/audio/${id}`)}</Play>`;
        }
      }
    } catch (error) {
      console.warn("Sarvam phone TTS unavailable; using Plivo speech fallback", error instanceof Error ? error.message : "unknown error");
    }
  }
  const action = actionUrl
    ? `${play}${fallback("Please speak after the tone. Press pound when you are finished.")}<Record action="${xml(actionUrl)}" method="POST" fileFormat="wav" timeout="2" maxLength="20" finishOnKey="#" playBeep="true" redirect="true"/>`
    : play;
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${action}</Response>`;
}

async function phoneStreamXml(text: string, streamUrl: string) {
  const intro = (await phoneXml(text)).replace(/^<\?xml[^>]*\?>/, "").replace(/^<Response>/, "").replace(/<\/Response>$/, "");
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${intro}<Stream bidirectional="true" keepCallAlive="true" contentType="audio/x-mulaw;rate=8000">${xml(streamUrl)}</Stream></Response>`;
}

async function synthesizeLiveAudio(text: string, languagePreference?: ConversationLanguage) {
  const apiKey = process.env.SARVAM_API_KEY?.trim();
  if (!apiKey) throw new Error("Sarvam TTS is not configured.");
  const languageCode = languagePreference === ConversationLanguage.HINDI || languagePreference === ConversationLanguage.HINGLISH || /[\u0900-\u097f]/u.test(text) ? "hi-IN" : "en-IN";
  const elevenKey = process.env.ELEVENLABS_API_KEY?.trim();
  const elevenVoiceId = process.env.ELEVENLABS_VOICE_ID?.trim();
  if (languageCode === "en-IN" && elevenKey && elevenVoiceId) {
    try {
      const eleven = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(elevenVoiceId)}/stream?output_format=ulaw_8000&optimize_streaming_latency=4&enable_logging=false`, {
        method: "POST",
        headers: { "xi-api-key": elevenKey, "Content-Type": "application/json" },
        signal: AbortSignal.timeout(9000),
        body: JSON.stringify({ text: text.slice(0, 2500), model_id: "eleven_flash_v2_5", language_code: "en", voice_settings: { stability: 0.84, similarity_boost: 0.82, speed: 0.91 } }),
      });
      if (eleven.ok) return Buffer.from(await eleven.arrayBuffer());
      console.warn("ElevenLabs TTS unavailable; using Sarvam fallback", eleven.status);
    } catch (error) {
      console.warn("ElevenLabs TTS unavailable; using Sarvam fallback", error instanceof Error ? error.message : "unknown error");
    }
  }
  const response = await fetch("https://api.sarvam.ai/text-to-speech", {
    method: "POST",
    headers: { "api-subscription-key": apiKey, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(9000),
    body: JSON.stringify({ text: text.slice(0, 2500), model: process.env.SARVAM_TTS_MODEL?.trim() || "bulbul:v4-flash", speaker: (languageCode === "hi-IN" ? process.env.SARVAM_TTS_HI_SPEAKER : process.env.SARVAM_TTS_SPEAKER)?.trim() || (languageCode === "hi-IN" ? "simran_hi_customer" : "simran_en_customer"), language_code: languageCode, output_audio_codec: "mulaw", speech_sample_rate: 8000, pace: 1.03 }),
  });
  if (!response.ok) throw new Error(`Sarvam phone speech failed (${response.status}).`);
  const payload = await response.json() as { audios?: string[] };
  if (!payload.audios?.[0]) throw new Error("Sarvam returned no phone audio.");
  return Buffer.from(payload.audios[0], "base64");
}

function normalizedPhoneText(text: string) {
  return text.toLocaleLowerCase("en-IN").normalize("NFC").replace(/[.,!?।]/gu, " ").replace(/\s+/gu, " ").trim();
}

function phoneLanguage(text: string, previous?: ConversationLanguage) {
  const normalized = normalizedPhoneText(text);
  if (/^[\s\p{P}0-9]*(?:yes|yeah|yep|sure|correct|no|nope|nah)[\s\p{P}0-9]*$/iu.test(text) && previous) return previous;
  if (/[\u0900-\u097f]/u.test(text) || /\b(?:haan|han|ha|nahi|nahin|hai|hain|hoon|hu|aap|mujhe|mera|meri|mere|paani|pani|ka|ki|ke|chahiye|karna|karni|ho raha|ho rahi|theek|bilkul|accha|achha)\b/u.test(normalized)) return ConversationLanguage.HINGLISH;
  return ConversationLanguage.ENGLISH;
}

function isPhoneAffirmative(text: string) {
  return /^(?:yes|yeah|yep|sure|correct|submit(?: it)?|haan|han|ha|ji|jee|bilkul|theek hai|kar do|kar dijiye|हाँ|हां|जी|ठीक है|कर दो|कर दीजिए)(?:\s+(?:yes|haan|han|ji|jee|bilkul|हाँ|हां|जी|ठीक है|सही))?$/u.test(normalizedPhoneText(text));
}

function isPhoneNegative(text: string) {
  return /^(?:no|nope|nah|nahi|nahin|mat karo|cancel|नहीं|ना|मत करो|रद्द करो)(?:\s+(?:nahi|nahin|नहीं|ना|मत करो))?$/u.test(normalizedPhoneText(text));
}

async function answerLivePhoneTurn(callId: string, session: PhoneSession, text: string) {
  session.language = phoneLanguage(text, session.language);
  if (!session.actor) return replyToGuestCaller(session, text);
  const conversation = session.conversationId ? await prisma.conversation.findFirst({ where: { id: session.conversationId, userId: session.actor.id, societyId: session.actor.societyId } }) : null;
  if (!conversation) return "I couldn't reconnect this call. Please call again.";
  const language = phoneLanguage(text, conversation.language);
  session.language = language;
  if (conversation.language !== language) await prisma.conversation.update({ where: { id: conversation.id }, data: { language } });
  conversation.language = language;
  const pending = await prisma.aIActionLog.findFirst({ where: { actorId: session.actor.id, societyId: session.actor.societyId, conversationId: conversation.id, toolName: "submit_complaint", status: "AWAITING_CONFIRMATION" }, orderBy: { createdAt: "desc" } });
  if (pending && isPhoneAffirmative(text)) {
    await confirmPreparedAction(session.actor, pending.id);
    return language === ConversationLanguage.HINGLISH ? "Aapki complaint society team ko submit kar di gayi hai. Ab main aapki kya madad kar sakti hoon?" : "Your concern has been submitted to your community team. What else can I help with?";
  }
  if (pending && isPhoneNegative(text)) {
    await prisma.aIActionLog.update({ where: { id: pending.id }, data: { status: "CANCELLED", finishedAt: new Date() } });
    return language === ConversationLanguage.HINGLISH ? "Theek hai, complaint submit nahi hui. Aap kya badalna chahenge?" : "Okay, I haven't submitted it. What would you like to change?";
  }
  const clientMessageId = `plivo-live:${callId}:${Date.now()}`;
  const userMessage = await prisma.conversationMessage.create({ data: { conversationId: conversation.id, role: ConversationMessageRole.USER, content: text, language: conversation.language, clientMessageId } });
  const faq = language === ConversationLanguage.ENGLISH ? quickWhatsAppAnswer(text) : null;
  if (faq) {
    await prisma.conversationMessage.create({ data: { conversationId: conversation.id, role: ConversationMessageRole.ASSISTANT, content: faq, language: conversation.language, metadata: { provider: "Nivas FAQ", fastReply: true, surface: "phone" } } });
    return faq;
  }
  const result = await createAssistantReply(session.actor, conversation, userMessage.id, undefined, "phone");
  return result.message.content;
}

export function attachPlivoLiveAudio(server: Server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1_000_000 });
  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
    if (url.pathname !== "/api/v1/integrations/plivo/stream") return;
    const callId = url.searchParams.get("callId") ?? "";
    const token = url.searchParams.get("token") ?? "";
    const session = phoneSessions.get(callId);
    if (!session?.streamToken || !sameSecret(session.streamToken, token)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (plivoSocket) => {
      wss.emit("connection", plivoSocket, request, callId, session);
    });
  });

  wss.on("connection", (plivoSocket: WebSocket, _request: IncomingMessage, callId: string, session: PhoneSession) => {
    let streamId = "";
    let stt: WebSocket | null = null;
    let pendingAudio: Buffer[] = [];
    let playback: NodeJS.Timeout | null = null;
    let audioFrames: Buffer[] = [];
    let generation = 0;
    let isSpeaking = false;
    let processingTurn = false;
    let pendingTranscripts: string[] = [];
    const stopPlayback = () => {
      generation += 1;
      if (playback) clearInterval(playback);
      playback = null;
      audioFrames = [];
      if (streamId && plivoSocket.readyState === WebSocket.OPEN) plivoSocket.send(JSON.stringify({ event: "clearAudio", streamId }));
      isSpeaking = false;
    };
    const sendAudio = (audio: Buffer, expectedGeneration: number) => {
      audioFrames = Array.from({ length: Math.ceil(audio.length / 160) }, (_, index) => audio.subarray(index * 160, Math.min((index + 1) * 160, audio.length)));
      isSpeaking = true;
      playback = setInterval(() => {
        if (expectedGeneration !== generation || plivoSocket.readyState !== WebSocket.OPEN) return stopPlayback();
        const frame = audioFrames.shift();
        if (!frame) {
          if (playback) clearInterval(playback);
          playback = null;
          isSpeaking = false;
          return;
        }
        plivoSocket.send(JSON.stringify({ event: "playAudio", media: { contentType: "audio/x-mulaw", sampleRate: 8000, payload: frame.toString("base64") } }));
      }, 20);
    };
    const processTurn = async (text: string) => {
      if (!text) return;
      if (processingTurn) {
        pendingTranscripts.push(text);
        console.info("Queued Sarvam transcript during active turn", callId, text);
        return;
      }
      processingTurn = true;
      const turnGeneration = generation;
      const startedAt = Date.now();
      try {
        console.info("Processing live Plivo transcript", callId, text);
        const reply = await answerLivePhoneTurn(callId, session, text);
        const llmMs = Date.now() - startedAt;
        if (turnGeneration !== generation || plivoSocket.readyState !== WebSocket.OPEN) return;
        const ttsStart = Date.now();
        const audio = await synthesizeLiveAudio(reply, session.language);
        const ttsMs = Date.now() - ttsStart;
        console.info("Live Plivo turn timing", callId, { llmMs, ttsMs, totalMs: Date.now() - startedAt, audioBytes: audio.length });
        if (turnGeneration === generation && plivoSocket.readyState === WebSocket.OPEN) sendAudio(audio, turnGeneration);
      } catch (error) {
        console.error("Live Plivo turn failed", error instanceof Error ? error.message : "unknown error");
      } finally {
        processingTurn = false;
        if (pendingTranscripts.length > 0 && plivoSocket.readyState === WebSocket.OPEN) {
          const combined = pendingTranscripts.splice(0).join(" ").trim();
          if (combined) void processTurn(combined);
        }
      }
    };
    const connectStt = () => {
      const apiKey = process.env.SARVAM_API_KEY?.trim();
      if (!apiKey) return plivoSocket.close(1011, "Speech recognition is not configured");
      const params = new URLSearchParams({
        model: process.env.SARVAM_STT_MODEL?.trim() || "saaras:v4",
        language_code: "auto",
        mode: "codemix",
        stream_type: "fast",
        endpointing: "vad",
        encoding: "mulaw",
        sample_rate: "8000",
        threshold: "0.28",
        prefix_padding_ms: "300",
        silence_duration_ms: "550",
        min_speech_duration_ms: "200",
        prompt: "Transcribe an Indian residential society support call. The caller may use Indian English, Hindi, or Hinglish. Preserve names, building or tower names, flat numbers, issue details, and corrections accurately.",
        keyterms: JSON.stringify(["Nivas", "society", "residential society", "maintenance", "water leakage", "water supply", "plumbing", "lift", "elevator", "electricity", "power outage", "security", "complaint", "flat number", "tower", "parking", "garbage", "noise"]),
      });
      stt = new WebSocket(`wss://api.sarvam.ai/speech-to-text-realtime/ws?${params}`, { headers: { "API-SUBSCRIPTION-KEY": apiKey }, perMessageDeflate: false });
      stt.on("open", () => {
        console.info("Sarvam realtime STT connected", callId);
        for (const frame of pendingAudio.splice(0)) stt?.send(frame, { binary: true });
      });
      stt.on("message", (raw) => {
        let event: any;
        try { event = JSON.parse(raw.toString()); } catch { return; }
        if (event.event === "session.begin") console.info("Sarvam realtime session started", callId, event.request_id ?? "");
        if (event.event === "vad.speech_start" && isSpeaking) stopPlayback();
        if (event.event === "transcript.final") {
          const text = String(event.text ?? event.data?.text ?? event.data?.transcript ?? "").trim();
          void processTurn(text);
        }
        if (event.event === "error") console.error("Sarvam realtime speech error", event.code ?? "unknown", event.message ?? "");
      });
      stt.on("error", (error) => console.error("Sarvam realtime socket error", error.message));
      stt.on("close", (code, reason) => console.warn("Sarvam realtime socket closed", code, reason.toString()));
    };

    plivoSocket.on("message", (raw) => {
      let event: any;
      try { event = JSON.parse(raw.toString()); } catch { return; }
      if (event.event === "start") {
        if (event.start?.callId !== callId) return plivoSocket.close(1008, "Call ID mismatch");
        streamId = String(event.start.streamId ?? "");
        session.lastActivity = Date.now();
        connectStt();
      } else if (event.event === "media" && event.media?.payload && (!event.media.track || event.media.track === "inbound") && stt) {
        const frame = Buffer.from(String(event.media.payload), "base64");
        if (stt.readyState === WebSocket.OPEN) stt.send(frame, { binary: true });
        else if (pendingAudio.length < 150) pendingAudio.push(frame);
      } else if (event.event === "stop") {
        plivoSocket.close(1000, "Call ended");
      }
    });
    plivoSocket.on("close", () => {
      if (playback) clearInterval(playback);
      if (stt && stt.readyState < WebSocket.CLOSING) stt.close(1000, "Plivo call ended");
      if (phoneSessions.get(callId) === session) phoneSessions.delete(callId);
    });
    plivoSocket.on("error", (error) => console.error("Plivo live audio socket error", error.message));
  });
}

async function transcribePhoneRecording(req: Request) {
  const recordUrl = String(req.body.RecordUrl ?? req.body.RecordingUrl ?? "");
  const recordingId = String(req.body.RecordingID ?? req.body.RecordingId ?? "");
  if (!recordUrl) return "";
  const mediaUrl = new URL(recordUrl);
  const allowedHosts = new Set(["s3.amazonaws.com", "s3.ap-south-1.amazonaws.com", "s3.ap-southeast-1.amazonaws.com", "recordings.plivo.com"]);
  if (mediaUrl.protocol !== "https:" || !allowedHosts.has(mediaUrl.hostname)) throw Object.assign(new Error("Plivo returned an unsupported recording URL."), { statusCode: 400 });
  const media = await fetch(mediaUrl, { signal: AbortSignal.timeout(8000) });
  if (!media.ok) throw Object.assign(new Error(`Could not retrieve Plivo recording (${media.status}).`), { statusCode: 502 });
  const audio = Buffer.from(await media.arrayBuffer());
  if (!audio.length) return "";
  if (audio.length > 8 * 1024 * 1024) throw Object.assign(new Error("Phone recording exceeded the audio size limit."), { statusCode: 413 });
  const apiKey = process.env.SARVAM_API_KEY?.trim();
  if (!apiKey) throw Object.assign(new Error("Sarvam speech recognition is not configured."), { statusCode: 503 });
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(audio)], { type: "audio/wav" }), "nivas-call.wav");
  form.append("model", process.env.SARVAM_STT_MODEL?.trim() || "saaras:v4");
  form.append("mode", "codemix");
  form.append("keyterms", JSON.stringify(["Nivas", "society", "maintenance", "water leakage", "plumbing", "lift", "elevator", "security", "flat number", "complaint"]));
  const response = await fetch("https://api.sarvam.ai/speech-to-text", { method: "POST", headers: { "api-subscription-key": apiKey }, body: form, signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw Object.assign(new Error(`Sarvam speech recognition failed (${response.status}).`), { statusCode: 502 });
  const result = await response.json() as { transcript?: string };
  const transcript = result.transcript?.trim() ?? "";
  const authId = String(req.body.ParentAuthID ?? "").trim();
  const authToken = process.env.PLIVO_AUTH_TOKEN?.trim();
  if (recordingId && authId && authToken) {
    try {
      const basic = Buffer.from(`${authId}:${authToken}`).toString("base64");
      await fetch(`https://api.plivo.com/v1/Account/${encodeURIComponent(authId)}/Recording/${encodeURIComponent(recordingId)}/`, { method: "DELETE", headers: { Authorization: `Basic ${basic}` }, signal: AbortSignal.timeout(5000) });
    } catch (error) {
      console.warn("Could not delete temporary Plivo call audio", error instanceof Error ? error.message : "unknown error");
    }
  }
  return transcript;
}

function validatePlivoWebhook(req: Request) {
  const token = process.env.PLIVO_AUTH_TOKEN?.trim();
  const signatures = [req.header("x-plivo-signature-v3"), req.header("x-plivo-signature-ma-v3")].filter((value): value is string => Boolean(value));
  const nonce = req.header("x-plivo-signature-v3-nonce");
  const baseUrl = process.env.PUBLIC_API_URL?.trim()?.replace(/\/$/, "");
  if (!token || signatures.length === 0 || !nonce || !baseUrl) return false;
  const requestUrl = new URL(`${baseUrl}${req.originalUrl}`);
  const url = `${requestUrl.origin}${requestUrl.pathname}`;
  const queryParams = [...requestUrl.searchParams.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, value]) => `${key}=${value}`).join("&");
  const postParams = req.method === "POST" ? Object.entries(req.body as Record<string, unknown>).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, value]) => `${key}${String(value)}`).join("") : "";
  const signedUrl = req.method === "POST" && (queryParams || postParams)
    ? `${url}?${queryParams}${queryParams && postParams ? "." : ""}${postParams}`
    : queryParams ? `${url}?${queryParams}` : url;
  const signed = `${signedUrl}.${nonce}`;
  const expected = createHmac("sha256", token).update(signed).digest("base64");
  return signatures.some((header) => header.split(",").some((candidate) => sameSecret(expected, candidate.trim())));
}

function isExpectedInboundCall(req: Request) {
  const configured = process.env.PLIVO_PHONE_NUMBERS?.trim() || process.env.PLIVO_PHONE_NUMBER?.trim() || "";
  const expectedTo = configured.split(",").map((number) => normalizePhone(number.trim())).filter((number): number is string => Boolean(number));
  const actualTo = normalizePhone(String(req.body.To ?? ""));
  const direction = String(req.body.Direction ?? "inbound").toLowerCase();
  return Boolean(actualTo && expectedTo.includes(actualTo) && direction === "inbound");
}

async function residentFromCaller(phone: string) {
  const caller = normalizePhone(phone);
  if (!caller) return null;
  const residents = await prisma.user.findMany({ where: { role: Role.RESIDENT, phone: { not: null } }, select: { id: true, role: true, societyId: true, phone: true } });
  const matches = residents.filter((resident) => resident.phone && normalizePhone(resident.phone) === caller);
  if (matches.length !== 1) return null;
  const resident = matches[0];
  return { id: resident.id, role: Role.RESIDENT, societyId: resident.societyId } satisfies SessionUser;
}

function isPhoneAllowlisted(phone: string) {
  const caller = normalizePhone(phone);
  const allowlist = (process.env.PLIVO_ALLOWED_CALLERS ?? "").split(",").map((number) => normalizePhone(number.trim())).filter((number): number is string => Boolean(number));
  return Boolean(caller && allowlist.includes(caller));
}

function guestReportMessage(text: string, language: ConversationLanguage) {
  const message = text.toLowerCase();
  if (/\b(report|raise|submit|complain|complaint|problem|issue|leak|broken|repair)\b|शिकायत|समस्या|रिपोर्ट/u.test(message)) return language === ConversationLanguage.HINGLISH ? "Main Nivas ke general sawaalon mein madad kar sakti hoon. Complaint submit karne ke liye pehle aapka number resident account se link hona chahiye. Society administrator se apna number add karwa kar dobara call karein." : "I can help with general Nivas questions. To submit a complaint, your number needs to be linked to your resident account. Please ask your society administrator to add it, then call again.";
  if (/\b(ticket number|complaint number|priority|status|progress|update)\b|शिकायत|स्थिति/u.test(message)) return language === ConversationLanguage.HINGLISH ? "Is call par private complaint details dekhne ke liye aapka number resident account se linked hona chahiye. Kripya society administrator se apna number register karwaein." : "To access private complaint details on this call, your number must be linked to a resident account. Please contact your society administrator.";
  return null;
}

async function replyToGuestCaller(session: PhoneSession, text: string) {
  session.language = phoneLanguage(text, session.language);
  const language = session.language ?? ConversationLanguage.ENGLISH;
  const quick = language === ConversationLanguage.ENGLISH ? quickWhatsAppAnswer(text) : null;
  const responseText = guestReportMessage(text, language) ?? quick;
  if (responseText) {
    session.history.push({ role: "user", content: text }, { role: "assistant", content: responseText });
    return responseText;
  }
  const history = [...session.history.slice(-10), { role: "user" as const, content: text }];
  const response = await sarvamChatRequest({ model: currentPhoneModel(), messages: [
    { role: "system", content: `You are Nivas AI answering general questions over a phone call. Keep answers concise and speak naturally in ${language === ConversationLanguage.HINGLISH ? "natural Hinglish written in Roman script; do not use Devanagari" : "English"}. This caller is not linked to a resident account. Never access or claim to know private tickets, resident details, status, or priority. Never claim to have saved or submitted a complaint. If the caller describes a problem, tell them to have their society administrator link the caller number to their resident account before calling to submit it.` },
    ...history,
  ], max_tokens: 180, stream: false });
  if (!response.ok) throw Object.assign(new Error(`Sarvam chat request failed (${response.status}).`), { statusCode: response.status, code: "SARVAM_REQUEST_FAILED" });
  const payload = await response.json() as { choices?: { message?: { content?: string | null } }[] };
  const answer = payload.choices?.[0]?.message?.content?.trim() || "I’m having trouble answering right now. Please try again in a moment.";
  session.history.push({ role: "user", content: text }, { role: "assistant", content: answer });
  return answer;
}

function plivoActionUrl(req: Request) {
  const baseUrl = process.env.PUBLIC_API_URL?.trim()?.replace(/\/$/, "");
  if (!baseUrl) throw Object.assign(new Error("Phone webhook URL is not configured."), { statusCode: 503 });
  return `${baseUrl}/api/v1/integrations/plivo/turn`;
}

integrationsRouter.get("/plivo/status", (_req, res) => {
  const configuredNumbers = process.env.PLIVO_PHONE_NUMBERS?.trim() || process.env.PLIVO_PHONE_NUMBER?.trim();
  res.json({ configured: Boolean(process.env.PLIVO_AUTH_TOKEN?.trim() && configuredNumbers && process.env.PUBLIC_API_URL?.trim() && process.env.SARVAM_API_KEY?.trim()), provider: process.env.ELEVENLABS_API_KEY?.trim() && process.env.ELEVENLABS_VOICE_ID?.trim() ? "Plivo + Sarvam + ElevenLabs English voice" : "Plivo + Sarvam", mode: "inbound calls only", allowlistedCallerCount: (process.env.PLIVO_ALLOWED_CALLERS ?? "").split(",").filter((number) => Boolean(number.trim())).length });
});

integrationsRouter.post("/plivo/answer", async (req, res, next) => {
  try {
    if (!validatePlivoWebhook(req)) return res.sendStatus(401);
    if (!isExpectedInboundCall(req)) return res.sendStatus(403);
    const callId = String(req.body.CallUUID ?? "").slice(0, 120);
    const from = String(req.body.From ?? "");
    if (!callId) return res.type("text/xml").send(await phoneXml("Sorry, I couldn't start this call. Please try again later."));
    const actor = await residentFromCaller(from);
    if (!actor && !isPhoneAllowlisted(from)) return res.type("text/xml").send(await phoneXml("This number is not enabled for Nivas phone assistance. Please contact your society administrator."));
    let conversation: Awaited<ReturnType<typeof prisma.conversation.findFirst>> = null;
    if (actor) {
      conversation = await prisma.conversation.findFirst({ where: { societyId: actor.societyId, userId: actor.id, title: "Nivas AI phone call" }, orderBy: { updatedAt: "desc" } });
      if (!conversation) conversation = await prisma.conversation.create({ data: { societyId: actor.societyId, userId: actor.id, title: "Nivas AI phone call" } });
    }
    const streamToken = randomUUID();
    phoneSessions.set(callId, { conversationId: conversation?.id ?? null, actor, lastActivity: Date.now(), streamToken, history: [] });
    for (const [id, session] of phoneSessions) if (Date.now() - session.lastActivity > phoneSessionMaxAgeMs) phoneSessions.delete(id);
    const welcome = actor ? "Hello, this is Nivas AI. You can speak in English or Hinglish. Tell me what’s happening, and I’ll help with your concern." : "Hello, this is Nivas AI. You can speak in English or Hinglish. I can answer general questions. To report a concern or check private details, your number needs to be linked to a resident account.";
    const publicUrl = process.env.PUBLIC_API_URL?.trim();
    if (!publicUrl) return res.sendStatus(503);
    const streamBase = new URL(publicUrl);
    streamBase.protocol = streamBase.protocol === "https:" ? "wss:" : "ws:";
    streamBase.pathname = "/api/v1/integrations/plivo/stream";
    streamBase.search = new URLSearchParams({ callId, token: streamToken }).toString();
    return res.type("text/xml").send(await phoneStreamXml(welcome, streamBase.toString()));
  } catch (error) { next(error); }
});

integrationsRouter.post("/plivo/turn", async (req, res, next) => {
  try {
    if (!validatePlivoWebhook(req)) return res.sendStatus(401);
    if (!isExpectedInboundCall(req)) return res.sendStatus(403);
    const callId = String(req.body.CallUUID ?? "").slice(0, 120);
    let session = phoneSessions.get(callId);
    if (!session) {
      const actor = await residentFromCaller(String(req.body.From ?? ""));
      if (!actor && !isPhoneAllowlisted(String(req.body.From ?? ""))) return res.type("text/xml").send(await phoneXml("This number is not enabled for Nivas phone assistance. Please contact your society administrator."));
      const conversation = actor ? await prisma.conversation.findFirst({ where: { societyId: actor.societyId, userId: actor.id, title: "Nivas AI phone call" }, orderBy: { updatedAt: "desc" } }) : null;
      if (actor && !conversation) return res.type("text/xml").send(await phoneXml("I couldn't reconnect this call. Please call again."));
      session = { conversationId: conversation?.id ?? null, actor, lastActivity: Date.now(), history: [] };
      phoneSessions.set(callId, session);
    }
    session.lastActivity = Date.now();
    let said = String(req.body.Speech ?? "").trim().slice(0, 5000);
    if (!said && (req.body.RecordUrl || req.body.RecordingUrl)) {
      try {
        said = (await transcribePhoneRecording(req)).slice(0, 5000);
      } catch (error) {
        console.error("Phone audio transcription failed", error instanceof Error ? error.message : "unknown error");
        return res.type("text/xml").send(await phoneXml("I couldn't process that audio. Please try speaking a little closer to your phone.", plivoActionUrl(req)));
      }
    }
    if (!said) return res.type("text/xml").send(await phoneXml("Sorry, I didn't catch that. Please say it again.", plivoActionUrl(req)));
    if (!session.actor) {
      const answer = await replyToGuestCaller(session, said);
      return res.type("text/xml").send(await phoneXml(answer, plivoActionUrl(req)));
    }
    const conversation = await prisma.conversation.findFirst({ where: { id: session.conversationId!, userId: session.actor.id, societyId: session.actor.societyId } });
    if (!conversation) return res.type("text/xml").send(await phoneXml("I couldn't reconnect this call. Please call again."));
    const language = phoneLanguage(said, session.language ?? conversation.language);
    session.language = language;
    if (conversation.language !== language) await prisma.conversation.update({ where: { id: conversation.id }, data: { language } });
    conversation.language = language;
    const pending = await prisma.aIActionLog.findFirst({ where: { actorId: session.actor.id, societyId: session.actor.societyId, conversationId: conversation.id, toolName: "submit_complaint", status: "AWAITING_CONFIRMATION" }, orderBy: { createdAt: "desc" } });
    if (pending && isPhoneAffirmative(said)) {
      await confirmPreparedAction(session.actor, pending.id);
      const answer = language === ConversationLanguage.HINGLISH ? "Aapki complaint society team ko submit kar di gayi hai. Ab main aapki kya madad kar sakti hoon?" : "Your concern has been submitted to your community team. What else can I help with?";
      return res.type("text/xml").send(await phoneXml(answer, plivoActionUrl(req)));
    }
    if (pending && isPhoneNegative(said)) {
      await prisma.aIActionLog.update({ where: { id: pending.id }, data: { status: "CANCELLED", finishedAt: new Date() } });
      const answer = language === ConversationLanguage.HINGLISH ? "Theek hai, complaint submit nahi hui. Aap kya badalna chahenge?" : "Okay, I haven't submitted it. What would you like to change?";
      return res.type("text/xml").send(await phoneXml(answer, plivoActionUrl(req)));
    }
    const clientMessageId = `plivo:${callId}:${Date.now()}`;
    const userMessage = await prisma.conversationMessage.create({ data: { conversationId: conversation.id, role: ConversationMessageRole.USER, content: said, language: conversation.language, clientMessageId } });
    const faq = language === ConversationLanguage.ENGLISH ? quickWhatsAppAnswer(said) : null;
    if (faq) {
      await prisma.conversationMessage.create({ data: { conversationId: conversation.id, role: ConversationMessageRole.ASSISTANT, content: faq, language: conversation.language, metadata: { provider: "Nivas FAQ", fastReply: true, surface: "phone" } } });
      return res.type("text/xml").send(await phoneXml(faq, plivoActionUrl(req)));
    }
    const result = await createAssistantReply(session.actor, conversation, userMessage.id, undefined, "phone");
    return res.type("text/xml").send(await phoneXml(result.message.content, plivoActionUrl(req)));
  } catch (error) { next(error); }
});

integrationsRouter.get("/voice/status", (_req, res) => {
  res.json({ configured: Boolean(process.env.VOICE_AGENT_TOOL_TOKEN?.trim()), provider: "Sarvam Voice Agents", telephony: "Plivo" });
});

integrationsRouter.get("/whatsapp/status", (_req, res) => {
  const required = ["WHATSAPP_VERIFY_TOKEN", "WHATSAPP_APP_SECRET", "WHATSAPP_ACCESS_TOKEN", "WHATSAPP_PHONE_NUMBER_ID"];
  res.json({ configured: required.every((name) => Boolean(process.env[name]?.trim())), provider: "Meta WhatsApp Cloud API", assistant: "Sarvam" });
});

integrationsRouter.get("/whatsapp/webhook", (req, res) => {
  const verifyToken = process.env.WHATSAPP_VERIFY_TOKEN?.trim();
  const mode = req.query["hub.mode"];
  const supplied = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (!verifyToken) return res.status(503).send("WhatsApp webhook is not configured");
  if (mode !== "subscribe" || typeof supplied !== "string" || typeof challenge !== "string" || !sameSecret(verifyToken, supplied)) return res.sendStatus(403);
  res.type("text/plain").send(challenge);
});

integrationsRouter.post("/whatsapp/webhook", async (req, res, next) => {
  try {
    const appSecret = process.env.WHATSAPP_APP_SECRET?.trim();
    const signature = req.header("x-hub-signature-256");
    if (!appSecret || !req.rawBody) return res.status(503).json({ error: "WhatsApp webhook is not configured" });
    const expected = `sha256=${createHmac("sha256", appSecret).update(req.rawBody).digest("hex")}`;
    if (!signature || !sameSecret(expected, signature)) return res.sendStatus(401);
    const payload = req.body as WhatsAppWebhook;
    const configuredPhoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID?.trim();
    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const value = change.value;
        if (configuredPhoneNumberId && value?.metadata?.phone_number_id && value.metadata.phone_number_id !== configuredPhoneNumberId) continue;
        for (const message of value?.messages ?? []) await handleWhatsAppMessage(message);
      }
    }
    res.sendStatus(200);
  } catch (error) { next(error); }
});

function normalizePhone(value: string) {
  const digits = value.replace(/\D/g, "");
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 11 && digits.startsWith("0")) return `+91${digits.slice(1)}`;
  if (digits.length === 12 && digits.startsWith("91")) return `+${digits}`;
  if (digits.length >= 11 && digits.length <= 15) return `+${digits}`;
  return null;
}

function authorized(request: Request) {
  const expected = process.env.VOICE_AGENT_TOOL_TOKEN?.trim();
  const supplied = typeof request.header === "function" ? request.header("authorization")?.replace(/^Bearer\s+/i, "") : undefined;
  if (!expected || !supplied) return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(supplied);
  return left.length === right.length && timingSafeEqual(left, right);
}

function sameSecret(leftValue: string, rightValue: string) {
  const left = Buffer.from(leftValue);
  const right = Buffer.from(rightValue);
  return left.length === right.length && timingSafeEqual(left, right);
}

function quickWhatsAppAnswer(text: string): string | null {
  const message = text.toLowerCase();
  if (/\b(fire|gas leak|exposed live wire|electric shock|trapped in (the )?lift|violence|immediate danger|emergency)\b/.test(message)) return "This portal is not an emergency service. If anyone is in immediate danger, contact local emergency services or building security now.";
  if (/\b(photo|picture|image|attach|attachment)\b/.test(message)) return "You can describe the concern here. To attach photos, please use the Nivas resident website.";
  if (/\b(ticket number|complaint number|priority)\b/.test(message)) return "Your complaint’s progress is available in the Nivas resident website. The community team handles internal routing details.";
  if (/\b(how|where).{0,30}\b(report|raise|submit).{0,30}\b(problem|complaint|concern)\b/.test(message) || /\b(report|raise) (a )?(problem|complaint|concern)\b/.test(message)) return "Tell me what happened and where. I’ll read it back and ask you to confirm before sending it to your community team.";
  if (/\b(when|how long|repair time|turnaround|sla)\b/.test(message)) return "I can’t promise a repair time. Your community team reviews the concern and shares progress through Nivas. For an expected timeline, contact your society administrator.";
  if (/\b(check|see|know).{0,30}\b(status|progress|update)\b/.test(message)) return "I can check your recent complaint status if you describe which issue you mean. You can also open My complaints in the Nivas resident website.";
  return null;
}

type WhatsAppMessage = { id: string; from: string; type: string; text?: { body?: string } };
type WhatsAppWebhook = { entry?: { changes?: { value?: { metadata?: { phone_number_id?: string }; messages?: WhatsAppMessage[] } }[] }[] };

async function sendWhatsAppText(to: string, body: string) {
  const token = process.env.WHATSAPP_ACCESS_TOKEN?.trim();
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID?.trim();
  const version = process.env.WHATSAPP_GRAPH_API_VERSION?.trim() || "v27.0";
  if (!token || !phoneNumberId) throw new Error("WhatsApp Cloud API is not configured");
  const response = await fetch(`https://graph.facebook.com/${version}/${phoneNumberId}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to, type: "text", text: { preview_url: false, body: body.slice(0, 4096) } }),
  });
  if (!response.ok) throw new Error(`WhatsApp reply failed (${response.status})`);
}

async function handleWhatsAppMessage(message: WhatsAppMessage) {
  const caller = normalizePhone(message.from);
  if (!caller) return;
  const residents = await prisma.user.findMany({ where: { role: Role.RESIDENT, phone: { not: null } }, select: { id: true, role: true, societyId: true, phone: true } });
  const matches = residents.filter((resident) => resident.phone && normalizePhone(resident.phone) === caller);
  if (matches.length !== 1) {
    await sendWhatsAppText(message.from, "This number is not uniquely linked to a Nivas resident account. Please contact your society administrator to register your mobile number.");
    return;
  }
  const resident = matches[0];
  const actor: SessionUser = { id: resident.id, role: Role.RESIDENT, societyId: resident.societyId };
  let conversation = await prisma.conversation.findFirst({ where: { societyId: actor.societyId, userId: actor.id, title: "Nivas AI on WhatsApp" }, orderBy: { updatedAt: "desc" } });
  if (!conversation) conversation = await prisma.conversation.create({ data: { societyId: actor.societyId, userId: actor.id, title: "Nivas AI on WhatsApp" } });
  const clientMessageId = `whatsapp:${message.id}`;
  const duplicate = await prisma.conversationMessage.findUnique({ where: { conversationId_clientMessageId: { conversationId: conversation.id, clientMessageId } } });
  if (duplicate) return;

  const text = message.type === "text" ? message.text?.body?.trim() : undefined;
  if (!text) {
    await sendWhatsAppText(message.from, "Please describe the concern in a text message. You can attach photos through the Nivas resident website.");
    return;
  }
  const userMessage = await prisma.conversationMessage.create({ data: { conversationId: conversation.id, role: ConversationMessageRole.USER, content: text, language: conversation.language, clientMessageId } });
  if (!conversation.title) await prisma.conversation.update({ where: { id: conversation.id }, data: { title: "Nivas AI on WhatsApp" } });

  const affirmative = /^(yes|yeah|yep|haan|ha|जी|हाँ|હા)[.!\s]*$/iu.test(text);
  const negative = /^(no|nope|nah|nahi|नहीं|ના)[.!\s]*$/iu.test(text);
  const pending = await prisma.aIActionLog.findFirst({ where: { actorId: actor.id, societyId: actor.societyId, conversationId: conversation.id, toolName: "submit_complaint", status: "AWAITING_CONFIRMATION" }, orderBy: { createdAt: "desc" } });
  if (affirmative && pending) {
    await confirmPreparedAction(actor, pending.id);
    const answer = "Your concern has been submitted to your community team. You can follow progress through your Nivas resident account.";
    await prisma.conversationMessage.create({ data: { conversationId: conversation.id, role: ConversationMessageRole.ASSISTANT, content: answer, language: conversation.language, metadata: { provider: "WhatsApp", confirmation: "yes" } } });
    await sendWhatsAppText(message.from, answer);
    return;
  }
  if (negative && pending) {
    await prisma.aIActionLog.update({ where: { id: pending.id }, data: { status: "CANCELLED", finishedAt: new Date() } });
    const answer = "Okay, I haven’t submitted that concern. You can describe it again whenever you’re ready.";
    await prisma.conversationMessage.create({ data: { conversationId: conversation.id, role: ConversationMessageRole.ASSISTANT, content: answer, language: conversation.language, metadata: { provider: "WhatsApp", confirmation: "no" } } });
    await sendWhatsAppText(message.from, answer);
    return;
  }
  const faq = quickWhatsAppAnswer(text);
  if (faq) {
    await prisma.conversationMessage.create({ data: { conversationId: conversation.id, role: ConversationMessageRole.ASSISTANT, content: faq, language: conversation.language, metadata: { provider: "Nivas FAQ", fastReply: true } } });
    await sendWhatsAppText(message.from, faq);
    return;
  }
  const result = await createAssistantReply(actor, conversation, userMessage.id, undefined, "whatsapp");
  await sendWhatsAppText(message.from, result.message.content);
}

const schema = z.object({
  callerPhone: z.string().min(8).max(24),
  interactionId: z.string().min(4).max(120),
  description: z.string().trim().min(10).max(5000),
  confirmed: z.literal(true),
});

/** Called by a configured Sarvam Voice Agent API tool only after spoken confirmation. */
integrationsRouter.post("/voice/complaints", async (req, res, next) => {
  try {
    if (!authorized(req)) return res.status(401).json({ error: "Voice integration is not configured" });
    const input = schema.parse(req.body);
    const caller = normalizePhone(input.callerPhone);
    console.info("Sarvam voice complaint request", { interactionId: input.interactionId, callerSuffix: caller?.slice(-4) ?? "invalid", descriptionLength: input.description.length });
    if (!caller) return res.status(400).json({ error: "The caller number is not valid" });

    const residents = await prisma.user.findMany({ where: { role: Role.RESIDENT, phone: { not: null } }, select: { id: true, role: true, societyId: true, phone: true, flatId: true } });
    const matches = residents.filter((resident) => resident.phone && normalizePhone(resident.phone) === caller);
    if (matches.length !== 1) return res.status(403).json({ accepted: false, code: matches.length ? "CALLER_AMBIGUOUS" : "CALLER_NOT_REGISTERED", message: "This phone number is not uniquely registered to a resident. Please contact your society administrator." });
    const resident = matches[0];
    if (!resident.flatId) return res.status(403).json({ accepted: false, code: "PROFILE_INCOMPLETE", message: "Your resident profile needs a flat before a complaint can be submitted." });

    const fingerprint = createHash("sha256").update(`sarvam-voice:${input.interactionId}`).digest("hex").slice(0, 32).split("");
    fingerprint[12] = "5";
    fingerprint[16] = ((parseInt(fingerprint[16], 16) & 0x3) | 0x8).toString(16);
    const submissionKey = `${fingerprint.slice(0, 8).join("")}-${fingerprint.slice(8, 12).join("")}-${fingerprint.slice(12, 16).join("")}-${fingerprint.slice(16, 20).join("")}-${fingerprint.slice(20).join("")}`;
    const existing = await prisma.ticket.findUnique({ where: { submissionKey }, select: { residentId: true, societyId: true, status: true } });
    if (existing) {
      if (existing.residentId !== resident.id || existing.societyId !== resident.societyId) return res.status(409).json({ accepted: false, message: "This call could not be matched to its resident profile." });
      return res.status(200).json({ accepted: true, status: existing.status, message: "Your concern has already been submitted to your community team." });
    }

    const startedAt = Date.now();
    const issues = await prisma.issueKnowledgeBase.findMany({ where: { societyId: resident.societyId, active: true }, include: { category: true, department: true } });
    const analysis = await analyzeComplaint(input.description, issues.map((issue) => ({ name: issue.name, category: issue.category.name, department: issue.department.name, description: issue.description })), { fast: true });
    console.info("Sarvam voice complaint analyzed", { interactionId: input.interactionId, analysisMs: Date.now() - startedAt, provider: analysis.provider, isFallback: analysis.isFallback, category: analysis.category });
    const category = await prisma.issueCategory.findFirst({ where: { societyId: resident.societyId, name: { equals: analysis.category, mode: "insensitive" } } });
    if (!category) return res.status(422).json({ accepted: false, code: "CATEGORY_UNCLEAR", message: "I couldn't match that concern to a community category. Please describe the area or issue once more." });
    const issue = issues.find((candidate) => candidate.categoryId === category.id && candidate.name.toLowerCase() === analysis.issueName?.toLowerCase());
    const department = issue?.department ?? issues.find((candidate) => candidate.categoryId === category.id && candidate.department.name.toLowerCase() === analysis.department.toLowerCase())?.department;
    if (!department) return res.status(422).json({ accepted: false, code: "TEAM_UNAVAILABLE", message: "I couldn't find the right community team for that issue. Please contact the society administrator." });

    const ticketNumberYear = new Date().getUTCFullYear();
    let ticket;
    try {
      ticket = await prisma.$transaction(async (tx) => {
        const duplicate = await tx.ticket.findUnique({ where: { submissionKey } });
        if (duplicate) return duplicate;
        const counter = await tx.ticketCounter.upsert({ where: { societyId_year: { societyId: resident.societyId, year: ticketNumberYear } }, create: { societyId: resident.societyId, year: ticketNumberYear, value: 1 }, update: { value: { increment: 1 } } });
        const created = await tx.ticket.create({ data: {
          ticketNumber: `NIV-${ticketNumberYear}-${String(counter.value).padStart(4, "0")}`, submissionKey, societyId: resident.societyId,
          residentId: resident.id, flatId: resident.flatId!, categoryId: category.id, issueId: issue?.id,
          customIssue: issue ? undefined : analysis.issueName ?? category.name, description: input.description, summary: analysis.summary,
          priority: analysis.priority ?? Priority.MEDIUM, departmentId: department.id, status: TicketStatus.SUBMITTED,
          updates: { create: { actorId: resident.id, status: TicketStatus.SUBMITTED, comment: "Complaint submitted by phone" } },
        } });
        await tx.aIAnalysis.create({ data: { ticketId: created.id, input: input.description, ...analysis, provider: analysis.provider, language: ConversationLanguage.ENGLISH } });
        return created;
      });
    } catch (error) {
      const duplicate = await prisma.ticket.findUnique({ where: { submissionKey }, select: { id: true, residentId: true, societyId: true, status: true } });
      if (!duplicate) throw error;
      if (duplicate.residentId !== resident.id || duplicate.societyId !== resident.societyId) return res.status(409).json({ accepted: false, message: "This call could not be matched to its resident profile." });
      return res.status(200).json({ accepted: true, status: duplicate.status, message: "Your concern has already been submitted to your community team." });
    }
    void triggerServiceOutboundCall(ticket.id, { reason: "voice_complaint" });
    res.status(201).json({ accepted: true, status: ticket.status, message: "Your concern has been submitted to your community team. They will review it and share updates through your resident account." });
  } catch (error) { next(error); }
});

integrationsRouter.get("/voice/outbound/status", (_req, res) => {
  res.json(outboundEnvStatus());
});

const outboundContextSchema = z.object({
  phoneNumber: z.string().min(8).max(24).optional(),
  callerPhone: z.string().min(8).max(24).optional(),
  user_phone_number: z.string().min(8).max(24).optional(),
  phone: z.string().min(8).max(24).optional(),
  to: z.string().min(8).max(24).optional(),
});

/** Called by the Sarvam Voice Agent "When the call starts" tool so one agent handles both inbound resident calls and outbound service dispatch calls. */
integrationsRouter.post("/voice/outbound-context", async (req, res, next) => {
  try {
    if (!authorized(req)) return res.status(401).json({ error: "Voice integration is not configured" });
    const input = outboundContextSchema.parse(req.body ?? {});
    const rawPhone = input.phoneNumber ?? input.callerPhone ?? input.user_phone_number ?? input.phone ?? input.to ?? "";
    const context = rawPhone ? await getOutboundDispatchContext(rawPhone) : null;
    console.info("Sarvam outbound context lookup", {
      phoneSuffix: rawPhone ? rawPhone.replace(/\D/g, "").slice(-4) : "none",
      bodyKeys: Object.keys((req.body ?? {}) as Record<string, unknown>),
      found: Boolean(context),
      ticketId: context?.ticketId ?? null,
    });
    if (!context) {
      return res.json({ mode: "inbound_resident", hasAssignment: false });
    }
    let openingLine = "";
    let agentInstruction = "";
    if (context.mode === "outbound_resident_update") {
      if (context.outcome === "booked") {
        openingLine = `Hello ${context.residentName}, this is Vrindavan Gardens calling back about your ${context.department} complaint: ${context.summary}. Good news — ${context.availabilitySummary ?? `${context.technicianName} is available and assigned to your complaint`}.`;
        agentInstruction = "THIS IS AN OUTBOUND CALLBACK TO THE RESIDENT WITH A CONFIRMED BOOKING. DO NOT ask for a new complaint. Immediately share openingLine, answer any quick question, thank them, and end the call. Do NOT call submit_nivas_phone_complaint.";
      } else {
        openingLine = `Hello ${context.residentName}, this is Vrindavan Gardens calling back about your ${context.department} complaint: ${context.summary}. Right now our ${context.department} technicians are busy. Here is their next availability: ${context.availabilitySummary}. Does any of these times work for you?`;
        agentInstruction = "THIS IS AN OUTBOUND CALLBACK TO THE RESIDENT WITH AVAILABILITY OPTIONS. DO NOT ask for a new complaint. Share openingLine clearly, ask which technician/time works for them, then call record_nivas_dispatch_response ONCE with accepted (true/false), eta (the chosen time), preferredProvider (the chosen technician name), and notes. WAIT for record_nivas_dispatch_response to return, THEN thank them and end the call.";
      }
    } else if (context.mode === "outbound_service_confirmation") {
      openingLine = `Hello ${context.technicianName}, this is Vrindavan Gardens calling back to confirm the ${context.department} job: ${context.summary} (registered flat: ${context.location}). The resident agreed to ${context.selectedSlot ?? "your suggested time"}. Please confirm this booking.`;
      agentInstruction = "THIS IS A FINAL BOOKING CONFIRMATION CALL TO A TECHNICIAN. DO NOT ask for a complaint. Immediately speak openingLine (always trust the exact flat/location stated in the complaint summary over the registered flat if they differ). Get a yes/no confirmation, call record_nivas_dispatch_response ONCE with accepted (true/false), eta, and notes. WAIT for record_nivas_dispatch_response to return, THEN thank them and end the call.";
    } else {
      openingLine = `Hello ${context.technicianName}, I am calling from Vrindavan Gardens regarding a ${context.priority} priority ${context.department} issue: ${context.summary}. Are you available to take this job right now? If yes, what is your ETA? If not, when will you be available next?`;
      agentInstruction = "THIS IS AN OUTBOUND DISPATCH CALL TO A SERVICE TECHNICIAN. DO NOT ask for a complaint. Immediately speak openingLine (if the summary specifies a flat number or area, always use that exact location). Ask if they are available right now (ETA) or if not, when they are available next. Once they reply, call record_nivas_dispatch_response ONCE with accepted (true if available now, false if unavailable), eta (arrival time OR next available time), and brief notes. WAIT for record_nivas_dispatch_response to return, THEN thank them and end the call.";
    }
    return res.json({
      mode: context.mode,
      hasAssignment: true,
      ticketId: context.ticketId,
      ticketNumber: context.ticketNumber,
      technicianName: context.technicianName,
      department: context.department,
      category: context.category,
      issue: context.issue,
      location: context.location,
      priority: context.priority,
      summary: context.summary,
      description: context.description,
      residentName: context.residentName,
      attemptNumber: context.attemptNumber,
      totalProviders: context.totalProviders,
      outcome: context.outcome,
      availabilitySummary: context.availabilitySummary,
      selectedSlot: context.selectedSlot,
      openingLine,
      agentInstruction,
    });
  } catch (error) { next(error); }
});

const outboundResultSchema = z.object({
  ticketId: z.string().min(1).max(120).optional(),
  phoneNumber: z.string().min(8).max(24).optional(),
  callerPhone: z.string().min(8).max(24).optional(),
  accepted: z.union([z.boolean(), z.string()]).optional(),
  eta: z.string().trim().max(120).optional(),
  preferredProvider: z.string().trim().max(120).optional(),
  notes: z.string().trim().max(1000).optional(),
});

/** Called by the Sarvam Voice Agent after briefing a service staff member or calling back a resident. */
integrationsRouter.post("/voice/outbound-result", async (req, res, next) => {
  try {
    if (!authorized(req)) return res.status(401).json({ error: "Voice integration is not configured" });
    const input = outboundResultSchema.parse(req.body ?? {});
    const rawPhone = input.phoneNumber ?? input.callerPhone ?? "";
    const context = rawPhone ? await getOutboundDispatchContext(rawPhone) : null;
    const targetTicketId = input.ticketId || context?.ticketId;
    if (!targetTicketId) return res.status(404).json({ ok: false, message: "No matching dispatch ticket found." });

    const ticket = await prisma.ticket.findUnique({ where: { id: targetTicketId }, select: { id: true, societyId: true, residentId: true, status: true, ticketNumber: true } });
    if (!ticket) return res.status(404).json({ ok: false, message: "Ticket not found." });

    const acceptedFlag = input.accepted === true || (typeof input.accepted === "string" && /^(true|yes|haan|han|ok|accepted|confirmed|available)$/i.test(input.accepted.trim()));
    console.info("Sarvam outbound result received", { ticketId: ticket.id, mode: context?.mode ?? "unknown", acceptedFlag, eta: input.eta ?? null, phoneSuffix: rawPhone ? rawPhone.replace(/\D/g, "").slice(-4) : "none" });

    // Branch 1: Resident callback approving/declining a suggested future slot.
    if (context?.mode === "outbound_resident_update") {
      if (context.outcome === "booked") {
        if (rawPhone) clearPendingDispatch(rawPhone);
        return res.json({ ok: true, status: ticket.status, nextAction: "completed", message: "Resident notified of booking." });
      }
      const next = await confirmResidentSelectedSlot(ticket.id, rawPhone, acceptedFlag, input.preferredProvider, input.eta, input.notes);
      await prisma.ticketUpdate.create({
        data: {
          ticketId: ticket.id,
          actorId: ticket.residentId,
          comment: acceptedFlag
            ? `Resident approved slot${input.eta ? ` (${input.eta})` : ""}${next.providerName ? ` with ${next.providerName}` : ""}. Calling technician to confirm.`
            : "Resident declined the proposed technician timings.",
        },
      });
      return res.json({ ok: true, status: ticket.status, ...next });
    }

    const normalizedPhone = rawPhone ? normalizePhone(rawPhone) : null;
    const authorities = normalizedPhone
      ? await prisma.user.findMany({ where: { societyId: ticket.societyId, role: Role.AUTHORITY, phone: { not: null } }, select: { id: true, name: true, phone: true } })
      : [];
    const authority = authorities.find((item) => item.phone && normalizePhone(item.phone) === normalizedPhone)
      ?? (context?.authorityId ? await prisma.user.findFirst({ where: { id: context.authorityId, societyId: ticket.societyId }, select: { id: true, name: true, phone: true } }) : null);
    if (!authority) return res.status(403).json({ ok: false, message: "Service staff member not found for this ticket." });

    const technicianLabel = context?.technicianName ?? authority.name;
    const nextStatus = acceptedFlag && ([TicketStatus.SUBMITTED, TicketStatus.UNDER_REVIEW, TicketStatus.ASSIGNED, TicketStatus.REOPENED] as TicketStatus[]).includes(ticket.status)
      ? TicketStatus.IN_PROGRESS
      : undefined;

    const commentParts = [
      context?.mode === "outbound_service_confirmation"
        ? (acceptedFlag ? `${technicianLabel} confirmed the scheduled booking.` : `${technicianLabel} could not confirm the scheduled booking.`)
        : (acceptedFlag ? `${technicianLabel} is available and confirmed work on this issue.` : `${technicianLabel} is currently unavailable.`),
      input.eta ? (acceptedFlag ? `ETA: ${input.eta}.` : `Next available: ${input.eta}.`) : null,
      input.notes ? input.notes : null,
    ].filter(Boolean);

    await prisma.$transaction(async (tx) => {
      if (nextStatus) {
        const isAuthorityUser = await tx.user.findFirst({ where: { id: authority.id, role: Role.AUTHORITY }, select: { id: true } });
        if (isAuthorityUser) {
          const activeAssignment = await tx.ticketAssignment.findFirst({ where: { ticketId: ticket.id, authorityId: authority.id, endedAt: null } });
          if (!activeAssignment) {
            await tx.ticketAssignment.create({ data: { ticketId: ticket.id, authorityId: authority.id, assignedBy: "sarvam-outbound" } });
          }
        }
        await tx.ticket.update({ where: { id: ticket.id }, data: { status: nextStatus } });
      }
      await tx.ticketUpdate.create({ data: { ticketId: ticket.id, actorId: authority.id, status: nextStatus, comment: commentParts.join(" ").slice(0, 1000) } });
      await tx.appNotification.create({
        data: {
          societyId: ticket.societyId,
          userId: ticket.residentId,
          ticketId: ticket.id,
          type: "STATUS_UPDATE",
          title: acceptedFlag ? "Service team confirmed" : "Checking another technician",
          body: acceptedFlag
            ? `${technicianLabel} confirmed work on your concern${input.eta ? ` (ETA: ${input.eta})` : ""}.`
            : `${technicianLabel} is unavailable${input.eta ? ` (next available: ${input.eta})` : ""}. Checking the next available technician.`,
          link: `/tickets/${ticket.id}`,
        },
      });
    });

    const transition = await advanceDispatchAfterProviderResponse(ticket.id, rawPhone, acceptedFlag, input.eta, input.notes);
    res.json({ ok: true, status: nextStatus ?? ticket.status, ...transition });
  } catch (error) { next(error); }
});
