import { Priority } from "@prisma/client";
import { z } from "zod";
import { getOpenAIClient, currentTextModel } from "../ai/client";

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
  const lower = description.toLowerCase();
  const match = catalog.find((item) => item.name.toLowerCase().split(/\s+/).some((word) => word.length > 3 && lower.includes(word)))
    ?? catalog.find((item) => item.category.toLowerCase().split(/\s+/).some((word) => word.length > 3 && lower.includes(word)));
  const safetyConcern = /(trapped|exposed wire|sparking|fire|smoke|collapse|violence|gas leak)/i.test(description);
  const data = analysisSchema.parse({
    category: match?.category ?? "Community", issueName: match?.name ?? null,
    priority: safetyConcern ? Priority.URGENT : Priority.MEDIUM,
    department: match?.department ?? "Community Management",
    summary: description.trim().slice(0, 150), safetyConcern,
    explanation: "Keyword-based demo suggestion. Review and edit it before submitting.",
    confidence: match ? 0.3 : 0.1,
    missingInformation: [], followUpQuestions: [], relatedTicketIds: [],
    recommendedNextAction: "Review the suggestion, then submit or edit the complaint manually.",
  });
  return { ...normalizeToCatalog(data, catalog), provider: "Demo fallback", isFallback: true };
}

export async function analyzeComplaint(description: string, catalog: IssueCatalogItem[]): Promise<Analysis> {
  const client = getOpenAIClient();
  if (!client) return fallback(description, catalog);
  try {
    const response = await client.responses.create({
      model: currentTextModel(),
      instructions: "Analyze the residential complaint using the supplied catalog. Return one catalog category and, when supported, one issue from that category. Recommend priority, department, summary, safety concern, confidence from 0 to 1, missing information, concise follow-up questions, related complaint references only from supplied records, and next action. Never claim an action was completed. Use URGENT only for immediate safety risk. Return only schema-conforming data.",
      input: `CATALOG AND APPROVED RELATED RECORDS:\n${JSON.stringify(catalog)}\n\nRESIDENT COMPLAINT:\n${description}`,
      text: { format: { type: "json_schema", name: "nivas_complaint_analysis", strict: true, schema } },
      store: false,
    });
    if (!response.output_text) throw new Error("The AI response did not contain structured text");
    const parsed = analysisSchema.parse(JSON.parse(response.output_text));
    return { ...normalizeToCatalog(parsed, catalog), provider: currentTextModel(), isFallback: false };
  } catch (error) {
    console.warn("OpenAI complaint analysis failed; using labelled fallback", error instanceof Error ? error.message : "unknown error");
    return fallback(description, catalog);
  }
}
