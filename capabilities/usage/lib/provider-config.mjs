import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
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
  if (!["usage", "statusline"].includes(basename(directory)) || basename(dist) !== "dist") return "";
  const home = dirname(dist);
  return existsSync(join(home, "config.jsonc")) ? home : "";
}

export function usageHome() {
  return process.env.AGENT_TOOLS_HOME || installedUsageHome() || join(homedir(), ".agent-tools");
}

let cachedConfig;

function parseProviderConfig(raw) {
  const errors = [];
  const parsed = parseJsonc(raw.replace(/^\uFEFF/, ""), errors, { allowTrailingComma: true });
  return (errors.length === 0 && parsed?.providerUsage) || {};
}

export async function loadProviderConfig(file) {
  if (cachedConfig) return cachedConfig;
  const raw = await readFile(file, "utf8").catch(() => "");
  cachedConfig ??= parseProviderConfig(raw);
  return cachedConfig;
}

function credentialValue(field) {
  if (typeof field === "string") return field.trim();
  const name = field?.env;
  if (typeof name === "string" && Object.hasOwn(process.env, name)) return process.env[name]?.trim();
}

export function cloudCredentials(id) {
  // Status lines can need the signing account for a synchronous cache lookup
  // before any asynchronous usage query has loaded the settings.
  if (!cachedConfig) {
    try {
      cachedConfig = parseProviderConfig(readFileSync(join(usageHome(), "config.jsonc"), "utf8"));
    } catch {
      cachedConfig = {};
    }
  }
  const configured = cachedConfig[id];
  // Resolve the pair together so a missing reference never borrows another account's key.
  if (configured != null) {
    return {
      accessKeyId: credentialValue(configured.accessKeyId),
      accessKeySecret: credentialValue(configured.accessKeySecret),
    };
  }
  if (id === "bailian") {
    return {
      accessKeyId: process.env.ALIBABA_CLOUD_ACCESS_KEY_ID,
      accessKeySecret: process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET,
      sessionToken: process.env.ALIBABA_CLOUD_SECURITY_TOKEN,
    };
  }
  if (id === "ark") {
    return {
      accessKeyId: process.env.VOLCENGINE_ACCESS_KEY,
      accessKeySecret: process.env.VOLCENGINE_SECRET_KEY,
      sessionToken: process.env.VOLCENGINE_SESSION_TOKEN,
    };
  }
}
