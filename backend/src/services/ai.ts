import { Priority } from "@prisma/client";
import { z } from "zod";
import { sarvamChatRequest, currentTextModel, currentPhoneModel } from "../ai/client";

const analysisSchema = z.object({
  category: z.string().min(1).max(80),
  issueName: z.string().nullable(),
  priority: z.nativeEnum(Priority),
  department: z.string().min(1).max(100),
  summary: z.string().min(1).max(500),
  safetyConcern: z.boolean(),
  explanation: z.string().max(500),
  confidence: z.number().min(0).max(1),
  missingInformation: z.array(z.string().max(120)).max(8),
  followUpQuestions: z.array(z.string().max(240)).max(5),
  relatedTicketIds: z.array(z.string()).max(10),
  recommendedNextAction: z.string().max(240),
});

export type Analysis = z.infer<typeof analysisSchema> & { provider: string; isFallback: boolean };
export type IssueCatalogItem = { category: string; name: string; department: string; description?: string };

const schema = {
  type: "object",
  additionalProperties: false,
  properties: {
    category: { type: "string" },
    issueName: { type: ["string", "null"] },
    priority: { type: "string", enum: ["LOW", "MEDIUM", "HIGH", "URGENT"] },
    department: { type: "string" },
    summary: { type: "string" },
    safetyConcern: { type: "boolean" },
    explanation: { type: "string" },
    confidence: { type: "number" },
    missingInformation: { type: "array", items: { type: "string" } },
    followUpQuestions: { type: "array", items: { type: "string" } },
    relatedTicketIds: { type: "array", items: { type: "string" } },
    recommendedNextAction: { type: "string" },
  },
  required: ["category", "issueName", "priority", "department", "summary", "safetyConcern", "explanation", "confidence", "missingInformation", "followUpQuestions", "relatedTicketIds", "recommendedNextAction"],
} as const;

function normalizeToCatalog(value: z.infer<typeof analysisSchema>, catalog: IssueCatalogItem[]) {
  const category = catalog.find((item) => item.category.toLowerCase() === value.category.toLowerCase())?.category ?? "Community";
  const issue = value.issueName ? catalog.find((item) => item.category === category && item.name.toLowerCase() === value.issueName!.toLowerCase()) : undefined;
  const department = (issue ?? catalog.find((item) => item.category === category))?.department ?? value.department;
  return { ...value, category, issueName: issue?.name ?? null, department };
}

function fallback(description: string, catalog: IssueCatalogItem[]): Analysis {
  const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const lower = normalize(description);
  const terms = (value: string) => normalize(value).split(/\s+/).filter((word) => word.length > 3 && !["with", "from", "near", "that", "this", "there"].includes(word));
  const match = catalog.map((item) => {
    const name = normalize(item.name);
    const words = terms(item.name);
    const exactPhrase = name.length > 4 && lower.includes(name) ? 100 : 0;
    const matchedWords = words.filter((word) => lower.includes(word)).length;
    const score = exactPhrase || (words.length > 0 && matchedWords === words.length ? 60 + words.length : matchedWords >= 2 ? 20 + matchedWords : 0);
    return { item, score };
  }).sort((a, b) => b.score - a.score)[0];
  const categoryMatch = catalog.map((item) => ({ item, score: terms(item.category).filter((word) => lower.includes(word)).length }))
    .sort((a, b) => b.score - a.score)[0];
  const selected = match?.score ? match.item : categoryMatch?.score ? categoryMatch.item : undefined;
  const safetyConcern = /(trapped|exposed wire|sparking|fire|smoke|collapse|violence|gas leak)/i.test(description);
  const data = analysisSchema.parse({
    category: selected?.category ?? "Community", issueName: match?.score ? selected?.name ?? null : null,
    priority: safetyConcern ? Priority.URGENT : Priority.MEDIUM,
    department: selected?.department ?? "Community Management",
    summary: description.trim().slice(0, 150), safetyConcern,
    explanation: "Keyword-based demo suggestion. Review and edit it before submitting.",
    confidence: selected ? (match?.score ? 0.45 : 0.25) : 0.1,
    missingInformation: [], followUpQuestions: [], relatedTicketIds: [],
    recommendedNextAction: "Review the suggestion, then submit or edit the complaint manually.",
  });
  return { ...normalizeToCatalog(data, catalog), provider: "Demo fallback", isFallback: true };
}

export async function analyzeComplaint(description: string, catalog: IssueCatalogItem[], options?: { fast?: boolean }): Promise<Analysis> {
  const model = options?.fast ? currentPhoneModel() : currentTextModel();
  try {
    const response = await sarvamChatRequest({
      model,
      messages: [
        { role: "system", content: "Analyze the residential complaint using the supplied catalog. Return one catalog category and, when supported, one issue from that category. Recommend priority, department, summary, safety concern, confidence from 0 to 1, missing information, concise follow-up questions, related complaint references only from supplied records, and next action. Never claim an action was completed. Use URGENT only when the resident explicitly describes immediate danger, such as a person trapped, fire, smoke, sparking or exposed live wires, gas leak, collapse, violence, or serious injury. Do not infer immediate danger from ordinary water leaks, discomfort, or possible future damage; use HIGH at most when a prompt response is appropriate." },
        { role: "user", content: `CATALOG AND APPROVED RELATED RECORDS:\n${JSON.stringify(catalog)}\n\nRESIDENT COMPLAINT:\n${description}` },
      ],
      response_format: { type: "json_schema", json_schema: { name: "nivas_complaint_analysis", strict: true, schema } },
      max_tokens: options?.fast ? 400 : 1400,
    }, options?.fast ? 4500 : undefined);
    if (!response.ok) throw new Error(`Sarvam request failed (${response.status})`);
    const completion = await response.json() as { choices?: { message?: { content?: string | null } }[] };
    const content = completion.choices?.[0]?.message?.content;
    if (!content) throw new Error("The AI response did not contain structured text");
    const parsed = analysisSchema.parse(JSON.parse(content));
    const explicitImmediateDanger = /(trapped|fire|smoke|sparking|exposed (?:live )?wire|live wire|electric shock|gas leak|collapse|violence|serious injury|unconscious|person injured)/i.test(description);
    const safetyChecked = {
      ...parsed,
      safetyConcern: explicitImmediateDanger,
      priority: parsed.priority === Priority.URGENT && !explicitImmediateDanger ? Priority.HIGH : parsed.priority,
      explanation: parsed.safetyConcern && !explicitImmediateDanger
        ? "Sarvam suggested extra urgency, but the description did not state immediate danger. Review the priority and contact emergency services if anyone is at risk."
        : parsed.explanation,
    };
    return { ...normalizeToCatalog(safetyChecked, catalog), provider: model, isFallback: false };
  } catch (error) {
    console.warn("Sarvam complaint analysis failed; using labelled fallback", error instanceof Error ? error.message : "unknown error");
    return fallback(description, catalog);
  }
}
