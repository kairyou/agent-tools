import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { parse as parseJsonc } from "jsonc-parser";
import { serviceRoot } from "./urls.mjs";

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

function providerConfig() {
  // Status lines can need the signing account for a synchronous cache lookup
  // before any asynchronous usage query has loaded the settings.
  if (!cachedConfig) {
    try {
      cachedConfig = parseProviderConfig(readFileSync(join(usageHome(), "config.jsonc"), "utf8"));
    } catch {
      cachedConfig = {};
    }
  }
  return cachedConfig;
}

export function gatewayRoot(baseUrl) {
  if (typeof baseUrl !== "string" || !URL.canParse(baseUrl)) return;
  const url = new URL(baseUrl);
  if (url.username || url.password || url.search || url.hash || !["http:", "https:"].includes(url.protocol)) return;
  return serviceRoot(url.href);
}

// Changing a balance field or its scale must invalidate both the old amount
// and any negative probe result for this gateway.
export function balanceRouteScope(baseUrl) {
  const routes = providerConfig().routes;
  if (!Array.isArray(routes)) return;
  const root = gatewayRoot(baseUrl);
  if (!root) return;
  const matches = routes.filter((route) => gatewayRoot(route?.baseUrl) === root);
  if (matches.length) return matches;
}

export function gatewayAccount({ baseUrl, key }) {
  const accounts = providerConfig().accounts;
  if (!Array.isArray(accounts)) return;
  const root = gatewayRoot(baseUrl);
  if (!root) return;
  const matches = accounts.filter((entry) => gatewayRoot(entry?.baseUrl) === root);
  const account = matches.find((entry) => key && credentialValue(entry.apiKey) === key) ??
    matches.find((entry) => entry.apiKey === undefined);
  if (!account || !["sub2api", "new-api", "aihubmix"].includes(account.type)) return;
  if (account.type === "aihubmix" && root !== "https://aihubmix.com") return;
  const token = credentialValue(account.token);
  const userId = String(account.userId ?? "").trim();
  if (!token || (account.type === "new-api" && !/^[1-9]\d*$/.test(userId))) return;
  return { root, type: account.type, token, userId };
}

export function cloudCredentials(id) {
  const configured = providerConfig()[id];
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
  if (id === "tencent") {
    return {
      accessKeyId: process.env.TENCENTCLOUD_SECRET_ID,
      accessKeySecret: process.env.TENCENTCLOUD_SECRET_KEY,
      sessionToken: process.env.TENCENTCLOUD_SESSION_TOKEN,
    };
  }
}
