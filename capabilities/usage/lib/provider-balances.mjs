// Balance endpoints on the provider's own origin, independent of model API paths.
import { formatCredits, formatMoney, pickNumber, planName } from "./format.mjs";
import { countdown, percentWindows } from "./plan-windows.mjs";
import { glmPlan, kimiPlan, miniMaxPlan } from "./coding-plans.mjs";

function amount(value, currency) {
  if (currency === "USD") return formatMoney(value);
  if (currency === "CNY" || currency === "RMB") return formatMoney(value, "¥");
  return `${value} ${currency}`.trim();
}

function balance(value, currency) {
  return value === undefined ? "" : `balance ${amount(value, currency)}`;
}

function currencyBalances(data, field) {
  if (!Array.isArray(data?.balance_infos)) return "";
  // DeepSeek can return the same accounts in a different order on each refresh.
  const accounts = data.balance_infos.map((entry) => ({
    currency: String(entry?.currency || "").trim().toUpperCase(),
    total: pickNumber(entry, [field]),
    granted: pickNumber(entry, ["granted_balance"]),
    topUp: pickNumber(entry, ["topped_up_balance"]),
  })).filter(({ total, currency }) => total !== undefined && /^[A-Z]{3}$/.test(currency));
  if (!accounts.length) return "";
  accounts.sort((a, b) => Number(b.total > 0) - Number(a.total > 0) || a.currency.localeCompare(b.currency));
  const totals = accounts.map(({ total, currency }) => amount(total, currency));
  const parts = [`balance ${totals.join(" · ")}`];
  for (const { currency, granted, topUp } of accounts) {
    if (granted > 0 && topUp !== undefined) {
      parts.push(`granted ${amount(granted, currency)}`, `top-up ${amount(topUp, currency)}`);
    }
  }
  return parts.join(" | ");
}

function vercelCredits(data) {
  const credits = balance(pickNumber(data, ["balance"]), "USD");
  if (!credits) return "";
  const pass = pickNumber(data?.token_pass, ["remaining"]);
  const spent = pickNumber(data, ["total_used"]);
  const parts = [credits];
  if (pass !== undefined) parts.push(`Token Pass ${formatMoney(pass)}`);
  if (spent !== undefined) parts.push(`used ${formatMoney(spent)}`);
  return parts.join(" | ");
}

async function ollamaBalance(data) {
  const included = data?.included;
  const parts = [];
  const allowance = pickNumber(included, ["allowance_usd"]);
  const left = pickNumber(included, ["balance_usd"]);
  if (allowance > 0 && left !== undefined) {
    const used = Math.min(allowance, Math.max(0, allowance - left));
    parts.push(`Plan ${formatMoney(used)}/${formatMoney(allowance)}${countdown(included.period?.until)}`);
  } else if (allowance === undefined && left !== undefined) {
    parts.push(`Plan ${formatMoney(left)} left${countdown(included.period?.until)}`);
  }

  // Legacy plans report percentages remaining and do not specify a session length.
  const windows = [];
  for (const [label, window] of [["Session", included?.session], ["7d", included?.weekly]]) {
    const remaining = pickNumber(window, ["remaining_percent"]);
    if (remaining === undefined) continue;
    windows.push({ label, used: 100 - remaining, reset: window.resets_at });
  }
  if (windows.length) parts.push(await percentWindows(windows));
  const purchased = pickNumber(data?.purchased, ["balance_usd"]);
  if (purchased !== undefined) parts.push(balance(purchased, "USD"));
  return parts.join(" | ");
}

function creditWindow(used, total, reset) {
  return `credits ${formatCredits(used)}/${formatCredits(total)}${countdown(reset)}`;
}

function mimoPlan(data) {
  const total = pickNumber(data?.quota, ["total_credits"]);
  const used = pickNumber(data?.quota, ["used_credits"]);
  if (!(total > 0) || used === undefined) return "";
  // MiMo's timestamps have no timezone suffix and refer to UTC.
  const end = data.period?.end_at;
  const reset = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(end) ? end.replace(" ", "T") + "Z" : end;
  const name = planName(data.plan_code);
  const credits = creditWindow(Math.max(0, used), total, reset);
  return name ? `${credits} | plan ${name}` : credits;
}

function stepWindow(entry) {
  let used = pickNumber(entry, ["used_percent"]);
  if (used === undefined) {
    const total = pickNumber(entry, ["total"]);
    const remaining = pickNumber(entry, ["remaining"]);
    if (!(total > 0) || remaining === undefined) return null;
    used = 100 * (total - remaining) / total;
  }
  let label = planName(entry.name) || planName(entry.type) || "Window";
  if (/five[-_ ]hour|5[-_ ]hour|^5h$/i.test(label)) label = "5h";
  if (/week|^7d$/i.test(label)) label = "7d";
  return { label, used, reset: pickNumber(entry, ["resets_at_ms"]) };
}

async function stepPlan(data) {
  const quota = data?.quota;
  const windows = Array.isArray(quota?.windows) ? quota.windows.map(stepWindow).filter(Boolean) : [];
  let total = 0;
  let left = 0;
  let reset;
  const buckets = Array.isArray(quota?.credit_buckets) ? quota.credit_buckets : [];
  for (const bucket of buckets) {
    const size = pickNumber(bucket, ["total"]);
    const remaining = pickNumber(bucket, ["remaining"]);
    if (size > 0 && remaining !== undefined) {
      total += size;
      left += Math.max(0, Math.min(size, remaining));
      const at = pickNumber(bucket, ["resets_at_ms"]);
      if (at > 0 && (!reset || bucket.type === "subscription")) reset = at;
    } else if (pickNumber(bucket, ["used_percent"]) !== undefined) {
      windows.push({ ...stepWindow(bucket), label: "credits" });
    }
  }
  const parts = [];
  if (windows.length) parts.push(await percentWindows(windows));
  if (total) parts.push(creditWindow(total - left, total, reset));
  if (!parts.length) {
    if (data?.plan?.family === "none" || quota?.reason === "no_active_subscription") return "no active subscription";
    return "";
  }
  const expires = new Date(pickNumber(data?.plan?.subscription, ["expires_at_ms"]));
  if (expires.getTime() > 0) parts.push(`Exp ${expires.toISOString().slice(5, 10)}`);
  const name = planName(data?.plan?.name);
  if (name) parts.push(`plan ${name}`);
  return parts.join(" | ");
}

export const balanceProviders = {
  "glm-plan": {
    hosts: ["open.bigmodel.cn", "api.z.ai"],
    path: "/api/monitor/usage/quota/limit",
    rawAuthorization: true,
    format: glmPlan,
  },
  glm: {
    hosts: [],
    path: "/api/biz/account/query-customer-account-report",
    format: (data, host) => data?.success === false ? "" : balance(
      pickNumber(data?.data, ["availableBalance"]), host === "api.z.ai" ? "USD" : "CNY"
    ),
  },
  "minimax-plan": {
    hosts: ["api.minimaxi.com", "api.minimax.cn", "api.minimax.io"],
    path: "/v1/token_plan/remains",
    format: miniMaxPlan,
  },
  minimax: {
    hosts: [],
    path: "/account/query_balance",
    format: (data) => pickNumber(data?.base_resp, ["status_code"]) === 0
      ? balance(pickNumber(data, ["available_amount"]), "CNY") : "",
  },
  "kimi-code": {
    hosts: ["api.kimi.com", "api.kimi.ai"],
    path: "/coding/v1/usages",
    format: kimiPlan,
  },
  ollama: {
    hosts: ["ollama.com"],
    path: "/api/balance",
    format: ollamaBalance,
  },
  deepseek: {
    hosts: ["api.deepseek.com"],
    path: "/user/balance",
    format: (data) => currencyBalances(data, "total_balance"),
  },
  moonshot: {
    hosts: ["api.moonshot.cn", "api.moonshot.ai"],
    path: "/v1/users/me/balance",
    format: (data, host) => balance(
      pickNumber(data?.data, ["available_balance"]), host === "api.moonshot.ai" ? "USD" : "CNY"
    ),
  },
  siliconflow: {
    hosts: ["api.siliconflow.cn", "api.siliconflow.com"],
    path: "/v1/user/info",
    format: (data, host) => balance(
      pickNumber(data?.data, ["totalBalance"]), host === "api.siliconflow.com" ? "USD" : "CNY"
    ),
  },
  stepfun: {
    hosts: ["api.stepfun.com", "api.stepfun.ai"],
    path: "/v1/accounts",
    format: (data, host) => balance(pickNumber(data, ["balance"]), host === "api.stepfun.ai" ? "USD" : "CNY"),
  },
  "stepfun-plan": {
    hosts: [],
    path: "/step_plan/v1/usage",
    format: stepPlan,
  },
  "mimo-plan": {
    hosts: ["token-plan-cn.xiaomimimo.com", "token-plan-sgp.xiaomimimo.com", "token-plan-ams.xiaomimimo.com"],
    path: "/v1/platform/token_plan",
    format: mimoPlan,
  },
  mimo: {
    hosts: ["api.xiaomimimo.com"],
    path: "/v1/platform/balance",
    format: (data) => currencyBalances(data, "total_available"),
  },
  vercel: {
    hosts: ["ai-gateway.vercel.sh"],
    path: "/v1/credits",
    format: vercelCredits,
  },
};
