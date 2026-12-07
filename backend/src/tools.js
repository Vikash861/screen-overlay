import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { config } from './config.js';
import { generateContent, poolExhausted } from './gemini.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

const decode = (s) =>
  s
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Tavily (needs TAVILY_API_KEY). */
async function searchTavily(query, max) {
  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.tavilyApiKey}` },
    body: JSON.stringify({ query, max_results: max }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Tavily ${res.status}`);
  const data = await res.json();
  return (data.results || []).map((r) => ({ title: r.title, url: r.url, snippet: r.content }));
}

/** DuckDuckGo HTML endpoint (no key needed). */
async function searchDuckDuckGo(query, max) {
  const res = await fetch('https://html.duckduckgo.com/html/', {
    method: 'POST',
    headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ q: query }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`DuckDuckGo ${res.status}`);
  const html = await res.text();
  const results = [];
  const re =
    /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html)) && results.length < max) {
    let url = m[1];
    const uddg = url.match(/[?&]uddg=([^&]+)/); // DDG wraps links in a redirect
    if (uddg) url = decodeURIComponent(uddg[1]);
    if (url.startsWith('//')) url = 'https:' + url;
    if (url.includes('duckduckgo.com/y.js')) continue; // ads
    results.push({ title: decode(m[2]), url, snippet: decode(m[3]) });
  }
  return results;
}

/**
 * Google Search via Gemini grounding (uses the same GOOGLE_API_KEY).
 * A separate Gemini call that only searches, so it does not clash with function calling.
 */
async function searchGoogleGrounding(query, max) {
  if (!config.googleApiKey) throw new Error('GOOGLE_API_KEY not set');
  // Every model failed a search in the last 2 minutes (usually the free-tier search
  // quota): don't wait on them again.
  if (poolExhausted('search')) throw new Error('Google Search through Gemini is unavailable right now (quota or overload)');
  const { result: res } = await generateContent(
    {
      contents: `Search the web and give a factual, detailed summary answering: ${query}`,
      config: { tools: [{ googleSearch: {} }], temperature: 0 },
    },
    { timeoutMs: 20000, what: 'Web search', pool: 'search' }
  );
  const meta = res.candidates?.[0]?.groundingMetadata;
  const sources = (meta?.groundingChunks || [])
    .map((c) => c.web)
    .filter(Boolean)
    .slice(0, max)
    .map((w) => ({ title: w.title || w.domain || 'source', url: w.uri, snippet: '' }));
  const summary = res.text || '';
  if (!summary && !sources.length) return [];
  // First entry carries the summary; the rest are the sources it used.
  return [{ title: 'Search summary', url: '', snippet: summary }, ...sources];
}

export async function webSearch(query, max = 5) {
  max = Math.max(1, Math.min(Number(max) || 5, 10));
  const engines = [
    ...(config.tavilyApiKey ? [searchTavily] : []),
    ...(config.googleApiKey ? [searchGoogleGrounding] : []),
    searchDuckDuckGo,
  ];
  let lastError;
  for (const engine of engines) {
    try {
      const results = await engine(query, max);
      if (results.length) return results;
    } catch (err) {
      lastError = err;
    }
  }
  if (lastError) throw lastError;
  return [];
}

export const webSearchTool = tool(
  async ({ query, max_results }) => {
    try {
      const results = await webSearch(query, max_results);
      if (!results.length) return 'No results found.';
      return results
        .map((r, i) => [`${i + 1}. ${r.title}`, r.url && `   ${r.url}`, r.snippet && `   ${r.snippet}`].filter(Boolean).join('\n'))
        .join('\n');
    } catch (err) {
      return `Web search failed: ${err.message}`;
    }
  },
  {
    name: 'web_search',
    description:
      'Search the web for current information. Use for recent events, facts you are unsure of, ' +
      'documentation, prices, or anything that may have changed. Returns title, URL and snippet per result.',
    schema: z.object({
      query: z.string().describe('The search query'),
      max_results: z.number().int().min(1).max(10).optional().describe('How many results (default 5)'),
    }),
  }
);

export const TOOLS = [webSearchTool];
export const TOOLS_BY_NAME = Object.fromEntries(TOOLS.map((t) => [t.name, t]));
