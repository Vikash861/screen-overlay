// LLM call + tool-calling loop (LangChain; Gemini or Groq, each the other's fallback).
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import { ChatGroq } from '@langchain/groq';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import { config } from './config.js';
import { GROQ_MAX_INPUT_TOKENS, label, preferredTarget, withModelFallback } from './gemini.js';
import { TOOLS, TOOLS_BY_NAME } from './tools.js';

const CALL_TIMEOUT_MS = 30000; // per model call; then the next model is tried

const SYSTEM_PROMPT = (today) =>
  'You are a concise, helpful desktop assistant shown in a small overlay window. ' +
  'Answer directly and keep responses short unless asked for detail. Use Markdown and ' +
  'fenced code blocks where useful. Use the web_search tool when the question needs ' +
  'current or uncertain information, and cite the URLs you used. ' +
  `Today's date is ${today}.`;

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
  // Groq models hold ~131k tokens: skip Groq for requests with large documents.
  const providers = estimateTokens(msgs) > GROQ_MAX_INPUT_TOKENS ? ['gemini'] : ['gemini', 'groq'];
  const { result, target, fallback } = await withModelFallback(
    (t) => getLlm(t).invoke(msgs, { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) }),
    { timeoutMs: CALL_TIMEOUT_MS, what: 'AI', providers }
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
export function buildHistory(rows, transcriptLines = [], docs = []) {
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
  const history = [new SystemMessage(system)];
  for (const row of rows) {
    if (row.role === 'user') history.push(new HumanMessage(row.content));
    else if (row.role === 'ai' && row.content) history.push(new AIMessage(row.content));
  }
  return history;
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
