// Turn an uploaded file into plain text, once, at upload time.
//   TXT / MD / CSV / JSON / code  -> read as UTF-8
//   DOCX                          -> mammoth (local)
//   PDF with a text layer         -> unpdf (local: free, instant, no length limit)
//   Scanned PDF / images          -> Gemini reads it (OCR, tables, charts)
import path from 'node:path';
import { config } from './config.js';

export const MAX_FILE_BYTES = 50 * 1024 * 1024;   // per file
export const MAX_CHAT_TOKENS = 300_000;           // all documents in one chat
const GEMINI_INLINE_LIMIT = 18 * 1024 * 1024;     // larger files go through the Files API

const TEXT_EXT = new Set([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.xml', '.html', '.htm', '.yaml', '.yml',
  '.log', '.ini', '.js', '.ts', '.py', '.java', '.cs', '.go', '.rb', '.php', '.sql', '.sh', '.css',
]);
const IMAGE_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.heic': 'image/heic' };

export const ACCEPTED = ['.pdf', '.docx', ...TEXT_EXT, ...Object.keys(IMAGE_MIME)];

/** Rough token count (about 4 characters per token). */
export const estimateTokens = (text) => Math.ceil(text.length / 4);

export class DocumentError extends Error {
  constructor(message, status = 422) {
    super(message);
    this.status = status;
  }
}

export async function extractText(buffer, fileName) {
  const ext = path.extname(fileName).toLowerCase();

  if (TEXT_EXT.has(ext)) return { mime: 'text/plain', text: buffer.toString('utf8') };

  if (ext === '.docx') {
    const mammoth = (await import('mammoth')).default;
    const { value } = await mammoth.extractRawText({ buffer });
    return { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', text: value };
  }

  if (ext === '.pdf') {
    const mime = 'application/pdf';
    const { extractText: pdfText, getDocumentProxy } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(buffer));
    const { totalPages, text } = await pdfText(pdf, { mergePages: false });
    const pages = text.map((t, i) => `--- Page ${i + 1} ---\n${t.trim()}`).join('\n\n');
    const chars = text.reduce((n, t) => n + t.trim().length, 0);
    // Under ~100 characters a page usually means a scanned PDF: let Gemini read it.
    if (chars / Math.max(totalPages, 1) >= 100) return { mime, text: pages };
    return { mime, text: await geminiRead(buffer, mime, fileName) };
  }

  if (IMAGE_MIME[ext]) return { mime: IMAGE_MIME[ext], text: await geminiRead(buffer, IMAGE_MIME[ext], fileName) };

  if (ext === '.doc') throw new DocumentError('Old .doc files are not supported. Save it as .docx or PDF.');
  throw new DocumentError(`Unsupported file type "${ext || fileName}". Use PDF, DOCX, TXT, MD, CSV or an image.`);
}

let genai = null;
let genaiKey = '';

async function geminiRead(buffer, mime, fileName) {
  if (!config.googleApiKey) throw new DocumentError('Reading scanned PDFs and images needs the Gemini API key (Settings ⚙).');
  if (!genai || genaiKey !== config.googleApiKey) {
    const { GoogleGenAI } = await import('@google/genai');
    genai = new GoogleGenAI({ apiKey: config.googleApiKey });
    genaiKey = config.googleApiKey;
  }

  let filePart;
  if (buffer.length <= GEMINI_INLINE_LIMIT) {
    filePart = { inlineData: { mimeType: mime, data: buffer.toString('base64') } };
  } else {
    const uploaded = await genai.files.upload({ file: new Blob([buffer], { type: mime }), config: { mimeType: mime, displayName: fileName } });
    filePart = { fileData: { mimeType: mime, fileUri: uploaded.uri } };
  }

  const res = await genai.models.generateContent({
    model: config.geminiModel,
    contents: [
      {
        role: 'user',
        parts: [
          filePart,
          {
            text:
              'Extract all the content of this document as Markdown. Keep headings, lists and ' +
              'tables (as Markdown tables). Describe charts, diagrams and photos briefly in ' +
              '[square brackets]. Output only the content, with no commentary.',
          },
        ],
      },
    ],
    config: { temperature: 0, maxOutputTokens: 65536 },
  });
  let text = (res.text || '').trim();
  if (res.candidates?.[0]?.finishReason === 'MAX_TOKENS') text += '\n\n[Document truncated: too long to read in full.]';
  return text;
}
