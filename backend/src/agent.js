// LLM call + tool-calling loop (LangChain + Gemini).
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import { config } from './config.js';
import { TOOLS, TOOLS_BY_NAME } from './tools.js';

const SYSTEM_PROMPT = (today) =>
  'You are a concise, helpful desktop assistant shown in a small overlay window. ' +
  'Answer directly and keep responses short unless asked for detail. Use Markdown and ' +
  'fenced code blocks where useful. Use the web_search tool when the question needs ' +
  'current or uncertain information, and cite the URLs you used. ' +
  `Today's date is ${today}.`;

let llm = null;
let llmKey = '';

function getLlm() {
  if (!config.googleApiKey) throw new Error('Gemini API key is not set. Add it in Settings (⚙).');
  const key = `${config.googleApiKey}|${config.geminiModel}`;
  if (!llm || llmKey !== key) {
    llmKey = key;
    llm = new ChatGoogleGenerativeAI({
      model: config.geminiModel,
      apiKey: config.googleApiKey,
      temperature: 0.4,
    }).bindTools(TOOLS);
  }
  return llm;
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
 * Returns { answer, toolEvents: [{ name, args, output }] }.
 */
export async function runAgent(history) {
  const model = getLlm();
  const msgs = [...history];
  const toolEvents = [];

  for (let round = 0; round <= config.maxToolRounds; round++) {
    const response = await model.invoke(msgs);
    msgs.push(response);
    if (!response.tool_calls?.length) return { answer: textOf(response), toolEvents };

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
  const final = await model.invoke([...msgs, new HumanMessage('Answer now using what you have found.')]);
  return { answer: textOf(final), toolEvents };
}
