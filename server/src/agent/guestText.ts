/**
 * Small text helpers for guest replies: WhatsApp formatting and spotting which language the guest wrote in.
 * Models often slip into Markdown and into Hinglish even when told not to, so code enforces both.
 */

/** Turns Markdown the model may write into WhatsApp formatting: **bold** becomes *bold*, headings lose their #. */
export function toWhatsAppFormatting(text: string): string {
  return text
    .replace(/\*\*(?=\S)([^*\n]+?)\*\*/g, "*$1*")
    .replace(/__(?=\S)([^_\n]+?)__/g, "_$1_")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "");
}

export type GuestLanguage = "english" | "hinglish" | "hindi";

/** Common Hindi words written in Roman letters. One of them in a message marks it as Hinglish. */
const HINGLISH_WORDS = new Set([
  "hai", "hain", "hoon", "hu", "ho", "tha", "thi", "kya", "kyu", "kyun", "kaise", "kaisa", "kab", "kahan", "kitna",
  "kitne", "kitni", "ke", "ka", "ki", "ko", "se", "liye", "lie", "chahiye", "chahte", "chahta", "chahti", "aap", "ap",
  "apka", "aapka", "aapke", "apke", "mujhe", "mera", "meri", "mere", "hum", "hume", "humein", "humko", "hamare", "nahi",
  "nahin", "haan", "ji", "theek", "thik", "accha", "acha", "achha", "karna", "karo", "kar", "karenge", "raha",
  "rahe", "rahi", "wala", "wali", "wale", "kamra", "kamre", "din", "raat", "sab", "bhi", "aur", "lekin", "abhi", "kal",
  "aaj", "parso", "bhaiya", "bhai", "batao", "bataiye", "bataye", "milega", "milegi", "chalega", "hoga", "hogi", "dena",
  "dijiye", "kijiye", "sakte", "sakta", "sakti", "kuch", "koi", "yeh", "ye", "woh", "wo", "mein",
]);

/**
 * Guesses the language of what the guest wrote. Devanagari means Hindi. Roman letters with any common Hindi word
 * mean Hinglish. Three or more Roman-letter words with no Hindi word mean English. Anything shorter is too
 * little to judge, so it returns null and the model decides from the conversation.
 */
export function detectGuestLanguage(text: string): GuestLanguage | null {
  if (/[ऀ-ॿ]/.test(text)) return "hindi";
  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  if (words.some((word) => HINGLISH_WORDS.has(word))) return "hinglish";
  return words.length >= 3 ? "english" : null;
}

/** A system note telling the model which language this reply must be in. */
export function languageNote(language: GuestLanguage): string {
  if (language === "english") {
    return "REPLY LANGUAGE: The guest's latest message is in English. Write this whole reply in plain English. Do not use Hindi or Hinglish words such as ji, hai, aap, ke liye.";
  }
  if (language === "hinglish") {
    return "REPLY LANGUAGE: The guest's latest message is in Hinglish (Hindi in Roman letters). Reply in Hinglish using Roman letters only. No Devanagari.";
  }
  return "REPLY LANGUAGE: The guest's latest message is in Hindi (Devanagari). Reply in Hindi using Devanagari.";
}
