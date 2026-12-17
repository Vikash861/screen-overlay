// LLM call + tool-calling loop. Gemini and Groq through LangChain, Claude through the
// Anthropic SDK (claude.js); each is the others' fallback.
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import { ChatGroq } from '@langchain/groq';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import { config } from './config.js';
import { GROQ_MAX_INPUT_TOKENS, label, preferredTarget, withModelFallback } from './gemini.js';
import { TOOLS, TOOLS_BY_NAME } from './tools.js';
import { invokeClaude } from './claude.js';

const CALL_TIMEOUT_MS = 30000; // per model call; then the next model is tried
const CLAUDE_CALL_TIMEOUT_MS = 60000;

const SYSTEM_PROMPT = (today) =>
  'You are a concise, helpful desktop assistant shown in a small overlay window. ' +
  'Answer directly and keep responses short unless asked for detail. Use Markdown and ' +
  'fenced code blocks where useful. Use the web_search tool when the question needs ' +
  'current or uncertain information, and cite the URLs you used. The user may attach ' +
  'screenshots of their screen: read them carefully and answer about what they show. ' +
  `Today's date is ${today}.`;

// Only the most recent screenshots are sent again with each request (they're large);
// older ones are mentioned by a placeholder. The AI's earlier answers keep what it saw.
const MAX_IMAGE_MESSAGES = 3;
const RECENT_TURNS = 3; // screenshots older than this many question/answer turns aren't resent
const DEFAULT_IMAGE_PROMPT = 'Look at this screenshot and help me with what it shows.';

const hasImages = (msgs) =>
  msgs.some((m) => Array.isArray(m.content) && m.content.some((p) => p?.type === 'image_url'));

const llms = new Map(); // "provider|key|model" -> chat model with tools bound

function getLlm({ provider, model }) {
  const apiKey = provider === 'groq' ? config.groqApiKey : config.googleApiKey;
  const cacheKey = `${provider}|${apiKey}|${model}`;
  if (!llms.has(cacheKey)) {
    // maxRetries 0: retrying is done by trying the next model, not by waiting.
    const llm =
      provider === 'groq'
        ? new ChatGroq({ model, apiKey, temperature: 0.4, maxRetries: 0 })
        : new ChatGoogleGenerativeAI({ model, apiKey, temperature: 0.4, maxRetries: 0 });
    if (provider === 'gemini') {
      // LangChain guesses image support from the model name and misses names like
      // "gemini-flash-latest"; every current Gemini model reads images.
      Object.defineProperty(llm, '_isMultimodalModel', { get: () => true });
    }
    llms.set(cacheKey, llm.bindTools(TOOLS));
  }
  return llms.get(cacheKey);
}

/** Rough size of a request in tokens (about 4 characters per token). */
function estimateTokens(msgs) {
  return Math.ceil(msgs.reduce((n, m) => n + JSON.stringify(m.content ?? '').length, 0) / 4);
}

/** One LLM call, with a time limit and fallback across models and providers. */
async function invoke(msgs, used) {
  let providers = ['gemini', 'groq', 'claude'];
  if (hasImages(msgs)) {
    // Groq's models here read text only: screenshots need Gemini or Claude.
    if (!config.googleApiKey && !config.claudeApiKey) {
      throw new Error("Reading screenshots needs a Gemini or Claude API key (Groq's models can't see images). Add one in Settings.");
    }
    providers = ['gemini', 'claude'];
  } else if (estimateTokens(msgs) > GROQ_MAX_INPUT_TOKENS) {
    // Groq models hold ~131k tokens: skip Groq for requests with large documents.
    providers = ['gemini', 'claude'];
  }
  const { result, target, fallback } = await withModelFallback(
    (t, ms) =>
      t.provider === 'claude'
        ? invokeClaude(msgs, { model: t.model, tools: TOOLS, signal: AbortSignal.timeout(ms) })
        : getLlm(t).invoke(msgs, { signal: AbortSignal.timeout(ms) }),
    {
      // Claude thinks before answering, so it gets a little longer.
      timeoutFor: (t) => (t.provider === 'claude' ? CLAUDE_CALL_TIMEOUT_MS : CALL_TIMEOUT_MS),
      what: 'AI',
      providers,
    }
  );
  used.model = label(target);
  used.fallback = used.fallback || fallback;
  return result;
}

/** Gemini may return content as a string or as an array of parts. */
function textOf(msg) {
  const c = msg.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.map((p) => (typeof p === 'string' ? p : p?.type === 'text' ? p.text : '')).join('');
  }
  return '';
}

const MAX_TRANSCRIPT_CHARS = 60000;

function formatTranscript(lines) {
  let text = lines
    .map((l) => {
      const t = new Date(l.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      return `[${t}] ${l.speaker === 'you' ? 'Me' : 'Others'}: ${l.text}`;
    })
    .join('\n');
  if (text.length > MAX_TRANSCRIPT_CHARS) text = '…' + text.slice(-MAX_TRANSCRIPT_CHARS);
  return text;
}

/**
 * Turn stored user/ai rows into LangChain messages. Tool rows stay in the DB for the
 * record but are not replayed: the AI answer after them already holds what was learned.
 * A meeting transcript, if any, goes into the system prompt as context.
 */
export function buildHistory(rows, transcriptLines = [], docs = [], loadImage = null) {
  let system = SYSTEM_PROMPT(new Date().toISOString().slice(0, 10));
  if (docs.length) {
    system +=
      '\n\nThe user attached these documents as context for this conversation (for example, ' +
      'material for a meeting). Use them to answer, and name the document (and page or section ' +
      'when you can) that an answer comes from. If the documents do not cover something, say so.\n\n' +
      '<documents>\n' +
      docs.map((d) => `<document name="${d.name.replace(/"/g, "'")}">\n${d.text}\n</document>`).join('\n') +
      '\n</documents>';
  }
  if (transcriptLines.length) {
    system +=
      '\n\nThe user is in a meeting. Below is the live transcript so far. "Me" is the user ' +
      '(their microphone); "Others" are the other participants. Answer questions about it, ' +
      'summarize it, or help the user respond. The transcript is automatic and may contain errors.\n\n' +
      '<transcript>\n' + formatTranscript(transcriptLines) + '\n</transcript>';
  }
  // Which user messages still send their screenshots: those in the last few turns.
  // (Later questions without new screenshots can then go to Groq again.)
  const recent = rows.filter((r) => r.role !== 'tool').slice(-RECENT_TURNS * 2);
  const withShots = recent.filter((r) => r.role === 'user' && r.images?.length);
  const sendShots = new Set(withShots.slice(-MAX_IMAGE_MESSAGES).map((r) => r.id));

  const history = [new SystemMessage(system)];
  for (const row of rows) {
    if (row.role === 'user') history.push(userMessage(row, sendShots.has(row.id) ? loadImage : null));
    else if (row.role === 'ai' && row.content) history.push(new AIMessage(row.content));
  }
  return history;
}

function userMessage(row, loadImage) {
  const images = row.images || [];
  if (!images.length) return new HumanMessage(row.content);
  const text = row.content.trim() || DEFAULT_IMAGE_PROMPT;
  const urls = [];
  if (loadImage) {
    for (const file of images) {
      try { urls.push(loadImage(file)); } catch (err) { console.warn('Screenshot missing:', file, err.message); }
    }
  }
  if (!urls.length) {
    const n = images.length;
    return new HumanMessage(`${text}\n[${n} screenshot${n > 1 ? 's' : ''} attached earlier, no longer shown]`);
  }
  return new HumanMessage({
    content: [{ type: 'text', text }, ...urls.map((url) => ({ type: 'image_url', image_url: url }))],
  });
}

/**
 * Call the LLM, run the tools it asks for, repeat until it answers.
 * Returns { answer, toolEvents: [{ name, args, output }], model, fallback }.
 */
export async function runAgent(history) {
  const msgs = [...history];
  const toolEvents = [];
  const used = { model: label(preferredTarget()), fallback: false };

  for (let round = 0; round <= config.maxToolRounds; round++) {
    const response = await invoke(msgs, used);
    msgs.push(response);
    if (!response.tool_calls?.length) return { answer: textOf(response), toolEvents, ...used };

    for (const call of response.tool_calls) {
      const t = TOOLS_BY_NAME[call.name];
      let output;
      try {
        output = t ? String(await t.invoke(call.args)) : `Unknown tool: ${call.name}`;
      } catch (err) {
        output = `Tool error: ${err.message}`;
      }
      toolEvents.push({ name: call.name, args: call.args, output });
      msgs.push(new ToolMessage({ content: output, tool_call_id: call.id, name: call.name }));
    }
  }

  // Too many tool rounds: ask for an answer with what it has.
  const final = await invoke([...msgs, new HumanMessage('Answer now using what you have found.')], used);
  return { answer: textOf(final), toolEvents, ...used };
}
