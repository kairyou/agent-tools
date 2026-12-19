// Known gateway usage endpoints and the probing order for a given context.

import { readdir } from "node:fs/promises";
import { basename, extname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { requestJson, requestPrivateJson } from "./http.mjs";
import { gatewayAccount, gatewayRoot } from "./provider-config.mjs";
import { accountRoutes, withAccountBalance } from "./gateway-account.mjs";
import { planQueries } from "./plan-queries.mjs";
import {
  AGENT_TOOLS_HOME,
  agentConfig,
  usagePreset,
  newApiQuotaScale,
  providerUsageDays,
  debugLog,
} from "./config.mjs";
import {
  cleanBaseUrl,
  cloudPlanFor,
  serviceRoot,
  joinUrl,
  hostIncludes,
  isOpenCodeGo,
  usageRouteCacheKey,
} from "./urls.mjs";
import {
  pickNumber,
  formatMoney,
  usageRoot,
  hasV1UsageFields,
  formatQuota,
  newApiTokenQuota,
  formatNewApiTokenLine,
  formatOneApiBillingLine,
  hasSpendableOneApiLimit,
  formatOpenRouterLine,
  formatClaudeCodeHubLine,
  formatCommandCodeLine,
} from "./format.mjs";
import { arkPlan, bailianPlan, tencentPlan } from "./cloud-plans.mjs";
import { balanceProviders } from "./provider-balances.mjs";
import { readRouteCache } from "./cache.mjs";

async function subscriptionUrl(baseUrl) {
  const clean = baseUrl.replace(/\/+$/, "");
  const url = clean.endsWith("/v1") ? `${clean}/usage` : `${clean}/v1/usage`;
  return `${url}?days=${await providerUsageDays()}`;
}

function usageResult(context, source, text, raw) {
  return {
    updatedAt: new Date().toISOString(),
    baseUrl: context.baseUrl,
    provider: context.providerName,
    source,
    text,
    raw,
  };
}

// Sub2API and several private OpenAI-compatible gateways expose a lightweight
// OpenAI-style endpoint at /v1/usage. This is intentionally probed first for
// generic non-OpenAI base URLs because it does not require a management token.
async function fetchV1Usage(context) {
  const json = await requestJson(await subscriptionUrl(context.baseUrl), {
    key: context.key,
    name: "v1 usage",
  });
  const root = usageRoot(json);
  if (!hasV1UsageFields(root)) throw new Error("v1 usage payload has no usage fields");
  let text = await formatQuota(json);
  if (!text) throw new Error("v1 usage payload has no displayable usage");
  if (root.mode === "quota_limited" || (root.mode === "unrestricted" && root.planName)) {
    const rate = await sub2ApiRate(context);
    if (rate !== undefined) text += ` | rate ${rate}×`;
  }
  return usageResult(context, "v1-usage", text, json);
}

// Older Sub2API versions have no billing endpoint. Keep a slow or missing
// optional rate from holding up a valid usage reading for a full timeout.
async function sub2ApiRate(context) {
  const url = joinUrl(serviceRoot(context.baseUrl), "/v1/sub2api/billing");
  try {
    const billing = await requestJson(url, { key: context.key, name: "Sub2API billing", timeoutMs: 1500 });
    if (billing?.object !== "sub2api.key_billing") return;
    const rate = pickNumber(billing, ["resolved_rate_multiplier", "group_rate_multiplier"]);
    if (rate >= 0) return rate;
  } catch {
    // The primary usage request already succeeded.
  }
}

// New API exposes a read-only usage endpoint authenticated by the same relay
// API key used for model requests.
async function fetchNewApiTokenUsage(context) {
  const json = await requestJson(joinUrl(serviceRoot(context.baseUrl), "/api/usage/token/"), {
    key: context.key,
    name: "New API token usage",
  });
  const { quota, used, remaining, unlimited } = newApiTokenQuota(json);
  const scale = await newApiQuotaScale();
  const scaled = (value) => scale && value !== undefined ? value / scale : value;
  const normalized = {
    mode: "quota_limited",
    unlimited,
    quota: {
      limit: unlimited ? undefined : scaled(quota),
      used: scaled(used),
      remaining: scaled(remaining),
    },
    unit: scale ? "USD" : "quota",
    source: "newapi-token",
    raw: json,
  };
  return usageResult(context, "newapi-token", await formatNewApiTokenLine(json), normalized);
}

// One API's legacy OpenAI billing endpoints use the same relay API key as
// model requests. Subscription reports the total quota; usage reports cents.
async function fetchOneApiBillingUsage(context) {
  const base = serviceRoot(context.baseUrl);
  const subscription = await requestJson(joinUrl(base, "/v1/dashboard/billing/subscription"), {
    key: context.key,
    name: "One API billing subscription",
  });
  const usage = await requestJson(joinUrl(base, "/v1/dashboard/billing/usage"), {
    key: context.key,
    name: "One API billing usage",
  });
  const limit = pickNumber(subscription, ["hard_limit_usd", "hardLimitUsd"]);
  const usageCents = pickNumber(usage, ["total_usage", "totalUsage"]);
  if (limit === undefined || usageCents === undefined) {
    throw new Error("One API billing payload has no quota fields");
  }
  const used = usageCents / 100;
  const spendableLimit = hasSpendableOneApiLimit(limit);
  const normalized = {
    mode: spendableLimit ? "quota_limited" : "unrestricted",
    ...(spendableLimit ? {
      quota: {
        limit,
        used,
        remaining: Math.max(0, limit - used),
      },
    } : { used }),
    unit: "USD",
    source: "oneapi-billing",
    raw: { subscription, usage },
  };
  return usageResult(
    context,
    "oneapi-billing",
    formatOneApiBillingLine(limit, used),
    normalized
  );
}

// Claude Code Hub exposes self-scoped quota windows to the same API key used
// for model requests. The endpoint accepts the existing Bearer authentication.
async function fetchClaudeCodeHubUsage(context) {
  const base = cleanBaseUrl(context.baseUrl)
    .replace(/\/api\/v1$/i, "")
    .replace(/\/v1$/i, "");
  const json = await requestJson(joinUrl(base, "/api/v1/me/quota"), {
    key: context.key,
    name: "Claude Code Hub quota",
  });
  return usageResult(
    context,
    "claude-code-hub",
    formatClaudeCodeHubLine(json),
    json
  );
}

// The account's purchased credits and this key's own limit have different scopes.
async function fetchOpenRouterUsage(context) {
  const root = cleanBaseUrl(context.baseUrl);
  const base = root.endsWith("/api/v1") ? root : joinUrl(serviceRoot(root), "/api/v1");
  const [key, credits] = await Promise.allSettled([
    requestJson(joinUrl(base, "/key"), { key: context.key, name: "openrouter-key" }),
    requestJson(joinUrl(base, "/credits"), { key: context.key, name: "openrouter-credits" }),
  ]);
  if (key.status === "rejected" && credits.status === "rejected") throw key.reason;
  const text = formatOpenRouterLine(key.value, credits.value);
  return usageResult(context, key.value ? "openrouter-key" : "openrouter-credits", text, key.value ?? credits.value);
}

// Command Code exposes subscription credits and rolling windows through the
// same internal endpoint used by its `/usage` overlay. This route is opt-in
// via the commandcode preset or the official host and is intentionally kept
// out of generic probing because the endpoint is not a documented Provider API.
async function fetchCommandCodeUsage(context) {
  const base = cleanBaseUrl(context.baseUrl)
    .replace(/\/provider\/v1$/i, "")
    .replace(/\/provider$/i, "")
    .replace(/\/v1$/i, "");
  const json = await requestJson(joinUrl(base, "/alpha/billing/credits"), {
    key: context.key,
    name: "Command Code billing credits",
  });
  return usageResult(context, "commandcode-billing", formatCommandCodeLine(json), json);
}

const USAGE_ROUTES = {
  "v1-usage": {
    id: "v1-usage",
    path: "/v1/usage",
    run: fetchV1Usage,
  },
  "newapi-token": {
    id: "newapi-token",
    path: "/api/usage/token/",
    run: fetchNewApiTokenUsage,
  },
  "oneapi-billing": {
    id: "oneapi-billing",
    path: "/v1/dashboard/billing/subscription",
    run: fetchOneApiBillingUsage,
  },
  "openrouter": {
    id: "openrouter",
    path: "/api/v1/key",
    run: fetchOpenRouterUsage,
  },
  "claude-code-hub": {
    id: "claude-code-hub",
    path: "/api/v1/me/quota",
    run: fetchClaudeCodeHubUsage,
  },
  "commandcode": {
    id: "commandcode",
    path: "/alpha/billing/credits",
    run: fetchCommandCodeUsage,
  },
};

for (const [id, query] of Object.entries({ ark: arkPlan, bailian: bailianPlan, tencent: tencentPlan })) {
  USAGE_ROUTES[id] = {
    id,
    path: { ark: "open.volcengineapi.com", bailian: "/cli/api.json", tencent: "tokenhub.tencentcloudapi.com" }[id],
    async run(context) {
      const plan = cloudPlanFor(context.baseUrl);
      if (plan?.id !== id) throw new Error(`${id} requires an official plan endpoint`);
      const text = await query(plan);
      if (!text) throw new Error(`${id} returned no quota`);
      return usageResult(context, id, text);
    },
  };
}

const balanceRouteByHost = new Map();
for (const [id, provider] of Object.entries(planQueries)) {
  for (const host of provider.hosts) balanceRouteByHost.set(host, id);
  USAGE_ROUTES[id] = {
    id, path: provider.path,
    async run(context) {
      const url = new URL(context.baseUrl);
      const matches = id === "opencode-go" ? isOpenCodeGo(url) : provider.hosts.includes(url.hostname);
      if (!matches || url.protocol !== "https:" || url.port || url.username || url.password) {
        throw new Error(`${id} requires an official endpoint`);
      }
      const text = await provider.query(new URL(provider.path, url), context.key);
      if (!text) throw new Error(`${id} returned no balance or quota`);
      return usageResult(context, id, text);
    },
  };
}

for (const [id, provider] of Object.entries(balanceProviders)) {
  for (const host of provider.hosts) balanceRouteByHost.set(host, id);
  USAGE_ROUTES[id] = {
    id,
    path: provider.path,
    async run(context) {
      const url = new URL(provider.path, context.baseUrl);
      const data = await requestJson(url.href, { key: context.key, name: id });
      const text = await provider.format(data, url.hostname);
      if (!text) throw new Error(`${id} returned no balance or quota`);
      return usageResult(context, id, text, data);
    },
  };
}

// User-authored gateway routes, declared in config.jsonc:
//   "providerUsage": { "routes": ["custom/my-gateway.mjs"] }
// Paths resolve against ~/.agent-tools. Each module exports
// `export async function run(context, helpers)` plus an optional
// `export const meta = { id }` (id defaults to the file name). Broken modules
// are logged and skipped so a bad custom route cannot break the built-ins.
const CUSTOM_ROUTE_HELPERS = { requestJson, agentConfig };

let customRoutesPromise;
function customRoutes() {
  customRoutesPromise ||= loadCustomRoutes();
  return customRoutesPromise;
}

async function loadRouteModule(file, spec) {
  try {
    const mod = await import(pathToFileURL(file).href);
    if (typeof mod.run !== "function") {
      throw new Error("missing `export async function run(context, helpers)`");
    }
    const id = String(mod.meta?.id || basename(file, extname(file)));
    return {
      id,
      path: spec,
      run: async (context) => {
        const result = await mod.run(context, CUSTOM_ROUTE_HELPERS);
        if (typeof result?.text !== "string" || !result.text) {
          throw new Error(`custom route ${id} returned no text`);
        }
        return {
          updatedAt: new Date().toISOString(),
          baseUrl: context.baseUrl,
          provider: context.providerName,
          source: id,
          ...result,
        };
      },
    };
  } catch (error) {
    await debugLog({ source: "custom-route", file, error: error?.message });
    return null;
  }
}

// Simple GET routes use the model key only on the configured gateway origin.
function balanceRoute({ baseUrl, path, field, scale = 1, currency = "USD" }, index) {
  const root = gatewayRoot(baseUrl);
  if (!root || typeof path !== "string" || !path.startsWith("/") || !URL.canParse(path, root)) return;
  const url = new URL(path, root);
  if (url.origin !== new URL(root).origin || url.username || url.password || url.hash) return;
  if (typeof field !== "string" || !field || !Number.isFinite(scale) || scale <= 0) return;
  const symbol = { USD: "$", CNY: "¥" }[currency];
  if (typeof symbol !== "string") return;
  const keys = field.split(".");
  const leaf = keys.pop();
  const id = `balance-${index}`;
  return {
    id, path: url.pathname, root,
    async run(context) {
      const data = await requestPrivateJson(url, { headers: { authorization: `Bearer ${context.key}`, accept: "application/json" } });
      const parent = keys.reduce((obj, key) => obj != null && Object.hasOwn(obj, key) ? obj[key] : undefined, data);
      const value = pickNumber(parent, [leaf]);
      if (value === undefined || data?.success === false) throw new Error("No balance at configured field");
      return usageResult(context, id, `balance ${formatMoney(value / scale, symbol)}`);
    },
  };
}

async function loadCustomRoutes() {
  const routes = [];

  // config-declared routes probe first, in config order.
  const config = await agentConfig();
  const specs = Array.isArray(config.routes) ? config.routes : [];
  for (const [index, spec] of specs.entries()) {
    if (spec && typeof spec === "object") {
      const route = balanceRoute(spec, index);
      if (route) routes.push(route);
      continue;
    }
    if (typeof spec !== "string" || !spec.trim()) continue;
    const file = isAbsolute(spec) ? spec : join(AGENT_TOOLS_HOME, spec);
    const route = await loadRouteModule(file, spec);
    if (route) routes.push(route);
  }

  // Repo-shipped routes: the installer replaces this directory from the
  // package's dist/usage/routes on every install, so a fork can distribute
  // gateways to everyone under git control. Config-declared ids win.
  const packagedDir = join(AGENT_TOOLS_HOME, "dist", "usage", "routes");
  let packaged = [];
  try {
    packaged = (await readdir(packagedDir)).filter((n) => n.endsWith(".mjs")).sort();
  } catch {
    packaged = [];
  }
  for (const name of packaged) {
    const route = await loadRouteModule(join(packagedDir, name), `dist/usage/routes/${name}`);
    if (route && !routes.some((existing) => existing.id === route.id)) routes.push(route);
  }

  return routes;
}

// Presets primarily select API-key usage protocols. Brand aliases map to a
// shared protocol when the upstream gateway exposes the same endpoints.
async function usageRouteIds(context, account, customIds) {
  const preset = await usagePreset();
  const routes = {
    "sub2api": ["v1-usage"],
    "openai-compatible": ["v1-usage"],
    "new-api": ["newapi-token"],
    "one-api": ["oneapi-billing"],
    "one-hub": ["oneapi-billing"],
    "done-hub": ["oneapi-billing"],
    "openrouter": ["openrouter"],
    "claude-code-hub": ["claude-code-hub"],
    "commandcode": ["commandcode"],
  };
  if (Object.hasOwn(routes, preset)) return routes[preset];

  // A preset naming a registered route id (built-in or custom) selects it.
  if (preset !== "auto") return [preset];

  // Declared custom routes probe first, in config order.
  const cloud = cloudPlanFor(context.baseUrl);
  if (cloud) return [...new Set([...customIds, cloud.id])];
  const url = URL.canParse(context.baseUrl) ? new URL(context.baseUrl) : null;
  if (url?.hostname === "opencode.ai") return isOpenCodeGo(url) ? [...customIds, "opencode-go"] : customIds;
  // SiliconFlow retired balance lookup. Avoid probing relay APIs on its inference hosts.
  if (url?.hostname === "api.siliconflow.cn" || url?.hostname === "api.siliconflow.com") return customIds;
  if (account) return [...new Set([...customIds, accountRoutes[account.type]])];
  let provider = balanceRouteByHost.get(url?.hostname);
  if (provider === "glm-plan") {
    if (/^\/api\/paas(?:\/|$)/.test(url.pathname)) provider = "glm";
    else if (!/^\/api\/coding(?:\/|$)/.test(url.pathname)) {
      // The Anthropic endpoint serves both plans and pay-as-you-go accounts.
      return [...new Set([...customIds, "glm-plan", "glm"])];
    }
  }
  if (provider === "minimax-plan" && url.hostname !== "api.minimax.io" && context.key?.startsWith("sk-api-")) {
    provider = "minimax";
  }
  if (provider === "kimi-code" && !/^\/coding(?:\/|$)/.test(url.pathname)) provider = undefined;
  if (provider === "stepfun" && /^\/step_plan(?:\/|$)/.test(url.pathname)) provider = "stepfun-plan";
  if (provider) return [...new Set([...customIds, provider])];
  const builtinIds = hostIncludes(context.baseUrl, "openrouter.ai")
    ? ["openrouter"]
    : hostIncludes(context.baseUrl, "commandcode.ai")
      ? ["commandcode"]
    : ["v1-usage", "newapi-token", "oneapi-billing", "claude-code-hub"];
  return [...new Set([...customIds, ...builtinIds])];
}

async function cachedUsageRoute(context, registry) {
  const cache = await readRouteCache();
  const key = usageRouteCacheKey(context.baseUrl);
  const route = cache.routes[key];
  return route?.route && registry[route.route] ? route : null;
}

export async function orderedUsageRoutes(context) {
  const root = gatewayRoot(context.baseUrl);
  const custom = (await customRoutes()).filter((route) => !route.root || route.root === root);
  const registry = { __proto__: null, ...USAGE_ROUTES };
  for (const route of custom) registry[route.id] = route;
  const account = gatewayAccount(context);
  const routeIds = await usageRouteIds(context, account, custom.map((route) => route.id));
  if (account) {
    const id = accountRoutes[account.type];
    if (registry[id] === USAGE_ROUTES[id]) registry[id] = withAccountBalance(registry[id], account);
  }
  const selected = routeIds.map((id) => registry[id]).filter(Boolean);
  if (selected.length < 2 || selected.some((route) => route.root)) return selected;
  const cached = await cachedUsageRoute(context, registry);
  // The GLM Anthropic URL is shared by plans and wallets. A cached wallet from
  // another key must not shadow the current key's plan on this same URL.
  const walletFallback = cached?.route === "glm" && routeIds.includes("glm-plan");
  if (!cached || walletFallback || !routeIds.includes(cached.route)) {
    return selected;
  }
  await debugLog({
    source: "route-cache",
    key: usageRouteCacheKey(context.baseUrl),
    route: cached.route,
    path: cached.path || registry[cached.route]?.path || "",
  });
  return [cached.route, ...routeIds.filter((id) => id !== cached.route)]
    .map((id) => registry[id])
    .filter(Boolean);
}
