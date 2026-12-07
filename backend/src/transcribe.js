// Speech-to-text with Gemini (audio in, text out).
import { generateContent } from './gemini.js';

const PROMPT = (speaker) =>
  'Transcribe the speech in this audio clip from a business meeting, verbatim, in the ' +
  'language spoken. Output only the transcript text, with no commentary or timestamps. ' +
  (speaker === 'others'
    ? 'If more than one person speaks, start each person\'s part on a new line as ' +
      '"Speaker 1:", "Speaker 2:" and so on. '
    : '') +
  'If there is no intelligible speech, output exactly: [silence]';

/**
 * @param {string} audioBase64  WAV audio, base64
 * @param {'you'|'others'} speaker
 * @returns {Promise<string>} transcript text, or '' when there is no speech
 */
export async function transcribe(audioBase64, speaker) {
  const { result: res } = await generateContent(
    {
      contents: [
        {
          role: 'user',
          parts: [{ inlineData: { mimeType: 'audio/wav', data: audioBase64 } }, { text: PROMPT(speaker) }],
        },
      ],
      config: { temperature: 0 },
    },
    { timeoutMs: 45000, what: 'Transcription' }
  );
  const text = (res.text || '').trim();
  if (!text || /^\[?silence\]?\.?$/i.test(text)) return '';
  return text;
}
