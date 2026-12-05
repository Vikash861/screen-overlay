// Speech-to-text with Gemini (audio in, text out).
import { config } from './config.js';

let genai = null;
let genaiKey = '';

async function client() {
  if (!config.googleApiKey) throw new Error('Gemini API key is not set. Add it in Settings (⚙).');
  if (!genai || genaiKey !== config.googleApiKey) {
    const { GoogleGenAI } = await import('@google/genai');
    genai = new GoogleGenAI({ apiKey: config.googleApiKey });
    genaiKey = config.googleApiKey;
  }
  return genai;
}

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
  const ai = await client();
  const res = await ai.models.generateContent({
    model: config.geminiModel,
    contents: [
      {
        role: 'user',
        parts: [{ inlineData: { mimeType: 'audio/wav', data: audioBase64 } }, { text: PROMPT(speaker) }],
      },
    ],
    config: { temperature: 0 },
  });
  const text = (res.text || '').trim();
  if (!text || /^\[?silence\]?\.?$/i.test(text)) return '';
  return text;
}
