// Paths, constants, config.jsonc access, and debug logging shared by the
// usage runtime modules.

import { readFile, writeFile, mkdir, open, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { parse as parseJsonc } from "jsonc-parser";

function installedUsageHome() {
  // Installed usage bundles sit next to the statusline's dist directory.
  // A launcher may no longer have the environment used to install them.
  const entry = dirname(fileURLToPath(import.meta.url));
  const directory = basename(entry) === "opencode" ? dirname(entry) : entry;
  const dist = dirname(directory);
  if (basename(directory) !== "usage" || basename(dist) !== "dist") return "";
  const home = dirname(dist);
  return existsSync(join(home, "config.jsonc")) ? home : "";
}

export const AGENT_TOOLS_HOME = process.env.AGENT_TOOLS_HOME || installedUsageHome() || join(homedir(), ".agent-tools");
export const AGENT_CONFIG_PATH = join(AGENT_TOOLS_HOME, "config.jsonc");
export const DEBUG_PATH = join(AGENT_TOOLS_HOME, "logs", "usage-debug.log");
export const CACHE_DIR = join(AGENT_TOOLS_HOME, "cache");
export const ROUTE_CACHE_PATH = join(CACHE_DIR, "usage-routes.json");
export const SNAPSHOT_PATH = join(CACHE_DIR, "usage-snapshot.json");
export const REFRESH_STATE_PATH = join(CACHE_DIR, "usage-refresh-state.json");
export const DEFAULT_USAGE_DAYS = 30;
export const MAX_USAGE_DAYS = 90;
export const DEFAULT_NEW_API_QUOTA_SCALE = 500000;

export async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

export async function readTextIfExists(path) {
  if (!existsSync(path)) return "";
  return readFile(path, "utf8");
}

let agentConfigCache;
export async function agentConfig() {
  if (agentConfigCache) return agentConfigCache;
  try {
    const raw = await readTextIfExists(AGENT_CONFIG_PATH);
    if (!raw.trim()) {
      agentConfigCache = {};
      return agentConfigCache;
    }
    const errors = [];
    const parsed = parseJsonc(raw.replace(/^\uFEFF/, ""), errors, { allowTrailingComma: true });
    agentConfigCache = (errors.length === 0 && parsed?.providerUsage) || {};
  } catch {
    agentConfigCache = {};
  }
  return agentConfigCache;
}

const DEBUG_LOG_MAX_BYTES = 256 * 1024;
const DEBUG_LOG_KEEP_BYTES = 128 * 1024;

async function rotateDebugLogIfNeeded() {
  try {
    const { size } = await stat(DEBUG_PATH);
    if (size <= DEBUG_LOG_MAX_BYTES) return;
    const handle = await open(DEBUG_PATH, "r");
    try {
      const buffer = Buffer.alloc(DEBUG_LOG_KEEP_BYTES);
      await handle.read(buffer, 0, DEBUG_LOG_KEEP_BYTES, size - DEBUG_LOG_KEEP_BYTES);
      await writeFile(DEBUG_PATH, buffer.toString("utf8").replace(/^[^\n]*\n?/, ""));
    } finally {
      await handle.close();
    }
  } catch {
    // Rotation is best-effort; appending must not fail because of it.
  }
}

export async function debugLog(event) {
  const config = await agentConfig();
  if (process.env.PROVIDER_USAGE_DEBUG !== "1" && config.debug !== true) return;
  try {
    await mkdir(dirname(DEBUG_PATH), { recursive: true });
    await rotateDebugLogIfNeeded();
    const line = JSON.stringify({ at: new Date().toISOString(), ...event });
    await writeFile(DEBUG_PATH, `${line}\n`, { flag: "a" });
  } catch { /* Debug logging must not interrupt usage queries. */ }
}

export async function providerUsageDays() {
  const config = await agentConfig();
  const value = Number(process.env.PROVIDER_USAGE_DAYS || config.days || DEFAULT_USAGE_DAYS);
  if (!Number.isInteger(value) || value <= 0) return DEFAULT_USAGE_DAYS;
  return Math.min(value, MAX_USAGE_DAYS);
}

export async function usagePreset() {
  const config = await agentConfig();
  return String(process.env.PROVIDER_USAGE_PRESET || config.preset || "auto").toLowerCase();
}

// Timing follows the caller's shape, so it is fixed rather than configurable:
// the hook never waits on the network (snapshot + background refresh), and
// every other caller either runs detached or is an explicit user request.
// Minimum gap between queries for one gateway account, however many hooks fire.
export const REFRESH_INTERVAL_MS = 60_000;

export async function newApiQuotaScale() {
  const config = await agentConfig();
  const scale = Number(config.newApiQuotaScale || DEFAULT_NEW_API_QUOTA_SCALE);
  return Number.isFinite(scale) && scale > 0 ? scale : 0;
}
