// Node's built-in SQLite (no native module to compile; works in Node 22.13+ and Electron).
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

export const db = new DatabaseSync(config.dbPath);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

// chats:    name, created_at, updated_at
// messages: role is 'user' | 'tool' | 'ai'  (user / tool response / ai response)
db.exec(`
  CREATE TABLE IF NOT EXISTS chats (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT    NOT NULL DEFAULT 'New chat',
    created_at  TEXT    NOT NULL,
    updated_at  TEXT    NOT NULL
  );
  CREATE TABLE IF NOT EXISTS messages (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id     INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    role        TEXT    NOT NULL CHECK (role IN ('user', 'tool', 'ai')),
    content     TEXT    NOT NULL DEFAULT '',
    tool_name   TEXT,
    tool_args   TEXT,
    created_at  TEXT    NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id);

  -- Meeting transcript lines. speaker is 'you' (microphone) or 'others' (system audio).
  CREATE TABLE IF NOT EXISTS transcripts (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id     INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    speaker     TEXT    NOT NULL,
    text        TEXT    NOT NULL,
    created_at  TEXT    NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_transcripts_chat ON transcripts(chat_id, created_at);

  -- Documents attached to a chat as context. text is extracted once, at upload.
  CREATE TABLE IF NOT EXISTS documents (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id     INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    name        TEXT    NOT NULL,
    mime        TEXT    NOT NULL,
    size        INTEGER NOT NULL,
    file_path   TEXT,
    text        TEXT    NOT NULL,
    tokens      INTEGER NOT NULL,
    created_at  TEXT    NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_documents_chat ON documents(chat_id);
`);

// Screenshots attached to a user message: JSON array of file names (added later, so
// older databases get the column here).
if (!db.prepare('PRAGMA table_info(messages)').all().some((c) => c.name === 'images')) {
  db.exec('ALTER TABLE messages ADD COLUMN images TEXT');
}

const now = () => new Date().toISOString();

const stmts = {
  listChats: db.prepare('SELECT * FROM chats ORDER BY updated_at DESC'),
  getChat: db.prepare('SELECT * FROM chats WHERE id = ?'),
  createChat: db.prepare('INSERT INTO chats (name, created_at, updated_at) VALUES (?, ?, ?)'),
  renameChat: db.prepare('UPDATE chats SET name = ?, updated_at = ? WHERE id = ?'),
  touchChat: db.prepare('UPDATE chats SET updated_at = ? WHERE id = ?'),
  deleteChat: db.prepare('DELETE FROM chats WHERE id = ?'),
  listMessages: db.prepare('SELECT * FROM messages WHERE chat_id = ? ORDER BY id'),
  getMessage: db.prepare('SELECT * FROM messages WHERE id = ?'),
  listTranscripts: db.prepare('SELECT * FROM transcripts WHERE chat_id = ? ORDER BY created_at, id'),
  getTranscript: db.prepare('SELECT * FROM transcripts WHERE id = ?'),
  addTranscript: db.prepare('INSERT INTO transcripts (chat_id, speaker, text, created_at) VALUES (?, ?, ?, ?)'),
  listDocuments: db.prepare(
    'SELECT id, chat_id, name, mime, size, tokens, created_at FROM documents WHERE chat_id = ? ORDER BY id'
  ),
  listDocumentsFull: db.prepare('SELECT * FROM documents WHERE chat_id = ? ORDER BY id'),
  getDocument: db.prepare('SELECT * FROM documents WHERE id = ? AND chat_id = ?'),
  docTokens: db.prepare('SELECT COALESCE(SUM(tokens), 0) AS total FROM documents WHERE chat_id = ?'),
  addDocument: db.prepare(
    'INSERT INTO documents (chat_id, name, mime, size, file_path, text, tokens, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ),
  setDocumentPath: db.prepare('UPDATE documents SET file_path = ? WHERE id = ?'),
  deleteDocument: db.prepare('DELETE FROM documents WHERE id = ? AND chat_id = ?'),
  addMessage: db.prepare(
    'INSERT INTO messages (chat_id, role, content, tool_name, tool_args, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ),
  setMessageImages: db.prepare('UPDATE messages SET images = ? WHERE id = ?'),
};

/** images column (JSON text) -> array of file names */
const withImages = (row) => row && { ...row, images: row.images ? JSON.parse(row.images) : [] };

export const chats = {
  list: () => stmts.listChats.all(),
  get: (id) => stmts.getChat.get(id),
  create(name = 'New chat') {
    const t = now();
    const { lastInsertRowid } = stmts.createChat.run(name, t, t);
    return stmts.getChat.get(lastInsertRowid);
  },
  rename(id, name) {
    stmts.renameChat.run(name, now(), id);
    return stmts.getChat.get(id);
  },
  touch: (id) => stmts.touchChat.run(now(), id),
  remove: (id) => stmts.deleteChat.run(id).changes > 0,
};

export const messages = {
  list: (chatId) => stmts.listMessages.all(chatId).map(withImages),
  add(chatId, role, content, toolName = null, toolArgs = null) {
    const { lastInsertRowid } = stmts.addMessage.run(chatId, role, content, toolName, toolArgs, now());
    return withImages(stmts.getMessage.get(lastInsertRowid));
  },
  setImages(id, files) {
    stmts.setMessageImages.run(files.length ? JSON.stringify(files) : null, id);
    return withImages(stmts.getMessage.get(id));
  },
};

export const transcripts = {
  list: (chatId) => stmts.listTranscripts.all(chatId),
  add(chatId, speaker, text, at = now()) {
    const { lastInsertRowid } = stmts.addTranscript.run(chatId, speaker, text, at);
    return stmts.getTranscript.get(lastInsertRowid);
  },
};

export const documents = {
  /** Without the text: for listing in the UI. */
  list: (chatId) => stmts.listDocuments.all(chatId),
  /** With the text: for building the prompt. */
  listFull: (chatId) => stmts.listDocumentsFull.all(chatId),
  get: (chatId, id) => stmts.getDocument.get(id, chatId),
  totalTokens: (chatId) => Number(stmts.docTokens.get(chatId).total),
  add(chatId, { name, mime, size, text, tokens }) {
    const { lastInsertRowid } = stmts.addDocument.run(chatId, name, mime, size, null, text, tokens, now());
    return Number(lastInsertRowid);
  },
  setPath: (id, filePath) => stmts.setDocumentPath.run(filePath, id),
  remove: (chatId, id) => stmts.deleteDocument.run(id, chatId).changes > 0,
};
