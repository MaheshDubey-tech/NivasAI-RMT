export function getSarvamApiKey() { return process.env.SARVAM_API_KEY?.trim() || null; }

export function sarvamChatRequest(body: Record<string, unknown>, timeoutMs?: number) {
  const key = getSarvamApiKey();
  if (!key) throw Object.assign(new Error("Sarvam AI is not configured. Add SARVAM_API_KEY to backend/.env."), { statusCode: 503, code: "SARVAM_NOT_CONFIGURED" });
  return fetch("https://api.sarvam.ai/v2/chat/completions", {
    method: "POST",
    headers: { "api-subscription-key": key, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
  });
}

export function currentTextModel() {
  return process.env.SARVAM_TEXT_MODEL?.trim() || "sarvam-105b";
}

export function currentPhoneModel() {
  return process.env.SARVAM_PHONE_MODEL?.trim() || "sarvam-105b-conversations";
}
