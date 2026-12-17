// Model selection with time limits and fallback, across providers (Gemini, Groq, Claude).
// When a model is overloaded (503), rate-limited (429), retired (404), too small for the
// request (413) or not answering, the next one is tried: first other models of the
// chosen provider, then the other provider.
import { config } from './config.js';

// "-latest" aliases always point at a current model, so they don't get retired.
export const GEMINI_FALLBACKS = ['gemini-flash-latest', 'gemini-flash-lite-latest'];
export const GROQ_FALLBACKS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'];
export const GROQ_MAX_INPUT_TOKENS = 100_000; // Groq models have ~131k context; leave room

const geminiTargets = () =>
  config.googleApiKey
    ? [...new Set([config.geminiModel, ...GEMINI_FALLBACKS].filter(Boolean))].map((model) => ({ provider: 'gemini', model }))
    : [];
const groqTargets = () =>
  config.groqApiKey
    ? [...new Set([config.groqModel, ...GROQ_FALLBACKS].filter(Boolean))].map((model) => ({ provider: 'groq', model }))
    : [];
const claudeTargets = () => (config.claudeApiKey ? [{ provider: 'claude', model: config.claudeModel }] : []);

const TARGETS = { gemini: geminiTargets, groq: groqTargets, claude: claudeTargets };
// Backup order when the chosen provider fails: free tiers first, the paid one (Claude) last.
const BACKUP_ORDER = ['gemini', 'groq', 'claude'];

/** The model the user chose: first model of the chosen provider. */
export function preferredTarget() {
  const model = { gemini: config.geminiModel, groq: config.groqModel, claude: config.claudeModel }[config.provider];
  return { provider: config.provider, model };
}

const NAMES = { gemini: 'Gemini', groq: 'Groq', claude: 'Claude' };
export const label = (t) => `${NAMES[t.provider] || t.provider} · ${t.model}`;

// A model that just failed is skipped for a while, so the next requests go straight to
// one that works instead of waiting on it again. Kept per "pool": web search has its own
// quota, so a search 429 must not slow down chat.
const COOL_DOWN_MS = 2 * 60 * 1000;
const coolingUntil = new Map(); // "pool|provider:model" -> timestamp
const lastOk = new Map();
const key = (pool, t) => `${pool}|${t.provider}:${t.model}`;

/**
 * Models to try, in order.
 * @param {object} o
 * @param {string} [o.pool]          cool-down pool
 * @param {string[]} [o.providers]   allowed providers (e.g. only 'gemini' for audio/PDF)
 */
export function modelChain({ pool = 'general', providers = ['gemini', 'groq', 'claude'] } = {}) {
  const order = [config.provider, ...BACKUP_ORDER.filter((p) => p !== config.provider)];
  const all = order.flatMap((p) => TARGETS[p]()).filter((t) => providers.includes(t.provider));
  const now = Date.now();
  const ready = all.filter((t) => !(coolingUntil.get(key(pool, t)) > now));
  // Cooling models only as a last resort, the one that worked most recently first.
  const cooling = all
    .filter((t) => coolingUntil.get(key(pool, t)) > now)
    .sort((a, b) => (lastOk.get(key(pool, b)) || 0) - (lastOk.get(key(pool, a)) || 0));
  return [...ready, ...cooling];
}

/** True if every model of the pool failed recently (e.g. search quota used up). */
export function poolExhausted(pool, providers = ['gemini']) {
  const now = Date.now();
  const list = modelChain({ pool, providers });
  return list.length > 0 && list.every((t) => coolingUntil.get(key(pool, t)) > now);
}

/** Errors worth trying another model for. Key or request problems are not. */
export function isRetryable(err) {
  const status = Number(err?.status ?? err?.code ?? err?.response?.status);
  if ([404, 408, 413, 429, 500, 502, 503, 504, 529].includes(status)) return true; // 529: Claude overloaded
  const msg = String(err?.message ?? err);
  return /timed out|timeout|aborted|high demand|overloaded|over capacity|unavailable|resource.?exhausted|rate.?limit|no longer available|decommissioned|not found|too large|context.?length|maximum context|fetch failed|ECONNRESET|ETIMEDOUT|socket hang up|\b(413|429|500|502|503|504)\b/i.test(msg);
}

export function shortError(err) {
  return String(err?.message ?? err).replace(/\s+/g, ' ').slice(0, 200);
}

export function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${Math.round(ms / 1000)}s`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Run fn(target) for each model in the chain until one succeeds.
 * target = { provider, model }.
 * Returns { result, target, fallback } where fallback is true if the chosen model was not used.
 */
export async function withModelFallback(fn, { timeoutMs = 30000, timeoutFor, what = 'AI', pool = 'general', providers } = {}) {
  const chain = modelChain({ pool, providers });
  if (!chain.length) {
    const names = (providers || BACKUP_ORDER).map((p) => NAMES[p]);
    throw new Error(
      names.length === 1
        ? `This needs the ${names[0]} API key. Add it in Settings (⚙).`
        : `No API key set. Add a ${names.slice(0, -1).join(', ')} or ${names.at(-1)} key in Settings (⚙).`
    );
  }
  const preferred = preferredTarget();
  const failures = [];
  const badKey = new Set(); // providers whose key was refused: skip their other models
  for (const target of chain) {
    if (badKey.has(target.provider)) continue;
    try {
      const ms = timeoutFor ? timeoutFor(target) : timeoutMs;
      const result = await withTimeout(Promise.resolve().then(() => fn(target, ms)), ms, `${what} (${label(target)})`);
      coolingUntil.delete(key(pool, target));
      lastOk.set(key(pool, target), Date.now());
      const fallback = target.provider !== preferred.provider || target.model !== preferred.model;
      return { result, target, fallback };
    } catch (err) {
      failures.push(`${label(target)}: ${shortError(err)}`);
      if (isAuthError(err)) {
        // Wrong or expired key: no model of this provider will work, but the other may.
        badKey.add(target.provider);
        console.warn(`[models] ${target.provider} key refused: ${shortError(err)}`);
        continue;
      }
      if (!isRetryable(err)) throw err;
      coolingUntil.set(key(pool, target), Date.now() + COOL_DOWN_MS);
      console.warn(`[models] ${label(target)} failed, trying next: ${shortError(err)}`);
    }
  }
  const allBadKeys = badKey.size && chain.every((t) => badKey.has(t.provider));
  const error = new Error(
    (allBadKeys
      ? 'The API key was refused. Check your key in Settings (⚙).\n'
      : 'The AI is busy or not responding right now. Every model was tried; wait a minute and try again.\n') +
      failures.map((f) => `• ${f}`).join('\n')
  );
  error.status = allBadKeys ? 401 : 503;
  throw error;
}

/** Wrong, expired or unauthorised API key. */
export function isAuthError(err) {
  const status = Number(err?.status ?? err?.code ?? err?.response?.status);
  if (status === 401 || status === 403) return true;
  return /api key not valid|invalid api key|invalid_api_key|api_key_invalid|unauthori[sz]ed|permission denied|\b401\b|\b403\b/i.test(
    String(err?.message ?? err)
  );
}

// ---------- @google/genai client (search grounding, transcription, documents) ----------

let genai = null;
let genaiKey = '';

export async function genaiClient() {
  if (!config.googleApiKey) throw new Error('This needs the Gemini API key. Add it in Settings (⚙).');
  if (!genai || genaiKey !== config.googleApiKey) {
    const { GoogleGenAI } = await import('@google/genai');
    // v1beta: the "-latest" model names and newer models are only served there.
    genai = new GoogleGenAI({ apiKey: config.googleApiKey, apiVersion: 'v1beta' });
    genaiKey = config.googleApiKey;
  }
  return genai;
}

/**
 * Gemini generateContent with time limit and fallback across Gemini models only
 * (audio, PDFs, images and Google Search grounding need Gemini).
 * params: everything but model.
 */
export async function generateContent(params, { timeoutMs = 60000, what = 'Gemini', pool = 'general' } = {}) {
  const ai = await genaiClient();
  return withModelFallback(
    (t) =>
      ai.models.generateContent({
        ...params,
        model: t.model,
        config: { ...(params.config || {}), abortSignal: AbortSignal.timeout(timeoutMs) },
      }),
    { timeoutMs, what, pool, providers: ['gemini'] }
  );
}
