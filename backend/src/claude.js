// Claude (Anthropic) as a chat provider, through the official Anthropic SDK.
//
// agent.js keeps its conversation as LangChain messages (shared with Gemini and Groq).
// This module turns them into a Messages API request, calls Claude, and turns the
// reply back into a LangChain AIMessage, so the same tool loop and model fallback work
// for every provider.
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import { config } from './config.js';

export const CLAUDE_DEFAULT_MODEL = 'claude-opus-5-5';

let client = null;
let clientKey = '';

function getClient() {
  if (!client || clientKey !== config.claudeApiKey) {
    client = new Anthropic({
      apiKey: config.claudeApiKey,
      authToken: null, // only the key from Settings, never an unrelated token in the environment
      maxRetries: 0,   // a busy model is handled by trying the next one (gemini.js)
    });
    clientKey = config.claudeApiKey;
  }
  return client;
}

/** LangChain tools (zod schemas) -> Messages API tool definitions. */
function toolDefs(tools) {
  return tools.map((t) => {
    const { $schema, ...schema } = z.toJSONSchema(t.schema);
    return { name: t.name, description: t.description, input_schema: schema };
  });
}

const toolId = (id, i) => String(id || `call_${i}`).replace(/[^a-zA-Z0-9_-]/g, '_');

/** "data:image/jpeg;base64,..." -> image content block */
function imageBlock(url) {
  const m = /^data:(image\/[a-z]+);base64,(.+)$/.exec(String(url?.url ?? url));
  if (!m) return null;
  return { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } };
}

function contentBlocks(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  const blocks = [];
  for (const part of content || []) {
    if (typeof part === 'string') blocks.push({ type: 'text', text: part });
    else if (part?.type === 'text' && part.text) blocks.push({ type: 'text', text: part.text });
    else if (part?.type === 'image_url') {
      const img = imageBlock(part.image_url);
      if (img) blocks.push(img);
    }
  }
  return blocks;
}

/** LangChain messages -> { system, messages } for the Messages API. */
function toRequest(msgs) {
  const system = [];
  const messages = [];
  // Tool results and a following user note go into one user message.
  const pushUser = (blocks) => {
    const last = messages[messages.length - 1];
    if (last?.role === 'user') last.content.push(...blocks);
    else messages.push({ role: 'user', content: blocks });
  };
  msgs.forEach((m, i) => {
    if (m instanceof SystemMessage) {
      system.push(...contentBlocks(m.content));
    } else if (m instanceof HumanMessage) {
      const blocks = contentBlocks(m.content);
      if (blocks.length) pushUser(blocks);
    } else if (m instanceof ToolMessage) {
      pushUser([{ type: 'tool_result', tool_use_id: toolId(m.tool_call_id, i), content: String(m.content) }]);
    } else if (m instanceof AIMessage) {
      // A reply Claude wrote in this turn: send its content back unchanged (thinking included).
      const raw = m.additional_kwargs?.claudeContent;
      if (raw) {
        messages.push({ role: 'assistant', content: raw });
        return;
      }
      // An answer from history or from another provider: text plus its tool calls.
      const blocks = contentBlocks(m.content);
      (m.tool_calls || []).forEach((c, j) =>
        blocks.push({ type: 'tool_use', id: toolId(c.id, `${i}_${j}`), name: c.name, input: c.args || {} })
      );
      if (blocks.length) messages.push({ role: 'assistant', content: blocks });
    }
  });
  return { system, messages };
}

/**
 * One Claude call. Returns a LangChain AIMessage (text + tool_calls).
 * @param {import('@langchain/core/messages').BaseMessage[]} msgs
 * @param {{ model: string, tools: any[], signal?: AbortSignal }} opts
 */
export async function invokeClaude(msgs, { model, tools, signal }) {
  const { system, messages } = toRequest(msgs);
  const response = await getClient().beta.messages.create(
    {
      model,
      max_tokens: 16000,
      system,
      messages,
      tools: toolDefs(tools),
      // Short chat answers in a small window: low effort keeps them quick.
      output_config: { effort: 'low' },
      // If Claude's safety checks decline a request, the API retries it on a suitable
      // fallback model in the same call.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    },
    { signal }
  );

  if (response.stop_reason === 'refusal') {
    const why = response.stop_details?.explanation || response.stop_details?.category || '';
    const err = new Error(`Claude declined to answer this${why ? ` (${why})` : ''}.`);
    err.status = 400; // not worth retrying on other models of the chain
    throw err;
  }

  const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  const toolCalls = response.content
    .filter((b) => b.type === 'tool_use')
    .map((b) => ({ id: b.id, name: b.name, args: b.input || {}, type: 'tool_call' }));
  return new AIMessage({
    content: text,
    tool_calls: toolCalls,
    additional_kwargs: { claudeContent: response.content },
  });
}
