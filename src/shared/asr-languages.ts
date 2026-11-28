/**
 * Whisper language table — PURE. Shared by the resolver (validating the
 * asrLanguage setting) and the adapters (normalizing OpenAI's language NAMES
 * in verbose_json to the ISO 639-1 codes our service returns).
 */

// whisper's language table (name → ISO 639-1) + common aliases
export const WHISPER_LANGS: Record<string, string> = {
  english: "en", chinese: "zh", german: "de", spanish: "es", russian: "ru", korean: "ko",
  french: "fr", japanese: "ja", portuguese: "pt", turkish: "tr", polish: "pl", catalan: "ca",
  dutch: "nl", arabic: "ar", swedish: "sv", italian: "it", indonesian: "id", hindi: "hi",
  finnish: "fi", vietnamese: "vi", hebrew: "he", ukrainian: "uk", greek: "el", malay: "ms",
  czech: "cs", romanian: "ro", danish: "da", hungarian: "hu", tamil: "ta", norwegian: "no",
  thai: "th", urdu: "ur", croatian: "hr", bulgarian: "bg", lithuanian: "lt", latin: "la",
  maori: "mi", malayalam: "ml", welsh: "cy", slovak: "sk", telugu: "te", persian: "fa",
  latvian: "lv", bengali: "bn", serbian: "sr", azerbaijani: "az", slovenian: "sl", kannada: "kn",
  estonian: "et", macedonian: "mk", breton: "br", basque: "eu", icelandic: "is", armenian: "hy",
  nepali: "ne", mongolian: "mn", bosnian: "bs", kazakh: "kk", albanian: "sq", swahili: "sw",
  galician: "gl", marathi: "mr", punjabi: "pa", sinhala: "si", khmer: "km", shona: "sn",
  yoruba: "yo", somali: "so", afrikaans: "af", occitan: "oc", georgian: "ka", belarusian: "be",
  tajik: "tg", sindhi: "sd", gujarati: "gu", amharic: "am", yiddish: "yi", lao: "lo",
  uzbek: "uz", faroese: "fo", "haitian creole": "ht", pashto: "ps", turkmen: "tk", nynorsk: "nn",
  maltese: "mt", sanskrit: "sa", luxembourgish: "lb", myanmar: "my", tibetan: "bo", tagalog: "tl",
  malagasy: "mg", assamese: "as", tatar: "tt", hawaiian: "haw", lingala: "ln", hausa: "ha",
  bashkir: "ba", javanese: "jw", sundanese: "su", cantonese: "yue",
  // aliases
  burmese: "my", valencian: "ca", flemish: "nl", haitian: "ht", letzeburgesch: "lb",
  pushto: "ps", panjabi: "pa", moldavian: "ro", moldovan: "ro", sinhalese: "si",
  castilian: "es", mandarin: "zh",
};
export const WHISPER_CODES = new Set(Object.values(WHISPER_LANGS));

/** "Portuguese" → "pt"; "pt" → "pt"; unknown → kept (lowercased); empty → null. */
export function normalizeLanguage(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (!v) return null;
  if (WHISPER_LANGS[v]) return WHISPER_LANGS[v];
  const base = v.split(/[-_]/)[0]!; // "pt-BR" → "pt"
  if (WHISPER_CODES.has(base)) return base;
  return v;
}

/**
 * Validates a language SETTING: ISO code, name or locale → code; "auto" → "auto"
 * (force auto-detection); anything else → null (caller refuses).
 */
export function parseLanguageSetting(raw: string): string | null {
  const v = raw.trim().toLowerCase();
  if (v === "auto") return "auto";
  const code = normalizeLanguage(v);
  return code && WHISPER_CODES.has(code) ? code : null;
}
