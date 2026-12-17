/**
 * The language a local voice must be asked for. Kokoro's British voices (`bf_*`, `bm_*`) speak only
 * British English and refuse `en-us` ("voice bm_george requires lang_code=b"), which an English
 * setting otherwise resolves to; every other voice keeps the setting. Read aloud and calls share it.
 */
export function voiceLanguage(language: string, voice: string): string {
  const english = language.toLowerCase().split("-")[0] === "en";
  return english && /^b[fm]_/.test(voice) ? "en-gb" : language;
}
