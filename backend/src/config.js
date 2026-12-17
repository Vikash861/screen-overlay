import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// Standalone/dev: load <project>/.env. In the packaged app the desktop shell sets
// process.env from the user's saved settings instead.
dotenv.config({ path: path.join(root, '.env'), quiet: true });

// Getters, so a key saved in the app's settings takes effect without a restart.
export const config = {
  get googleApiKey() { return process.env.GOOGLE_API_KEY || ''; },
  get geminiModel() { return process.env.GEMINI_MODEL || 'gemini-flash-latest'; },
  get port() { return Number(process.env.PORT || 8000); },
  get dbPath() { return path.resolve(root, process.env.DB_PATH || 'overlay.db'); },
  get maxToolRounds() { return Number(process.env.MAX_TOOL_ROUNDS || 4); },
  get tavilyApiKey() { return process.env.TAVILY_API_KEY || ''; },
  get groqApiKey() { return process.env.GROQ_API_KEY || ''; },
  get groqModel() { return process.env.GROQ_MODEL || 'openai/gpt-oss-120b'; },
  // Its own variable name, so a key set on this computer for other tools
  // (ANTHROPIC_API_KEY) is never picked up and billed without being asked.
  get claudeApiKey() { return process.env.CLAUDE_API_KEY || ''; },
  get claudeModel() { return process.env.CLAUDE_MODEL || 'claude-opus-5-5'; },
  /** Which provider answers chat first: 'gemini', 'groq' or 'claude'. The others are fallbacks. */
  get provider() { return ['groq', 'claude'].includes(process.env.LLM_PROVIDER) ? process.env.LLM_PROVIDER : 'gemini'; },
};
