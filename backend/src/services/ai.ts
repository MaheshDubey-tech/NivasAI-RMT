import { z } from "zod";
import { Priority } from "@prisma/client";

const resultSchema = z.object({
  category: z.string().min(1), issueName: z.string().nullable(),
  priority: z.enum(["LOW", "MEDIUM", "HIGH", "URGENT"]), department: z.string().min(1),
  summary: z.string().min(1).max(500), safetyConcern: z.boolean(), explanation: z.string().max(500),
});
export type Analysis = z.infer<typeof resultSchema> & { provider: string; isFallback: boolean };

const issueToDepartment: Record<string, string> = {
  Plumbing: "Plumbing", Electrical: "Electrical", "Lift & Elevator": "Lift Maintenance", Sanitation: "Housekeeping",
  Security: "Security", Structural: "Civil Maintenance", "Water Supply": "Plumbing", Parking: "Security",
  Amenities: "Facilities", Community: "Community Management",
};

export async function analyzeComplaint(description: string, catalog: { category: string; name: string; department: string }[]): Promise<Analysis> {
  const key = process.env.OPENAI_API_KEY;
  if (key) {
    try {
      const response = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: process.env.OPENAI_MODEL ?? "gpt-4o-mini", temperature: 0.1,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: `Analyze a housing-society complaint. Return JSON only: {"category":string,"issueName":string|null,"priority":"LOW"|"MEDIUM"|"HIGH"|"URGENT","department":string,"summary":string,"safetyConcern":boolean,"explanation":string}. Match category and issue names from this catalog when possible: ${JSON.stringify(catalog)}. Set safetyConcern for immediate risks such as exposed wires, trapped people, fire, violence, or structural danger. Recommendations only; never claim work was done. Use URGENT only for immediate safety risks.` },
            { role: "user", content: description },
          ] })
      });
      if (!response.ok) throw new Error("AI provider request failed");
      const payload = await response.json() as { choices?: { message?: { content?: string } }[] };
      const content = payload.choices?.[0]?.message?.content;
      if (!content) throw new Error("AI provider returned no analysis");
      return { ...resultSchema.parse(JSON.parse(content)), provider: process.env.OPENAI_MODEL ?? "gpt-4o-mini", isFallback: false };
    } catch (error) { console.warn("AI analysis unavailable; using labelled fallback", error); }
  }
  const lower = description.toLowerCase();
  const match = catalog.find((item) => item.name.toLowerCase().split(/\s+/).some((word) => word.length > 3 && lower.includes(word)))
    ?? catalog.find((item) => item.category.toLowerCase().split(/\s+/).some((word) => word.length > 3 && lower.includes(word)));
  const safetyConcern = /(trapped|exposed wire|sparking|fire|smoke|collapse|violence|gas leak)/i.test(description);
  const fallback = resultSchema.parse({
    category: match?.category ?? "Community", issueName: match?.name ?? null,
    priority: safetyConcern ? Priority.URGENT : "MEDIUM", department: match?.department ?? issueToDepartment[match?.category ?? "Community"],
    summary: description.trim().slice(0, 150), safetyConcern,
    explanation: "Keyword based demo suggestion. Review and edit before submitting.",
  });
  return { ...fallback, provider: "Demo fallback", isFallback: true };
}
