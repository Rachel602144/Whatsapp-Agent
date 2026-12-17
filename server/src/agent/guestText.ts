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

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTH_NUMBERS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};
const WEEKDAY_BEFORE_DATE =
  /\b(Sun|Mon|Tue|Wed|Thu|Fri|Sat)(day|sday|nesday|rsday|urday)?(\.?,?\s+)(\d{1,2})(\s+)(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)([a-z]*)(,?\s+(\d{4}))?\b/g;

/**
 * Models often get the day of the week wrong ("Wed 25 Jan 2027" when it is a Monday). Fixes the weekday written in
 * front of a date to the real one. A date without a year is taken as its next occurrence from today.
 */
export function correctWeekdayNames(text: string, todayDateString: string): string {
  const [todayYear] = todayDateString.split("-").map(Number) as [number];
  return text.replace(
    WEEKDAY_BEFORE_DATE,
    (whole, shortName: string, longEnding: string | undefined, gapAfterName: string, day: string, gapAfterDay: string, month: string, monthRest: string, yearPart: string | undefined, year: string | undefined) => {
      const monthNumber = MONTH_NUMBERS[month.toLowerCase()];
      if (!monthNumber) return whole;
      const dateFor = (candidateYear: number) =>
        `${candidateYear}-${String(monthNumber).padStart(2, "0")}-${String(Number(day)).padStart(2, "0")}`;
      let dateString = year ? dateFor(Number(year)) : dateFor(todayYear);
      if (!year && dateString < todayDateString) dateString = dateFor(todayYear + 1);
      const parsed = new Date(`${dateString}T00:00:00Z`);
      if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== dateString) return whole;
      const realName = WEEKDAY_NAMES[parsed.getUTCDay()]!;
      const writtenName = longEnding ? realName : realName.slice(0, 3);
      return `${writtenName}${gapAfterName}${day}${gapAfterDay}${month}${monthRest}${yearPart ?? ""}`;
    },
  );
}
