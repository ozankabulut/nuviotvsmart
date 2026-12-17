// Copies selected Vercel environment variables into local.properties so the
// runtime env (nuvio.env.js) gets keys that must not live in the public repo.
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const target = path.join(rootDir, "local.properties");
const KEYS = ["TMDB_API_KEY", "VIDAA_PROXY_URL", "VIDAA_PROXY_TOKEN"];

let source;
try {
  source = await readFile(target, "utf8");
} catch {
  source = await readFile(path.join(rootDir, "local.example.properties"), "utf8");
}
const lines = source.split(/\r?\n/);
for (const key of KEYS) {
  const value = String(process.env[key] || "").trim();
  if (!value) continue;
  const index = lines.findIndex((line) => line.startsWith(`${key}=`));
  if (index >= 0) lines[index] = `${key}=${value}`;
  else lines.push(`${key}=${value}`);
  console.log(`${key} applied from environment; value not logged.`);
}
await writeFile(target, lines.join("\n"), { mode: 0o600 });
