import { ConversationLanguage } from "@prisma/client";

export const languageNames: Record<ConversationLanguage, string> = {
  [ConversationLanguage.ENGLISH]: "English",
  [ConversationLanguage.HINDI]: "Hindi",
  [ConversationLanguage.HINGLISH]: "Hinglish (natural Hindi-English code-switching)",
};

export function languageLabel(language: ConversationLanguage) {
  return languageNames[language];
}
