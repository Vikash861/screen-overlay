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
  get geminiModel() { return process.env.GEMINI_MODEL || 'gemini-2.5-flash'; },
  get port() { return Number(process.env.PORT || 8000); },
  get dbPath() { return path.resolve(root, process.env.DB_PATH || 'overlay.db'); },
  get maxToolRounds() { return Number(process.env.MAX_TOOL_ROUNDS || 4); },
  get tavilyApiKey() { return process.env.TAVILY_API_KEY || ''; },
};
