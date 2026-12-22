/**
 * Prepares LLM markdown responses for natural spoken TTS playback.
 * Never alters the stored canonical message in SQLite.
 */
export function prepareTextForSpeech(markdown: string, maxChars = 900): string {
  const cleaned = markdown
    // Summarize fenced code blocks so TTS does not read punctuation aloud.
    .replace(/```[\s\S]*?```/g, ' (code snippet omitted) ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/^[#>*\-\d.]+\s+/gm, '')
    .replace(/[*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.length <= maxChars) return cleaned;
  const sliced = cleaned.slice(0, maxChars);
  const lastPeriod = sliced.lastIndexOf('.');
  return lastPeriod > maxChars * 0.5 ? sliced.slice(0, lastPeriod + 1) : `${sliced}...`;
}
