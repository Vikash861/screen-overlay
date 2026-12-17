import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { config } from './config.js';
import { chats, documents, messages, transcripts } from './db.js';
import { ACCEPTED, DocumentError, MAX_CHAT_TOKENS, MAX_FILE_BYTES, estimateTokens, extractText } from './documents.js';
import { transcribe } from './transcribe.js';
import { label, preferredTarget } from './gemini.js';
import { buildHistory, runAgent } from './agent.js';

export const app = express();
app.use(cors());
app.use(express.json({ limit: '25mb' })); // audio clips are sent as base64

const chatId = (req) => Number.parseInt(req.params.id, 10);

function requireChat(req, res) {
  const chat = chats.get(chatId(req));
  if (!chat) res.status(404).json({ detail: 'Chat not found' });
  return chat;
}

app.get('/health', (_req, res) => {
  const preferred = preferredTarget();
  res.json({
    ok: true,
    provider: config.provider,
    model: label(preferred),
    gemini_key_set: Boolean(config.googleApiKey),
    groq_key_set: Boolean(config.groqApiKey),
    claude_key_set: Boolean(config.claudeApiKey),
    // true if at least one provider can answer chat
    api_key_set: Boolean(config.googleApiKey || config.groqApiKey || config.claudeApiKey),
  });
});

// List chats, most recent first
app.get('/chats', (_req, res) => res.json(chats.list()));

// Create a chat
app.post('/chats', (req, res) => {
  const name = typeof req.body?.name === 'string' && req.body.name.trim() ? req.body.name.trim() : undefined;
  res.status(201).json(chats.create(name));
});

// Chat with its messages
app.get('/chats/:id', (req, res) => {
  const chat = requireChat(req, res);
  if (chat) {
    res.json({
      ...chat,
      messages: messages.list(chat.id),
      transcripts: transcripts.list(chat.id),
      documents: documents.list(chat.id),
    });
  }
});

// Rename
app.patch('/chats/:id', (req, res) => {
  const chat = requireChat(req, res);
  if (!chat) return;
  const name = String(req.body?.name ?? '').trim().slice(0, 200);
  if (!name) return res.status(422).json({ detail: 'name is required' });
  res.json(chats.rename(chat.id, name));
});

// Delete (messages cascade)
app.delete('/chats/:id', (req, res) => {
  if (!chats.remove(chatId(req))) return res.status(404).json({ detail: 'Chat not found' });
  fs.rmSync(docsDir(chatId(req)), { recursive: true, force: true });
  fs.rmSync(imagesDir(chatId(req)), { recursive: true, force: true });
  res.status(204).end();
});

// ---------- screenshots attached to messages ----------

const MAX_IMAGES_PER_MESSAGE = 4;
const IMAGE_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const IMAGE_MIME = Object.fromEntries(Object.entries(IMAGE_TYPES).map(([m, e]) => [e, m]));
const imagesDir = (id) => path.join(path.dirname(config.dbPath), 'images', String(id));

/** Validate data URLs from the client: [{ mime, buffer }]. Throws on bad input. */
function parseImages(list) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw new Error('images must be an array');
  if (list.length > MAX_IMAGES_PER_MESSAGE) throw new Error(`At most ${MAX_IMAGES_PER_MESSAGE} images per message`);
  return list.map((url) => {
    const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(url));
    if (!m) throw new Error('Images must be PNG, JPEG or WebP data URLs');
    return { mime: m[1], buffer: Buffer.from(m[2], 'base64') };
  });
}

/** A stored screenshot as a data URL, for the model. */
function imageDataUrl(chatIdValue, file) {
  const ext = path.extname(file).slice(1);
  const data = fs.readFileSync(path.join(imagesDir(chatIdValue), path.basename(file)));
  return `data:${IMAGE_MIME[ext] || 'image/jpeg'};base64,${data.toString('base64')}`;
}

app.get('/chats/:id/images/:file', (req, res) => {
  const file = String(req.params.file);
  if (!/^[\w.-]+$/.test(file)) return res.status(400).json({ detail: 'Bad file name' });
  const full = path.join(imagesDir(chatId(req)), file);
  if (!fs.existsSync(full)) return res.status(404).json({ detail: 'Image not found' });
  res.sendFile(full);
});

// Send a message: store it, run LLM + tools, store tool responses and the AI response.
// Body: { content, images?: [data URL, …] } (screenshots; content may be empty then)
app.post('/chats/:id/messages', async (req, res) => {
  const chat = requireChat(req, res);
  if (!chat) return;
  const content = String(req.body?.content ?? '');
  let images;
  try {
    images = parseImages(req.body?.images);
  } catch (err) {
    return res.status(422).json({ detail: err.message });
  }
  if (!content.trim() && !images.length) return res.status(422).json({ detail: 'content is required' });

  let userMsg = messages.add(chat.id, 'user', content);
  if (images.length) {
    const dir = imagesDir(chat.id);
    fs.mkdirSync(dir, { recursive: true });
    const files = images.map((img, i) => {
      const file = `${userMsg.id}-${i + 1}.${IMAGE_TYPES[img.mime]}`;
      fs.writeFileSync(path.join(dir, file), img.buffer);
      return file;
    });
    userMsg = messages.setImages(userMsg.id, files);
  }
  if (chat.name === 'New chat') {
    chats.rename(chat.id, content.trim().split('\n')[0].slice(0, 60) || 'Screenshot');
  }

  let result;
  try {
    result = await runAgent(
      buildHistory(messages.list(chat.id), transcripts.list(chat.id), documents.listFull(chat.id), (file) =>
        imageDataUrl(chat.id, file)
      )
    );
  } catch (err) {
    console.error(err);
    return res.status(502).json({ detail: err.message });
  }

  const newMessages = [userMsg];
  for (const ev of result.toolEvents) {
    newMessages.push(messages.add(chat.id, 'tool', ev.output, ev.name, JSON.stringify(ev.args)));
  }
  newMessages.push(messages.add(chat.id, 'ai', result.answer));
  chats.touch(chat.id);

  res.json({
    chat: chats.get(chat.id),
    new_messages: newMessages,
    model: result.model,       // the model that answered
    fallback: result.fallback, // true if the model chosen in Settings was busy
  });
});

// Transcribe one audio clip of the meeting and store it.
// Body: { speaker: 'you' | 'others', audio: <base64 WAV>, started_at?: ISO time }
app.post('/chats/:id/transcribe', async (req, res) => {
  const chat = requireChat(req, res);
  if (!chat) return;
  const speaker = req.body?.speaker === 'you' ? 'you' : 'others';
  const audio = String(req.body?.audio || '');
  if (!audio) return res.status(422).json({ detail: 'audio is required' });
  const at = Date.parse(req.body?.started_at) ? new Date(req.body.started_at).toISOString() : undefined;

  let text;
  try {
    text = await transcribe(audio, speaker);
  } catch (err) {
    console.error(err);
    return res.status(502).json({ detail: `Transcription failed: ${err.message}` });
  }
  if (!text) return res.json({ transcript: null });

  const line = transcripts.add(chat.id, speaker, text, at);
  if (chat.name === 'New chat') chats.rename(chat.id, `Meeting ${new Date().toLocaleString()}`);
  else chats.touch(chat.id);
  res.json({ transcript: line });
});

// ---------- documents (context for the chat) ----------

const docsDir = (id) => path.join(path.dirname(config.dbPath), 'documents', String(id));

// Upload one file. Body: the raw file bytes. Header X-File-Name: URI-encoded file name.
app.post(
  '/chats/:id/documents',
  express.raw({ type: () => true, limit: MAX_FILE_BYTES }),
  async (req, res) => {
    const chat = requireChat(req, res);
    if (!chat) return;
    const name = path.basename(decodeURIComponent(String(req.get('X-File-Name') || 'document')));
    const buffer = req.body;
    if (!Buffer.isBuffer(buffer) || !buffer.length) return res.status(422).json({ detail: 'Empty file' });

    let extracted;
    try {
      extracted = await extractText(buffer, name);
    } catch (err) {
      console.error(err);
      return res.status(err instanceof DocumentError ? err.status : 502).json({ detail: `${name}: ${err.message}` });
    }
    const text = extracted.text.trim();
    if (!text) return res.status(422).json({ detail: `${name}: no text found in this file` });

    const tokens = estimateTokens(text);
    const used = documents.totalTokens(chat.id);
    if (used + tokens > MAX_CHAT_TOKENS) {
      return res.status(413).json({
        detail:
          `${name} is about ${Math.round(tokens / 1000)}k tokens; this chat already has ` +
          `${Math.round(used / 1000)}k of the ${MAX_CHAT_TOKENS / 1000}k limit. Remove a document or start a new chat.`,
      });
    }

    const id = documents.add(chat.id, { name, mime: extracted.mime, size: buffer.length, text, tokens });
    // Keep the original file next to the database.
    try {
      const dir = docsDir(chat.id);
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${id}-${name.replace(/[<>:"/\\|?*]/g, '_')}`);
      fs.writeFileSync(file, buffer);
      documents.setPath(id, file);
    } catch (err) {
      console.warn('Could not save original file:', err.message);
    }
    if (chat.name === 'New chat') chats.rename(chat.id, name.replace(/\.[^.]+$/, '').slice(0, 60));
    else chats.touch(chat.id);

    res.status(201).json({ document: documents.list(chat.id).find((d) => d.id === id), chat: chats.get(chat.id) });
  }
);

app.get('/chats/:id/documents', (req, res) => {
  const chat = requireChat(req, res);
  if (chat) res.json({ documents: documents.list(chat.id), total_tokens: documents.totalTokens(chat.id), max_tokens: MAX_CHAT_TOKENS, accepted: ACCEPTED });
});

app.delete('/chats/:id/documents/:docId', (req, res) => {
  const chat = requireChat(req, res);
  if (!chat) return;
  const doc = documents.get(chat.id, Number(req.params.docId));
  if (!doc) return res.status(404).json({ detail: 'Document not found' });
  documents.remove(chat.id, doc.id);
  if (doc.file_path) fs.rmSync(doc.file_path, { force: true });
  res.status(204).end();
});

app.get('/chats/:id/transcript', (req, res) => {
  const chat = requireChat(req, res);
  if (chat) res.json(transcripts.list(chat.id));
});

app.use((err, _req, res, _next) => {
  console.error(err);
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ detail: `File is too large (limit ${MAX_FILE_BYTES / 1024 / 1024} MB)` });
  }
  res.status(err.status || 500).json({ detail: err.message || 'Internal error' });
});

/** Start listening on 127.0.0.1. port 0 picks a free port. Resolves to the port used. */
export function startServer(port = config.port) {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, '127.0.0.1', () => resolve(server.address().port));
    server.on('error', reject);
  });
}

// Run directly (`npm run backend`): start the standalone API.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = await startServer();
  console.log(`Chat API on http://127.0.0.1:${port}  (model: ${config.geminiModel})`);
  if (!config.googleApiKey) console.warn('Warning: GOOGLE_API_KEY is not set (.env)');
}
