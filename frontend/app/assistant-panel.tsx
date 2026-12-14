"use client";

import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import { Bot, Check, LoaderCircle, Mic, Plus, Send, Sparkles, Square, Volume2 } from "lucide-react";

type Language = "ENGLISH" | "HINDI" | "HINGLISH";
type Message = { id: string; role: "USER" | "ASSISTANT"; content: string; createdAt: string };
type Conversation = { id: string; title: string | null; language: Language; messages: Message[]; pendingActions?: Pending[] };
type Pending = { id: string; toolName: string; status: string; preview?: unknown; arguments?: unknown };

export default function AssistantPanel({ role, name }: { role: string; name: string }) {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [conversation, setConversation] = useState<Conversation | null>(null);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState<Pending[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [voiceState, setVoiceState] = useState<"idle" | "connecting" | "live">("idle");
  const [voiceText, setVoiceText] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const voiceIdRef = useRef<string | null>(null);
  const voiceTranscriptRef = useRef({ user: "", assistant: "" });

  async function refreshList(preferId?: string) {
    const rows = await api<Omit<Conversation, "messages">[]>("assistant/conversations");
    setConversations(rows as Conversation[]);
    const targetId = preferId ?? conversation?.id ?? rows[0]?.id;
    if (targetId) { const next = await api<Conversation>(`assistant/conversations/${targetId}`); setConversation(next); setPending(next.pendingActions ?? []); }
    else { setConversation(null); setPending([]); }
  }
  useEffect(() => { void refreshList().catch((e) => setError(e.message)); /* load once */ }, []);
  useEffect(() => { scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" }); }, [conversation?.messages.length, pending.length]);

  async function newConversation(language: Language = "ENGLISH") {
    const created = await api<Conversation>("assistant/conversations", { method: "POST", body: JSON.stringify({ language }) });
    setConversation(created); setPending([]); setError(""); await refreshList(created.id);
  }
  async function setLanguage(language: Language) {
    if (!conversation) return newConversation(language);
    const updated = await api<Conversation>(`assistant/conversations/${conversation.id}`, { method: "PATCH", body: JSON.stringify({ language }) });
    setConversation(updated);
  }
  async function send(event?: React.FormEvent) {
    event?.preventDefault();
    const content = draft.trim();
    if (!content || busy) return;
    setError(""); setDraft(""); setBusy(true);
    try {
      const active = conversation ?? await api<Conversation>("assistant/conversations", { method: "POST", body: JSON.stringify({ language: "ENGLISH" }) });
      setConversation(active);
      await api("assistant/conversations/" + active.id + "/messages", { method: "POST", body: JSON.stringify({ content, clientMessageId: crypto.randomUUID() }) }).then((result: any) => setPending(result.pendingActions ?? []));
      await refreshList(active.id);
    } catch (e) { setError(e instanceof Error ? e.message : "The assistant could not respond."); setDraft(content); }
    finally { setBusy(false); }
  }
  async function confirmAction(action: Pending) {
    setError(""); setBusy(true);
    try {
      await api(`assistant/actions/${action.id}/confirm`, { method: "POST", body: JSON.stringify({}) });
      setPending((items) => items.filter((item) => item.id !== action.id));
      await refreshList(conversation?.id);
    } catch (e) { setError(e instanceof Error ? e.message : "Action could not be completed."); }
    finally { setBusy(false); }
  }
  async function stopVoice() {
    pcRef.current?.close(); pcRef.current = null;
    streamRef.current?.getTracks().forEach((track) => track.stop()); streamRef.current = null;
    if (voiceIdRef.current) {
      const id = voiceIdRef.current;
      void api(`assistant/voice-sessions/${id}`, { method: "PATCH", body: JSON.stringify({ status: "ENDED", transcript: voiceTranscriptRef.current }) }).then(() => refreshList(conversation?.id)).catch(() => {});
    }
    voiceIdRef.current = null; setVoiceState("idle");
  }
  async function startVoice() {
    if (!conversation || voiceState !== "idle") return;
    setError(""); setVoiceState("connecting"); setVoiceText(""); voiceTranscriptRef.current = { user: "", assistant: "" };
    try {
      const session = await api<{ voiceSessionId: string; clientSecret: string; model: string }>(`assistant/conversations/${conversation.id}/voice-sessions`, { method: "POST", body: JSON.stringify({}) });
      voiceIdRef.current = session.voiceSessionId;
      const pc = new RTCPeerConnection(); pcRef.current = pc;
      const audio = document.createElement("audio"); audio.autoplay = true; audio.setAttribute("playsinline", "true");
      pc.ontrack = (event) => { audio.srcObject = event.streams[0]; };
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true }); streamRef.current = stream;
      stream.getTracks().forEach((track) => pc.addTrack(track, stream));
      const channel = pc.createDataChannel("oai-events");
      channel.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          if (data.type === "conversation.item.input_audio_transcription.completed") voiceTranscriptRef.current.user += `${voiceTranscriptRef.current.user ? "\n" : ""}${data.transcript ?? ""}`;
          if (data.type === "response.audio_transcript.done") voiceTranscriptRef.current.assistant += `${voiceTranscriptRef.current.assistant ? "\n" : ""}${data.transcript ?? ""}`;
          if (data.type === "conversation.item.input_audio_transcription.completed" || data.type === "response.audio_transcript.done") setVoiceText((text) => `${text}${text ? "\n" : ""}${data.transcript ?? ""}`);
        } catch { /* Ignore non-JSON protocol events. */ }
      };
      const offer = await pc.createOffer(); await pc.setLocalDescription(offer);
      const response = await fetch("https://api.openai.com/v1/realtime/calls", { method: "POST", headers: { Authorization: `Bearer ${session.clientSecret}`, "Content-Type": "application/sdp" }, body: offer.sdp });
      if (!response.ok) throw new Error("Live voice connection failed. Check backend OpenAI configuration.");
      await pc.setRemoteDescription({ type: "answer", sdp: await response.text() });
      await api(`assistant/voice-sessions/${session.voiceSessionId}`, { method: "PATCH", body: JSON.stringify({ status: "CONNECTED" }) });
      setVoiceState("live");
    } catch (e) { await stopVoice(); setError(e instanceof Error ? e.message : "Microphone or voice connection is unavailable."); }
  }

  const title = role === "ADMIN" ? "Administrator assistant" : role === "AUTHORITY" ? "Authority assistant" : "Your Nivas assistant";
  const starter = role === "ADMIN" ? ["Show me urgent open complaints", "Which department has the most pending work?", "Assign complaint NIV-2026-0001 to an authority"] : role === "AUTHORITY" ? ["Show my assigned tasks", "What needs attention first?", "Add a progress update to my task"] : ["Help me report a problem", "Check the status of my complaints", "Is anyone else reporting a similar issue?"];

  return <section className="mx-auto flex min-h-[calc(100vh-180px)] max-w-6xl flex-col gap-5 text-slate-800">
    <header className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#e9e7e0] bg-white px-5 py-4 shadow-sm"><div className="flex items-center gap-3"><div className="grid h-11 w-11 place-items-center rounded-2xl bg-[#e9f1e9] text-[#496f57]"><Sparkles size={20}/></div><div><p className="text-xs font-semibold uppercase tracking-[.16em] text-[#718172]">NIVAS AI · {role}</p><h1 className="text-xl font-semibold">{title}</h1></div></div><div className="flex items-center gap-2"><select aria-label="Assistant language" className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm" value={conversation?.language ?? "ENGLISH"} onChange={(e) => void setLanguage(e.target.value as Language)}><option value="ENGLISH">English</option><option value="HINDI">हिन्दी</option><option value="HINGLISH">Hinglish</option></select><button onClick={() => void newConversation()} className="flex items-center gap-2 rounded-xl bg-[#213d36] px-3 py-2 text-sm font-medium text-white"><Plus size={16}/> New chat</button></div></header>
    <div className="grid min-h-[560px] flex-1 gap-4 lg:grid-cols-[240px_minmax(0,1fr)]">
      <aside className="hidden overflow-hidden rounded-2xl border border-[#e9e7e0] bg-white lg:block"><div className="border-b border-slate-100 px-4 py-3 text-xs font-semibold uppercase tracking-wider text-slate-400">Recent chats</div><div className="max-h-[65vh] overflow-auto p-2">{conversations.map((item) => <button key={item.id} onClick={() => { setPending([]); void refreshList(item.id); }} className={`mb-1 block w-full truncate rounded-xl px-3 py-3 text-left text-sm ${conversation?.id === item.id ? "bg-[#edf3ed] font-medium text-[#315842]" : "hover:bg-slate-50"}`}>{item.title ?? "New conversation"}</button>)}{!conversations.length && <p className="p-3 text-sm text-slate-400">Your chats will appear here.</p>}</div></aside>
      <div className="flex min-h-[560px] flex-col overflow-hidden rounded-2xl border border-[#e9e7e0] bg-[#fbfaf7] shadow-sm">
        <div ref={scrollRef} className="flex-1 space-y-5 overflow-y-auto p-4 sm:p-7">{conversation?.messages.map((message) => <div key={message.id} className={`flex gap-3 ${message.role === "USER" ? "justify-end" : "justify-start"}`}>{message.role === "ASSISTANT" && <div className="mt-1 grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-[#e9f1e9] text-[#496f57]"><Bot size={17}/></div>}<div className={`max-w-[88%] whitespace-pre-wrap rounded-2xl px-4 py-3 text-sm leading-6 sm:max-w-[78%] ${message.role === "USER" ? "rounded-br-md bg-[#24443b] text-white" : "rounded-bl-md border border-[#eeece6] bg-white text-slate-700"}`}>{message.content}</div></div>)}
          {!conversation?.messages.length && <div className="mx-auto mt-10 max-w-xl text-center"><div className="mx-auto mb-4 grid h-14 w-14 place-items-center rounded-2xl bg-[#e9f1e9] text-[#496f57]"><Sparkles/></div><h2 className="text-2xl font-semibold">Hello, {name.split(" ")[0]}.</h2><p className="mt-2 text-sm text-slate-500">Ask me about your community. I can look up real records and prepare actions for your confirmation.</p><div className="mt-6 grid gap-2 sm:grid-cols-2">{starter.map((text) => <button key={text} onClick={() => setDraft(text)} className="rounded-xl border border-[#e9e7e0] bg-white px-3 py-3 text-left text-sm hover:border-[#a9c1ae]">{text}</button>)}</div></div>}
          {busy && <div className="flex items-center gap-2 text-sm text-slate-500"><LoaderCircle className="animate-spin" size={16}/> Nivas AI is checking…</div>}
          {pending.map((action) => <div key={action.id} className="ml-10 max-w-lg rounded-2xl border border-amber-200 bg-amber-50 p-4"><div className="text-sm font-semibold text-amber-950">Please confirm: {action.toolName.replaceAll("_", " ")}</div><pre className="mt-2 max-h-36 overflow-auto whitespace-pre-wrap text-xs text-amber-900">{JSON.stringify(action.preview ?? action.arguments, null, 2)}</pre><button disabled={busy} onClick={() => void confirmAction(action)} className="mt-3 flex items-center gap-2 rounded-lg bg-[#24443b] px-3 py-2 text-sm font-medium text-white disabled:opacity-50"><Check size={15}/> Confirm action</button></div>)}
          {voiceText && <div className="ml-10 max-w-lg whitespace-pre-wrap rounded-xl bg-white p-3 text-xs text-slate-500">Live voice transcript<br/>{voiceText}</div>}
        </div>
        {error && <div role="alert" className="mx-4 mb-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div>}
        <form onSubmit={send} className="border-t border-[#ebe9e3] bg-white p-3 sm:p-4"><div className="flex items-end gap-2 rounded-2xl border border-[#e6e4de] bg-[#fbfaf8] p-2"><textarea value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); } }} placeholder="Ask Nivas AI anything…" rows={1} className="max-h-32 min-h-11 flex-1 resize-y bg-transparent px-3 py-3 text-sm outline-none"/><button type="button" disabled={!conversation || voiceState === "connecting"} onClick={() => voiceState === "live" ? void stopVoice() : void startVoice()} title={voiceState === "live" ? "End voice chat" : "Start live voice"} className={`grid h-10 w-10 shrink-0 place-items-center rounded-xl ${voiceState === "live" ? "bg-red-100 text-red-700" : "text-slate-500 hover:bg-slate-200"}`}>{voiceState === "live" ? <Square size={16}/> : voiceState === "connecting" ? <LoaderCircle className="animate-spin" size={17}/> : <Mic size={18}/>}</button><button disabled={!draft.trim() || busy} className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-[#24443b] text-white disabled:opacity-40" aria-label="Send"><Send size={17}/></button></div><div className="flex justify-between px-2 pt-2 text-[11px] text-slate-400"><span>{voiceState === "live" ? <><Volume2 size={12} className="mr-1 inline"/>Voice is conversational; use text for live records and confirmed actions.</> : "AI uses your role’s permitted records. Voice transcripts save to this chat."}</span><span>Enter to send · Shift+Enter for a new line</span></div></form>
      </div>
    </div>
  </section>;
}
