import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { CACHE_DIR } from "./config.mjs";
import { readJsonCache, updateJsonCache } from "./cache.mjs";
import { usageAccountCacheKey } from "./cache-policy.mjs";
import { glmPlan } from "./coding-plans.mjs";
import { formatCredits, formatMoney, pickNumber, usageRoot } from "./format.mjs";
import { requestPrivateJson } from "./http.mjs";
import { percentWindows } from "./plan-windows.mjs";

function get(url, key, headers = {}) {
  return requestPrivateJson(new URL(url), {
    headers: { accept: "application/json", authorization: `Bearer ${key}`, ...headers },
  });
}

const GLM_TEAMS = join(CACHE_DIR, "glm-teams.json");

async function glmProjects(url, headers) {
  const customer = await requestPrivateJson(new URL("/api/biz/customer/getCustomerInfo", url), { headers });
  const organizations = customer?.data?.organizations;
  if (customer?.success === false || !Array.isArray(organizations)) return [];
  const teams = new Map();
  for (const organization of organizations) {
    const org = String(organization?.organizationId ?? "").trim();
    if (!org || !Array.isArray(organization.projects)) continue;
    for (const entry of organization.projects) {
      const project = String(entry?.projectId ?? "").trim();
      if (project && Number(entry.projectType) === 2) teams.set(JSON.stringify([org, project]), { org, project });
    }
  }
  return teams.values();
}

async function glmQuota(url, key) {
  const headers = { authorization: key, accept: "application/json" };
  const personal = await requestPrivateJson(url, { headers });
  const code = Number(personal?.error?.code ?? personal?.code);
  if (code >= 1000 && code <= 1005) return "";
  const text = await glmPlan(personal);
  if (text) return url.hostname === "open.bigmodel.cn" ? text + await glmBooster(url, key) : text;

  const account = usageAccountCacheKey({ baseUrl: url.origin, key });
  const cached = (await readJsonCache(GLM_TEAMS, "items")).items[account];
  const teamUrl = new URL("?type=2", url);
  async function teamQuota({ org, project }) {
    try {
      const data = await requestPrivateJson(teamUrl, {
        headers: { ...headers, "bigmodel-organization": org, "bigmodel-project": project },
      });
      return glmPlan(data);
    } catch (error) {
      // Losing access to a project doesn't invalidate the key for other teams.
      if (error.status !== 403 && error.status !== 404) throw error;
      return "";
    }
  }
  // The same key normally belongs to one project. Recheck membership after
  // half an hour or when that project no longer reports any windows.
  const recent = cached && Date.now() - Date.parse(cached.updatedAt) < 30 * 60_000;
  if (recent) {
    const quota = await teamQuota(cached);
    if (quota) return quota;
  }
  // Bound discovery for keys belonging to large organizations.
  let tried = 0;
  for (const team of await glmProjects(url, headers)) {
    if (recent && team.org === cached.org && team.project === cached.project) continue;
    if (++tried > 3) break;
    const quota = await teamQuota(team);
    if (!quota) continue;
    await updateJsonCache(GLM_TEAMS, "items", "glm-team", (items) => {
      items[account] = { ...team, updatedAt: new Date().toISOString() };
    });
    return quota;
  }
  return "";
}

async function glmBooster(url, key) {
  // Only the mainland GLM console reports booster packs. An unavailable
  // add-on must not delay the main quota beyond a short secondary query.
  const endpoint = new URL("/api/biz/boosterPack/usage/remaining", url);
  const response = await requestPrivateJson(endpoint, {
    headers: { authorization: key }, timeoutMs: 1500,
  }).catch(() => null);
  if (!response?.data || response.success === false || ![undefined, 0, "0", 200, "200"].includes(response.code)) return "";
  const data = response.data;
  let left = pickNumber(data, ["totalBalance"]);
  if (left === undefined) {
    const total = pickNumber(data, ["totalMagnitude"]);
    const percent = pickNumber(data, ["remainingPercent"]);
    if (total === undefined || percent === undefined) return "";
    left = total * percent / 100;
  }
  return ` | extra ${formatCredits(Math.max(0, left))} credits`;
}

async function openCodeGo(url, key) {
  if (key === "public") return "";
  const session = randomUUID();
  const { usage } = await get(url, key, {
    "x-opencode-session": session, "x-opencode-session-id": session,
  });
  const windows = [];
  for (const [field, label] of [["rolling", "5h"], ["weekly", "7d"], ["monthly", "M"]]) {
    const item = usage?.[field];
    const used = pickNumber(item, ["percent"]);
    if (used !== undefined) windows.push({ label, used, reset: used > 0 ? item.resetsAt : undefined });
  }
  return percentWindows(windows);
}

async function modelScope(url, key) {
  const global = url.hostname === "api-inference.modelscope.ai";
  const host = global ? "modelscope.ai" : "modelscope.cn";
  const reply = await get(new URL(url.pathname, `https://${host}`), key);
  const value = pickNumber(reply?.data, ["available_balance"]);
  if (reply?.success === false || value === undefined) return "";
  return `balance ${value} ${global ? "Magicubes" : "魔粒"}`;
}

async function aiHubMix(url, key) {
  // Despite its name, total_usage is remaining dollars. Unlimited keys have a sentinel.
  const data = await get(url, key);
  const value = pickNumber(data, ["total_usage"]);
  if (value === undefined || data.success === false) return "";
  if (value < 0 || value === 100_000_000) return "unlimited";
  return `balance ${formatMoney(value)}`;
}

async function cline(url, key) {
  async function query(path) {
    const reply = await get(new URL(path, url), key);
    if (reply?.success !== false) return usageRoot(reply);
  }
  async function credits() {
    const me = await query("me");
    for (const id of new Set([me?.clineUserId, me?.subject, me?.id])) {
      if (!id || id === "." || id === "..") continue;
      const result = await query(`${encodeURIComponent(id)}/balance`).catch(() => null);
      const microDollars = pickNumber(result, ["balance"]);
      if (microDollars >= 0) return `balance ${formatMoney(microDollars / 1e6)}`;
    }
  }
  // A Cline account without a pass returns 404 for usage-limits.
  const [plan, wallet] = await Promise.allSettled([query("me/plan/usage-limits"), credits()]);
  const windows = [];
  const limits = plan.value?.limits;
  if (Array.isArray(limits)) {
    for (const [type, label] of [["five_hour", "5h"], ["weekly", "7d"], ["monthly", "M"]]) {
      const item = limits.find((limit) => limit?.type === type);
      const used = pickNumber(item, ["percentUsed"]);
      if (used !== undefined) windows.push({ label, used, reset: item.resetsAt });
    }
  }
  return [await percentWindows(windows), wallet.value].filter(Boolean).join(" | ");
}

async function mistral(url, key) {
  // The same organization can have both budgets. Only chat keys have a Vibe subscription.
  const identity = await get("https://console.mistral.ai/api/vibe/whoami", key);
  const kind = identity?.plan_type?.toLowerCase();
  if (kind !== "chat" && kind !== "api") return "";
  const data = await get(url, key);
  const windows = [];
  function add(label, budget) {
    const used = pickNumber(budget, ["usage_percentage"]);
    if (budget?.initial_budget > 0 && used !== undefined) windows.push({ label, used, reset: budget.reset_at });
  }
  if (kind === "chat") add("Vibe M", data.vibe_budget);
  add("API M", data.api_budget);
  if (!windows.length) return "";
  const subscription = await get(new URL("/v1/billing/subscription", url), key).catch(() => null);
  const name = subscription?.plan_name;
  const titles = { FREE: "Free", INDIVIDUAL: "Pro", EDU: "Student", TEAM: "Team" };
  return percentWindows(windows, titles[name] ?? name);
}

async function synthetic(url, key) {
  const data = await get(url, key);
  if (!data || data.error) return "";
  const windows = [];
  const current = pickNumber(data.planWeeklyLimit, ["percentRemaining"]) !== undefined;
  const week = current ? data.planWeeklyLimit : data.weeklyTokenLimit;
  const left = pickNumber(week, ["percentRemaining"]);
  // Current weekly plans supersede the earlier rolling + weekly token limits.
  if (!current) {
    const rolling = data.rollingFiveHourLimit;
    const max = pickNumber(rolling, ["max"]);
    const remaining = pickNumber(rolling, ["remaining"]);
    if (max > 0 && (remaining !== undefined || rolling.limited)) {
      const used = rolling.limited ? 100 : 100 * (max - remaining) / max;
      windows.push({ label: "5h", used, reset: used > 0 ? rolling.nextTickAt : undefined });
    }
  }
  if (left !== undefined) windows.push({ label: "7d", used: 100 - left, reset: left < 100 ? week.nextRegenAt : undefined });
  function counter(label, bucket) {
    const limit = pickNumber(bucket, ["limit"]);
    const requests = pickNumber(bucket, ["requests"]) ?? 0;
    if (limit > 0) windows.push({ label, used: 100 * requests / limit, reset: bucket.renewsAt });
  }
  if (!windows.length) counter("5h", data.subscription);
  if (windows.length) counter("Search 1h", data.search?.hourly);
  return percentWindows(windows);
}

export const planQueries = {
  "glm-plan": {
    hosts: ["open.bigmodel.cn", "api.z.ai"], path: "/api/monitor/usage/quota/limit", query: glmQuota,
  },
  "opencode-go": { hosts: [], path: "/zen/go/v1/usage", query: openCodeGo },
  modelscope: {
    hosts: ["api-inference.modelscope.cn", "api-inference.modelscope.ai"],
    path: "/openapi/v1/magicubes/balance", query: modelScope,
  },
  aihubmix: { hosts: ["aihubmix.com"], path: "/dashboard/billing/remain", query: aiHubMix },
  cline: { hosts: ["api.cline.bot"], path: "/api/v1/users/", query: cline },
  mistral: { hosts: ["api.mistral.ai"], path: "/v1/billing/budget", query: mistral },
  synthetic: { hosts: ["api.synthetic.new"], path: "/v2/quotas", query: synthetic },
};
