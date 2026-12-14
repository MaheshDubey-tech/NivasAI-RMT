import OpenAI from "openai";
import { ConversationMessageRole, type Conversation, type ConversationMessage } from "@prisma/client";
import { prisma } from "../lib/prisma";
import type { SessionUser } from "../middleware/auth";
import { getOpenAIClient, currentTextModel } from "./client";
import { assistantInstructions } from "./prompts";
import { executeReadTool, isConfirmationTool, openAIToolsForRole, prepareConfirmedTool } from "./tools";

type StoredMessage = Pick<ConversationMessage, "role" | "content" | "toolName" | "toolCallId" | "metadata">;
type PendingAction = { id: string; toolName: string; status: string; preview?: unknown; arguments?: unknown };

function toResponseInput(messages: StoredMessage[]): OpenAI.Responses.ResponseInputItem[] {
  const items: unknown[] = [];
  for (const message of messages) {
    const metadata = message.metadata && typeof message.metadata === "object" && !Array.isArray(message.metadata) ? message.metadata as Record<string, unknown> : null;
    if (message.role === ConversationMessageRole.ASSISTANT && metadata?.type === "function_call" && message.toolCallId && message.toolName) {
      items.push({ type: "function_call", call_id: message.toolCallId, name: message.toolName, arguments: String(metadata.arguments ?? "{}") });
    } else if (message.role === ConversationMessageRole.TOOL && message.toolCallId) {
      items.push({ type: "function_call_output", call_id: message.toolCallId, output: message.content });
    } else if (message.role === ConversationMessageRole.USER || message.role === ConversationMessageRole.ASSISTANT) {
      if (message.content) items.push({ role: message.role.toLowerCase(), content: message.content });
    }
  }
  return items as OpenAI.Responses.ResponseInputItem[];
}

export async function createAssistantReply(actor: SessionUser, conversation: Conversation, messageId: string): Promise<{ message: ConversationMessage; pendingActions: PendingAction[] }> {
  const client = getOpenAIClient();
  if (!client) throw Object.assign(new Error("Live Nivas AI is not configured. Add OPENAI_API_KEY on the backend. You can still submit a complaint using the standard form."), { statusCode: 503, code: "AI_NOT_CONFIGURED" });
  const pendingActions: PendingAction[] = [];
  const maxToolCalls = Math.max(1, Math.min(8, Number(process.env.AI_MAX_TOOL_CALLS ?? 5)));
  let toolCallsUsed = 0;
  let messages = await prisma.conversationMessage.findMany({ where: { conversationId: conversation.id }, orderBy: { createdAt: "asc" }, take: 80 });
  let input = toResponseInput(messages);
  let responseText = "";

  for (let round = 0; round <= maxToolCalls; round++) {
    const response = await client.responses.create({
      model: currentTextModel(),
      instructions: assistantInstructions(actor.role, conversation.language),
      input,
      tools: openAIToolsForRole(actor.role),
      tool_choice: "auto",
      store: false,
    });
    const calls = response.output.filter((item) => item.type === "function_call");
    if (!calls.length) {
      responseText = response.output_text.trim();
      break;
    }
    if (toolCallsUsed + calls.length > maxToolCalls) {
      responseText = "I reached the safe limit for actions in one turn. Please send a follow-up message to continue.";
      break;
    }
    for (const call of calls) {
      toolCallsUsed += 1;
      const callContent = { type: "function_call", arguments: call.arguments };
      await prisma.conversationMessage.create({ data: { conversationId: conversation.id, role: ConversationMessageRole.ASSISTANT, content: "", language: conversation.language, toolName: call.name, toolCallId: call.call_id, metadata: callContent } });
      let result: unknown;
      try {
        if (isConfirmationTool(call.name)) {
          const prepared = await prepareConfirmedTool(actor, call.name, call.arguments, call.call_id, conversation.id);
          result = prepared;
          if (prepared.pendingAction) pendingActions.push({ id: prepared.pendingAction, toolName: prepared.toolName, status: prepared.status, preview: prepared.preview, arguments: prepared.arguments });
        } else result = await executeReadTool(actor, call.name, call.arguments, call.call_id);
      } catch (error) {
        result = { error: error instanceof Error ? error.message : "Tool execution failed" };
      }
      const output = JSON.stringify(result);
      await prisma.conversationMessage.create({ data: { conversationId: conversation.id, role: ConversationMessageRole.TOOL, content: output, language: conversation.language, toolName: call.name, toolCallId: call.call_id, metadata: { type: "function_call_output" } } });
      input = [
        ...input,
        { type: "function_call", call_id: call.call_id, name: call.name, arguments: call.arguments },
        { type: "function_call_output", call_id: call.call_id, output },
      ] as OpenAI.Responses.ResponseInputItem[];
    }
  }

  if (!responseText) responseText = "I couldn't produce a clear answer. Please rephrase your request, or use the standard complaint form.";
  const assistantMessage = await prisma.conversationMessage.create({ data: { conversationId: conversation.id, role: ConversationMessageRole.ASSISTANT, content: responseText, language: conversation.language, metadata: { model: currentTextModel(), pendingActionIds: pendingActions.map((action) => action.id) } } });
  return { message: assistantMessage, pendingActions };
}

export async function conversationPayload(actor: SessionUser, conversationId: string) {
  const conversation = await prisma.conversation.findFirst({ where: { id: conversationId, societyId: actor.societyId, userId: actor.id }, include: { messages: { orderBy: { createdAt: "asc" }, take: 200 }, ticket: { select: { id: true, ticketNumber: true, status: true } }, actions: { where: { status: "AWAITING_CONFIRMATION" }, select: { id: true, toolName: true, status: true, arguments: true, result: true }, orderBy: { createdAt: "asc" } } } });
  if (!conversation) return null;
  return { ...conversation, pendingActions: conversation.actions.map((action) => ({ id: action.id, toolName: action.toolName, status: action.status, arguments: action.arguments, preview: action.result })), messages: conversation.messages.filter((message) => message.role !== ConversationMessageRole.TOOL && !(message.role === ConversationMessageRole.ASSISTANT && message.toolCallId)) };
}
