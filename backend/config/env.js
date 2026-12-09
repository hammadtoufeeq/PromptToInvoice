// Load backend/.env no matter which folder the server is started from.
// `override: true` makes the .env file win over any GEMINI_API_KEY / MONGODB_URI
// that is already set in the OS environment (a stale system variable on Windows
// silently shadows .env otherwise).
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.join(__dirname, "..", ".env");

const result = dotenv.config({ path: envPath, override: true, quiet: true });
if (result.error) {
  console.warn(`[env] Could not read ${envPath} (${result.error.code || result.error.message})`);
} else {
  console.log(`[env] Loaded ${envPath}`);
}

// Strip whitespace and accidental surrounding quotes from a value.
export function cleanEnv(name) {
  const raw = process.env[name];
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/^['"]|['"]$/g, "").trim();
}
