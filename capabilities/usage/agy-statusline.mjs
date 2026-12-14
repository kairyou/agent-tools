import { dirname, join } from "node:path";
import { parse as parseJsonc } from "jsonc-parser";
import { usageCliHome } from "./lib/cli-settings.mjs";
import { agentConfig, readTextIfExists } from "./lib/config.mjs";
import { compactDurationUntil } from "./lib/format.mjs";
import { quotaPercentage, quotaPercentageDisplay, quotaPercentageSuffix } from "./lib/quota-percentage.mjs";
import { runUsageStatusline } from "./lib/statusline-command.mjs";

const text = (value) => typeof value === "string" ? value.trim() : "";

function quotaWindow(window, label, display, now) {
  const remaining = window?.remaining_fraction;
  if (!Number.isFinite(remaining) || remaining < 0 || remaining > 1) return;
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

async function formatOfficialQuota({ quota }) {
  if (!quota) return "";
  const display = quotaPercentageDisplay((await agentConfig()).quotaDisplay);
  const now = Date.now();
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
