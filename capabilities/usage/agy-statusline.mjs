import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { parse as parseJsonc } from "jsonc-parser";
import { usageCliHome } from "./lib/cli-settings.mjs";
import { agentConfig, CACHE_DIR, readTextIfExists } from "./lib/config.mjs";
import { readJsonCache, updateJsonCache } from "./lib/cache.mjs";
import { compactDurationUntil } from "./lib/countdown.mjs";
import { quotaPercentage, quotaPercentageDisplay, quotaPercentageSuffix } from "./lib/quota-percentage.mjs";
import { runUsageStatusline } from "./lib/statusline-command.mjs";

const text = (value) => typeof value === "string" ? value.trim() : "";

function quotaWindow(window, label, display, now) {
  const remaining = window?.remaining_fraction;
  if (window?.disabled || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) return;
  const absoluteReset = typeof window.reset_time === "string" ? Date.parse(window.reset_time) : NaN;
  const relativeReset = Number.isFinite(window.reset_in_seconds) ? now + window.reset_in_seconds * 1000 : undefined;
  const resetAt = Number.isFinite(absoluteReset) ? absoluteReset : relativeReset;
  return {
    value: `${label} ${quotaPercentage((1 - remaining) * 100, display, 1)}`,
    reset: compactDurationUntil(resetAt, now),
  };
}

function formatGroup(quota, label, entries, display, now) {
  const windows = entries.map(([id, name]) => quotaWindow(quota[id], name, display, now)).filter(Boolean);
  if (!windows.length) return "";
  const rendered = windows.map(({ value, reset }, index) => {
    const suffix = index === windows.length - 1 ? quotaPercentageSuffix(display) : "";
    return `${value}${suffix}${reset ? ` ⟳\u2009${reset}` : ""}`;
  });
  return `${label} ${rendered.join(" / ")}`;
}

// Google replicas can briefly return a previous, still unexpired window.
// Only compare absolute reset times within the same signed-in account and tier.
const QUOTA_FILE = join(CACHE_DIR, "agy-quota.json");
const HOLD_MS = 2 * 60 * 60_000;

async function currentQuota(quota, email, tier, now) {
  if (!text(email)) return quota;
  const account = createHash("sha256").update(JSON.stringify([text(email).toLowerCase(), tier])).digest("hex");
  const current = { ...quota };
  function merge(items) {
    let changed = false;
    for (const [id, window] of Object.entries(quota)) {
      const reset = Date.parse(window?.reset_time);
      const left = window?.remaining_fraction;
      if (window?.disabled || !Number.isFinite(left) || left < 0 || left > 1 || !Number.isFinite(reset)) continue;
      const key = `${account}:${id}`;
      const prior = items[key];
      const age = now - Date.parse(prior?.updatedAt);
      if (prior?.reset > now && prior.reset > reset + 60_000 && age < HOLD_MS) {
        current[id] = { remaining_fraction: prior.left, reset_time: new Date(prior.reset).toISOString() };
        continue;
      }
      current[id] = window;
      if (reset <= now || (prior?.reset === reset && prior.left === left && age < 60_000)) continue;
      items[key] = { reset, left, updatedAt: new Date(now).toISOString() };
      changed = true;
    }
    return changed;
  }
  if (merge((await readJsonCache(QUOTA_FILE, "items")).items)) {
    await updateJsonCache(QUOTA_FILE, "items", "agy-quota", merge);
  }
  return current;
}

async function formatOfficialQuota({ quota, email, plan_tier }) {
  if (!quota) return "";
  const display = quotaPercentageDisplay((await agentConfig()).quotaDisplay);
  const now = Date.now();
  quota = await currentQuota(quota, email, plan_tier, now);
  return [
    formatGroup(quota, "Gemini", [["gemini-5h", "5h"], ["gemini-weekly", "7d"]], display, now),
    formatGroup(quota, "Claude/GPT", [["3p-5h", "5h"], ["3p-weekly", "7d"]], display, now),
    formatGroup(quota, "Argon", [["gemini-argon-wtu-weekly", "7d"]], display, now),
  ].filter(Boolean).join(" | ");
}

async function readSettings(file) {
  const raw = await readTextIfExists(file);
  if (!raw.trim()) return {};
  const errors = [];
  const parsed = parseJsonc(raw.replace(/^\uFEFF/, ""), errors, { allowTrailingComma: true });
  if (errors.length) throw new Error("Invalid Antigravity CLI settings");
  return parsed || {};
}

function relayContext(baseUrl, key) {
  if (!baseUrl || !key) return;
  const url = new URL(baseUrl);
  if (url.username || url.password || url.hostname.replace(/\.$/, "") === "generativelanguage.googleapis.com") return;
  return { providerName: "gemini", baseUrl, key };
}

async function resolveContext() {
  const cliHome = usageCliHome("agy");
  const { gateway } = await readSettings(join(dirname(cliHome), "config", "config.json"));
  const gatewayUrl = text(process.env.AGY_LLM_GATEWAY_URL);
  if (gateway?.enabled === true || gatewayUrl) {
    return relayContext(gatewayUrl || text(gateway?.url),
      text(process.env.AGY_LLM_GATEWAY_API_KEY) || text(gateway?.apiKey));
  }

  if ((await readSettings(join(cliHome, "settings.json"))).modelProvider !== "gemini") return;
  return relayContext(text(process.env.GOOGLE_GEMINI_BASE_URL), text(process.env.GEMINI_API_KEY));
}

// Interactive transcripts do not record per-response generation time yet.
await runUsageStatusline("agy", resolveContext, async () => "", formatOfficialQuota);
