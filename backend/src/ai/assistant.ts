import { ConversationMessageRole, Role, type Conversation, type ConversationMessage } from "@prisma/client";
import { prisma } from "../lib/prisma";
import type { SessionUser } from "../middleware/auth";
import { sarvamChatRequest, currentTextModel, currentPhoneModel } from "./client";
import { assistantInstructions } from "./prompts";
import { executeReadTool, isConfirmationTool, sarvamToolsForRole, prepareConfirmedTool } from "./tools";

type StoredMessage = Pick<ConversationMessage, "role" | "content" | "toolName" | "toolCallId" | "metadata">;
type PendingAction = { id: string; toolName: string; status: string; preview?: unknown; arguments?: unknown };
type ToolCall = { id: string; name: string; arguments: string };
type ChatMessage = { role: "system" | "user" | "assistant"; content: string | null; tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[] } | { role: "tool"; tool_call_id: string; content: string };

function toChatMessages(messages: StoredMessage[]): ChatMessage[] {
  const items: ChatMessage[] = [];
  for (const message of messages) {
    const metadata = message.metadata && typeof message.metadata === "object" && !Array.isArray(message.metadata) ? message.metadata as Record<string, unknown> : null;
    if (message.role === ConversationMessageRole.ASSISTANT && metadata?.type === "function_call" && message.toolCallId && message.toolName) {
      items.push({ role: "assistant", content: null, tool_calls: [{ id: message.toolCallId, type: "function", function: { name: message.toolName, arguments: String(metadata.arguments ?? "{}") } }] });
    } else if (message.role === ConversationMessageRole.TOOL && message.toolCallId) {
      items.push({ role: "tool", tool_call_id: message.toolCallId, content: message.content });
    } else if (message.role === ConversationMessageRole.USER || message.role === ConversationMessageRole.ASSISTANT) {
      if (message.content) items.push({ role: message.role.toLowerCase() as "user" | "assistant", content: message.content });
    }
  }
  return items;
}

type SarvamCompletion = { choices?: { message?: { content?: string | null; tool_calls?: { id: string; function: { name: string; arguments: string } }[] } }[]; error?: { message?: string } };
type SarvamChunk = { choices?: { delta?: { content?: string | null; tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[] }; finish_reason?: string | null }[] };

export function hideAdminOnlyFields(value: unknown, role: Role): unknown {
  if (role === Role.ADMIN || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => hideAdminOnlyFields(item, role));
  return Object.fromEntries(Object.entries(value).filter(([key]) => !["ticketNumber", "ticketId", "priority"].includes(key)).map(([key, item]) => [key, hideAdminOnlyFields(item, role)]));
}

export async function createAssistantReply(actor: SessionUser, conversation: Conversation, _messageId: string, onTextDelta?: (delta: string) => void, surface: "web" | "whatsapp" | "phone" = "web"): Promise<{ message: ConversationMessage; pendingActions: PendingAction[] }> {
  const pendingActions: PendingAction[] = [];
  const maxToolCalls = surface === "phone" ? 2 : Math.max(1, Math.min(8, Number(process.env.AI_MAX_TOOL_CALLS ?? 5)));
  const model = surface === "phone" ? currentPhoneModel() : currentTextModel();
  let toolCallsUsed = 0;
  let responseText = "";

  for (let round = 0; round <= maxToolCalls; round++) {
    const stored = surface === "phone"
      ? (await prisma.conversationMessage.findMany({ where: { conversationId: conversation.id }, orderBy: { createdAt: "desc" }, take: 16 })).reverse()
      : await prisma.conversationMessage.findMany({ where: { conversationId: conversation.id }, orderBy: { createdAt: "asc" }, take: 80 });
    const messages: ChatMessage[] = [{ role: "system", content: assistantInstructions(actor.role as Role, conversation.language, surface) }, ...toChatMessages(stored)];
    let toolCalls: ToolCall[] = [];
    const response = await sarvamChatRequest({ model, messages, tools: sarvamToolsForRole(actor.role), tool_choice: "auto", max_tokens: surface === "phone" ? 220 : 1800, stream: Boolean(onTextDelta) });
    if (!response.ok) {
      const problem = await response.json().catch(() => ({})) as { error?: { message?: string }; detail?: string };
      throw Object.assign(new Error(problem.error?.message ?? problem.detail ?? `Sarvam chat request failed (${response.status}).`), { statusCode: response.status, code: response.status === 403 ? "SARVAM_INVALID_KEY" : "SARVAM_REQUEST_FAILED" });
    }

    if (onTextDelta) {
      if (!response.body) throw new Error("Sarvam stream returned no response body.");
      const calls = new Map<number, { id: string; name: string; arguments: string }>();
      const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = "";
      while (true) {
        const { value, done } = await reader.read(); buffer += decoder.decode(value, { stream: !done });
        const blocks = buffer.split("\n\n"); buffer = blocks.pop() ?? "";
        for (const block of blocks) {
          const line = block.split("\n").find((entry) => entry.startsWith("data: "));
          if (!line) continue;
          const raw = line.slice(6); if (raw === "[DONE]") continue;
          const chunk = JSON.parse(raw) as SarvamChunk; const choice = chunk.choices?.[0]; if (!choice) continue;
          if (choice.delta?.content) { responseText += choice.delta.content; onTextDelta(choice.delta.content); }
          for (const delta of choice.delta?.tool_calls ?? []) {
            const call = calls.get(delta.index) ?? { id: "", name: "", arguments: "" };
            if (delta.id) call.id = delta.id;
            if (delta.function?.name) call.name += delta.function.name;
            if (delta.function?.arguments) call.arguments += delta.function.arguments;
            calls.set(delta.index, call);
          }
          if (choice.finish_reason) toolCalls = [...calls.values()].filter((call) => call.id && call.name);
        }
        if (done) break;
      }
    } else {
      const completion = await response.json() as SarvamCompletion;
      const message = completion.choices?.[0]?.message;
      responseText = message?.content ?? "";
      toolCalls = (message?.tool_calls ?? []).map((call) => ({ id: call.id, name: call.function.name, arguments: call.function.arguments }));
    }

    if (!toolCalls.length) break;
    responseText = "";
    if (toolCallsUsed + toolCalls.length > maxToolCalls) { responseText = "I reached the safe limit for actions in one turn. Please send a follow-up message to continue."; break; }
    for (const call of toolCalls) {
      toolCallsUsed += 1;
      await prisma.conversationMessage.create({ data: { conversationId: conversation.id, role: ConversationMessageRole.ASSISTANT, content: "", language: conversation.language, toolName: call.name, toolCallId: call.id, metadata: { type: "function_call", arguments: call.arguments } } });
      let result: unknown;
      try {
        if (isConfirmationTool(call.name)) {
          const prepared = await prepareConfirmedTool(actor, call.name, call.arguments, call.id, conversation.id);
          result = prepared;
          if (prepared.pendingAction) pendingActions.push({ id: prepared.pendingAction, toolName: prepared.toolName, status: prepared.status, preview: prepared.preview, arguments: prepared.arguments });
        } else result = await executeReadTool(actor, call.name, call.arguments, call.id);
      } catch (error) { result = { error: error instanceof Error ? error.message : "Tool execution failed" }; }
      await prisma.conversationMessage.create({ data: { conversationId: conversation.id, role: ConversationMessageRole.TOOL, content: JSON.stringify(hideAdminOnlyFields(result, actor.role)), language: conversation.language, toolName: call.name, toolCallId: call.id, metadata: { type: "function_call_output" } } });
    }
  }

  if (!responseText) responseText = "I couldn't produce a clear answer. Please rephrase your request, or use the standard complaint form.";
  if (surface === "whatsapp" && pendingActions.length) responseText += "\n\nReply YES to submit this complaint, or NO to cancel.";
  if (surface === "phone" && pendingActions.length) responseText += " Please say yes to submit it, or no to cancel.";
  const assistantMessage = await prisma.conversationMessage.create({ data: { conversationId: conversation.id, role: ConversationMessageRole.ASSISTANT, content: responseText, language: conversation.language, metadata: { model, provider: "Sarvam", pendingActionIds: pendingActions.map((action) => action.id), surface } } });
  return { message: assistantMessage, pendingActions: hideAdminOnlyFields(pendingActions, actor.role) as PendingAction[] };
}

export async function conversationPayload(actor: SessionUser, conversationId: string) {
  const conversation = await prisma.conversation.findFirst({ where: { id: conversationId, societyId: actor.societyId, userId: actor.id }, include: { messages: { orderBy: { createdAt: "asc" }, take: 200 }, ticket: { select: { id: true, ticketNumber: true, status: true } }, actions: { where: { status: "AWAITING_CONFIRMATION" }, select: { id: true, toolName: true, status: true, arguments: true, result: true }, orderBy: { createdAt: "asc" } } } });
  if (!conversation) return null;
  const { ticket: _ticket, ticketId: _ticketId, ...publicConversation } = conversation;
  const pendingActions = conversation.actions.map((action) => ({ id: action.id, toolName: action.toolName, status: action.status, arguments: action.arguments, preview: action.result }));
  return { ...publicConversation, pendingActions: hideAdminOnlyFields(pendingActions, actor.role), messages: conversation.messages.filter((message) => message.role !== ConversationMessageRole.TOOL && !(message.role === ConversationMessageRole.ASSISTANT && message.toolCallId)) };
}
