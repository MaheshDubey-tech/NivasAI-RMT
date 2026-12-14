import OpenAI from "openai";

let cachedClient: OpenAI | null | undefined;

export function getOpenAIClient(): OpenAI | null {
  if (cachedClient !== undefined) return cachedClient;
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  cachedClient = apiKey ? new OpenAI({ apiKey }) : null;
  return cachedClient;
}

export function resetOpenAIClientForTests() {
  cachedClient = undefined;
}

export function currentTextModel() {
  return process.env.OPENAI_TEXT_MODEL?.trim() || "gpt-5.4-mini";
}

export function currentRealtimeModel() {
  return process.env.OPENAI_REALTIME_MODEL?.trim() || "gpt-realtime-2.1";
}
