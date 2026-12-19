// Turns gateway payloads into the compact one-line usage message.
// Lines carry no branding prefix; each display surface adds its own context
// (hook name, statusline position, toast title) if it needs any.

import { newApiQuotaScale, providerUsageDays } from "./config.mjs";

const ONE_API_HARD_LIMIT_SENTINEL_USD = 1_000_000;

const RESET_TIME_FIELDS = Object.freeze({
  // OpenRouter /api/v1/key response: absolute key-limit reset.
  OPENROUTER_KEY_LIMIT: "limit_reset",
});

export function pickNumber(obj, keys) {
  for (const key of keys) {
    const value = obj?.[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  }
  return undefined;
}

export function formatMoney(value, symbol = "$") {
  const rounded = value.toFixed(value >= 100 ? 0 : 1);
  return `${symbol}${Number(rounded)}`;
}

function formatMaybeMoney(value, unit = "USD") {
  if (unit === "USD" || unit === "$") return formatMoney(value);
  return `${value.toLocaleString("en-US", { maximumFractionDigits: 1 })} ${unit}`;
}

export async function formatNewApiQuota(value) {
  const scale = await newApiQuotaScale();
  if (Number.isFinite(scale) && scale > 0) return formatMoney(value / scale);
  return value.toLocaleString("en-US", { maximumFractionDigits: 0 });
}

export function usageRoot(data) {
  return data?.data && typeof data.data === "object" ? data.data : data;
}

function shortDate(value) {
  if (!value) return "";
  const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
  return match ? `${match[2]}-${match[3]}` : "";
}

function timestampMs(value) {
  // Date.parse treats "0" as January 2000. Gateways also send Unix times as strings.
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) value = Number(value);
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function compactDurationUntil(value, now = Date.now()) {
  const resetMs = timestampMs(value);
  if (resetMs === undefined) return "";

  const remainingMs = resetMs - now;
  if (remainingMs <= 0) return "";

  let seconds = Math.floor(remainingMs / 1000);
  if (seconds <= 0) return "0m";
  const days = Math.floor(seconds / 86400);
  seconds %= 86400;
  const hours = Math.floor(seconds / 3600);
  seconds %= 3600;
  const minutes = Math.floor(seconds / 60);
  if (days) return `${days}d${hours}h`;
  if (hours) return `${hours}h${minutes}m`;
  return `${minutes}m`;
}

const SUBSCRIPTION_WINDOWS = [
  { period: "daily", label: "D", days: 1 },
  { period: "weekly", label: "W", days: 7 },
  { period: "monthly", label: "M", days: 30 },
];

function hasSubscriptionLimits(root) {
  return SUBSCRIPTION_WINDOWS.some(({ period }) =>
    pickNumber(root?.subscription, [`${period}_limit_usd`, `${period}_usage_usd`]) !== undefined
  );
}

function subscriptionReset(sub, period, days) {
  const reset = timestampMs(sub[`${period}_reset_at`]);
  if (reset > 0) return reset;
  const start = timestampMs(sub[`${period}_window_start`]);
  return start > 0 ? start + days * 86_400_000 : undefined;
}

function limitWindow(label, used, limit, resetAt) {
  const now = Date.now();
  // Sub2API can keep the previous window's spend until the next model call.
  if (resetAt > 0 && resetAt <= now) used = 0;
  const reset = resetAt > now ? compactDurationUntil(resetAt, now) : "";
  const value = used === undefined ? `limit ${formatMoney(limit)}` : `${formatMoney(used)}/${formatMoney(limit)}`;
  return `${label} ${value}${reset ? ` ⟳\u2009${reset}` : ""}`;
}

function validRateLimit(entry) {
  return typeof entry?.window === "string" && /^[a-z0-9]+$/i.test(entry.window) &&
    pickNumber(entry, ["limit"]) > 0 && pickNumber(entry, ["used"]) !== undefined;
}

function hasRateLimits(root) {
  return Array.isArray(root?.rate_limits) && root.rate_limits.some(validRateLimit);
}

function isQuotaLimitedUsage(root) {
  return root?.mode === "quota_limited" || (root?.quota && typeof root.quota === "object");
}

function isSubscriptionUsage(root) {
  if (hasSubscriptionLimits(root)) return true;
  if (root?.mode !== "unrestricted" || root.balance != null) return false;
  if (root.subscription && typeof root.subscription === "object" && !Array.isArray(root.subscription)) return true;
  const name = planName(root.planName);
  return Boolean(name) && !/钱包|wallet/i.test(name) && root.remaining == null && root.subscription == null;
}

function isWalletUsage(root) {
  const name = planName(root?.planName);
  return (
    (root?.mode === "unrestricted" && !isSubscriptionUsage(root)) ||
    /钱包|wallet/i.test(name) ||
    (pickNumber(root, ["balance"]) !== undefined && !hasSubscriptionLimits(root))
  );
}

export function hasV1UsageFields(root) {
  return (
    isSubscriptionUsage(root) || hasRateLimits(root) ||
    pickNumber(root, [
      "balance",
      "remaining",
      "remain",
      "available",
      "hard_limit_usd",
      "hard_limit",
      "total_granted",
      "quota",
      "total_usage",
      "used",
      "usage",
    ]) !== undefined ||
    pickNumber(root?.quota, ["limit", "quota", "used", "quota_used", "remaining"]) !== undefined ||
    pickNumber(root?.usage?.today, ["actual_cost", "cost"]) !== undefined ||
    (Array.isArray(root?.daily_usage) && root.daily_usage.length > 0)
  );
}

export async function formatQuota(data) {
  const root = usageRoot(data);
  const parts = [await formatPrimaryUsage(root)];
  if (Array.isArray(root?.rate_limits)) {
    for (const entry of root.rate_limits.filter(validRateLimit)) {
      parts.push(limitWindow(entry.window, Number(entry.used), Number(entry.limit), timestampMs(entry.reset_at)));
    }
  }
  const expires = shortDate(root?.expires_at);
  if (isQuotaLimitedUsage(root) && expires) parts.push(`Exp ${expires}`);
  return parts.filter(Boolean).join(" | ");
}

async function formatPrimaryUsage(root) {
  const unit = root?.unit || "USD";
  const remaining = pickNumber(root, ["remaining"]);
  const hardLimit = pickNumber(root, ["hard_limit_usd", "hard_limit", "total_granted", "quota"]);
  const used = pickNumber(root, ["total_usage", "used", "usage"]);
  const balance = pickNumber(root, ["balance", "remaining", "remain", "available"]);

  if (isQuotaLimitedUsage(root)) return formatQuotaLimitedLine(root);
  if (isSubscriptionUsage(root)) return formatSubscriptionLine(root);
  if (isWalletUsage(root)) return await formatWalletLine(root);
  if (remaining !== undefined) return `remaining ${formatMaybeMoney(remaining, unit)}`;
  if (balance !== undefined) return `balance ${formatMaybeMoney(balance, unit)}`;
  if (hardLimit !== undefined && used !== undefined) {
    return `remaining ${formatMaybeMoney(Math.max(0, hardLimit - used), unit)}`;
  }
  if (hardLimit !== undefined) return `total ${formatMaybeMoney(hardLimit, unit)}`;

  if (hasRateLimits(root)) return "";
  const keys = Object.keys(root || {}).slice(0, 4).join(", ");
  return keys ? `received (${keys})` : `checked ${unit}`;
}

export function newApiTokenQuota(data) {
  const root = usageRoot(data);
  const unlimited = root?.unlimited_quota === true || root?.unlimitedQuota === true;
  const quota = pickNumber(root, [
    "quota",
    "limit",
    "total_quota",
    "totalQuota",
    "total_granted",
    "totalGranted",
  ]);
  const used = pickNumber(root, ["used_quota", "usedQuota", "used", "total_used", "totalUsed"]);
  let remaining = pickNumber(root, [
    "remain_quota",
    "remainQuota",
    "remaining",
    "balance",
    "total_available",
    "totalAvailable",
  ]);
  if (remaining === undefined && quota !== undefined && used !== undefined) {
    remaining = Math.max(0, quota - used);
  }
  // An unlimited key can have a negative token counter even with funds in the account.
  const account = unlimited ? root?.user_quota ?? root?.userQuota : undefined;
  const wallet = pickNumber(account, ["total_available", "totalAvailable"]);
  const plan = pickNumber(account, ["subscription_available", "subscriptionAvailable"]);
  if (unlimited) {
    remaining = wallet === undefined && plan === undefined ? undefined : (wallet ?? 0) + (plan ?? 0);
  }
  return { unlimited, quota, used, remaining, wallet, plan };
}

export async function formatNewApiTokenLine(data) {
  const { unlimited, quota, used, remaining, wallet, plan } = newApiTokenQuota(data);

  if (!unlimited && quota === undefined && used === undefined && remaining === undefined) {
    throw new Error("NewAPI token usage payload has no quota fields");
  }

  const parts = [];
  if (wallet !== undefined) parts.push(`balance ${await formatNewApiQuota(wallet)}`);
  if (plan !== undefined) parts.push(`plan left ${await formatNewApiQuota(plan)}`);
  if (unlimited && !parts.length) parts.push("unlimited");
  if (!unlimited && remaining !== undefined) parts.push(`balance ${await formatNewApiQuota(remaining)}`);
  if (!unlimited && used !== undefined && quota !== undefined) {
    parts.push(`used ${await formatNewApiQuota(used)}/${await formatNewApiQuota(quota)}`);
  } else if (used !== undefined) {
    parts.push(`used ${await formatNewApiQuota(used)}`);
  }
  return parts.join(" | ");
}

export function formatOpenRouterLine(data, credits) {
  const root = usageRoot(data);
  const account = usageRoot(credits);
  const purchased = pickNumber(account, ["total_credits"]);
  const spent = pickNumber(account, ["total_usage"]);
  const balance = pickNumber(account, ["remaining_credits"]) ??
    (purchased !== undefined && spent !== undefined ? purchased - spent : undefined);
  const limit = pickNumber(root, ["limit", "total_credits"]);
  const remaining = pickNumber(root, ["limit_remaining", "remaining_credits"]);
  const used = pickNumber(root, ["usage", "total_usage", "spend"]);
  const reset = compactDurationUntil(root?.[RESET_TIME_FIELDS.OPENROUTER_KEY_LIMIT]);
  const parts = [];

  if (balance !== undefined) parts.push(`balance ${formatMoney(balance)}`);
  else if (remaining !== undefined) parts.push(`balance ${formatMoney(remaining)}`);
  if (balance !== undefined && limit !== undefined) {
    const keyUsed = used ?? (remaining === undefined ? undefined : limit - remaining);
    const value = keyUsed === undefined ? `limit ${formatMoney(limit)}` : `${formatMoney(keyUsed)}/${formatMoney(limit)}`;
    parts.push(`key ${value}${reset ? ` ⟳\u2009${reset}` : ""}`);
  } else if (used !== undefined && limit !== undefined && limit !== remaining) {
    parts.push(`used ${formatMoney(used)}/${formatMoney(limit)}`);
  } else if (used !== undefined) {
    parts.push(`used ${formatMoney(used)}`);
  }
  if (reset && balance === undefined) parts.push(`⟳\u2009${reset}`);

  const free = root?.free_model_daily_requests;
  const daily = pickNumber(free, ["limit"]);
  const left = pickNumber(free, ["remaining"]);
  const requests = pickNumber(free, ["used"]) ?? (left === undefined ? undefined : daily - left);
  if (daily > 0 && requests !== undefined) {
    const midnight = new Date();
    midnight.setUTCHours(24, 0, 0, 0);
    parts.push(`free D ${Math.max(0, requests)}/${daily} ⟳\u2009${compactDurationUntil(midnight.getTime())}`);
  }

  if (parts.length === 0) throw new Error("OpenRouter payload has no usage fields");
  return parts.join(" | ");
}

export function formatCredits(value) {
  return typeof value === "number" && Number.isFinite(value)
    ? value.toLocaleString("en-US", { maximumFractionDigits: 1 })
    : "";
}

function formatCommandCodeWindow(label, window) {
  if (!window || !Number.isFinite(window.used) || !Number.isFinite(window.cap)) return "";
  const reset = window.resetAt ? compactDurationUntil(window.resetAt) : "";
  return `${label} ${formatCredits(window.used)}/${formatCredits(window.cap)}${reset ? ` ⟳\u2009${reset}` : ""}`;
}

export function formatCommandCodeLine(data) {
  const credits = data?.credits || {};
  const limits = data?.windowLimits || {};
  const parts = [];
  if (Number.isFinite(credits.monthlyCredits)) parts.push(`credits ${formatCredits(credits.monthlyCredits)}`);
  const fiveHour = formatCommandCodeWindow("5h", limits.fiveHour);
  const weekly = formatCommandCodeWindow("W", limits.weekly);
  if (fiveHour) parts.push(fiveHour);
  if (weekly) parts.push(weekly);
  if (parts.length === 0) throw new Error("Command Code billing payload has no usage fields");
  return parts.join(" | ");
}

export function formatOneApiBillingLine(limit, used) {
  if (!hasSpendableOneApiLimit(limit)) return `used ${formatMoney(used)}`;
  return `balance ${formatMoney(Math.max(0, limit - used))} | used ${formatMoney(used)}/${formatMoney(limit)}`;
}

export function hasSpendableOneApiLimit(limit) {
  return Number.isFinite(limit) && limit >= 0 && limit < ONE_API_HARD_LIMIT_SENTINEL_USD;
}

function effectiveClaudeCodeHubWindow(root, suffix) {
  const keyLimit = pickNumber(root, [`keyLimit${suffix}Usd`]);
  if (keyLimit !== undefined && keyLimit > 0) {
    return { limit: keyLimit, used: pickNumber(root, [`keyCurrent${suffix}Usd`]) };
  }
  const userLimit = pickNumber(root, [`userLimit${suffix}Usd`]);
  return {
    limit: userLimit !== undefined && userLimit > 0 ? userLimit : undefined,
    used: pickNumber(root, [`userCurrent${suffix}Usd`]),
  };
}

function earliestDate(...values) {
  return values
    .map((value) => ({ value, time: Date.parse(value) }))
    .filter((entry) => entry.value && Number.isFinite(entry.time))
    .sort((left, right) => left.time - right.time)[0]?.value;
}

export function formatClaudeCodeHubLine(data) {
  const root = usageRoot(data);
  const windows = [
    ["5h", "5h"],
    ["D", "Daily"],
    ["W", "Weekly"],
    ["M", "Monthly"],
    ["T", "Total"],
  ];
  const parts = [];

  for (const [label, suffix] of windows) {
    const { limit, used } = effectiveClaudeCodeHubWindow(root, suffix);
    if (limit !== undefined && used !== undefined) {
      parts.push(`${label} ${formatMoney(used)}/${formatMoney(limit)}`);
    }
  }

  if (parts.length === 0) {
    const totalUsed = pickNumber(root, ["keyCurrentTotalUsd", "userCurrentTotalUsd"]);
    if (totalUsed !== undefined) parts.push(`used ${formatMoney(totalUsed)}`);
  }

  const expires = shortDate(earliestDate(root?.expiresAt, root?.userExpiresAt));
  if (expires) parts.push(`Exp ${expires}`);
  if (parts.length === 0) throw new Error("Claude Code Hub quota payload has no quota fields");
  return parts.join(" | ");
}

function formatQuotaLimitedLine(root) {
  const quota = root?.quota;
  const limit = pickNumber(quota, ["limit", "quota"]);
  const used = pickNumber(quota, ["used", "quota_used"]);
  if (limit !== undefined && used !== undefined) return `Q ${formatMoney(used)}/${formatMoney(limit)}`;
  const remaining = pickNumber(quota, ["remaining"]) ?? pickNumber(root, ["remaining"]);
  return remaining === undefined ? "" : `remaining ${formatMoney(remaining)}`;
}

async function formatWalletLine(root) {
  const balance = pickNumber(root, ["balance", "remaining", "remain", "available"]);
  const todayCost = pickNumber(root?.usage?.today, ["actual_cost", "cost"]);
  const recentUsage = Array.isArray(root?.daily_usage)
    ? root.daily_usage.reduce((sum, day) => sum + (pickNumber(day, ["actual_cost", "cost"]) || 0), 0)
    : undefined;

  const parts = [];
  if (balance !== undefined) parts.push(`balance ${formatMoney(balance)}`);
  if (todayCost !== undefined) parts.push(`today ${formatMoney(todayCost)}`);
  if (recentUsage !== undefined && root.daily_usage.length > 0) {
    parts.push(`${await providerUsageDays()}d ${formatMoney(recentUsage)}`);
  }
  return parts.join(" | ");
}

export function planName(value) {
  return typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}|\s]+/gu, " ").trim() : "";
}

function formatSubscriptionLine(root) {
  const sub = root?.subscription;
  const parts = [];
  if (sub) {
    for (const { period, label, days } of SUBSCRIPTION_WINDOWS) {
      const limit = pickNumber(sub, [`${period}_limit_usd`]);
      if (!(limit > 0)) continue;
      const used = pickNumber(sub, [`${period}_usage_usd`]);
      parts.push(limitWindow(label, used, limit, subscriptionReset(sub, period, days)));
    }
    // A missing or unrecognized limit does not establish an unlimited plan.
    const limits = SUBSCRIPTION_WINDOWS.map(({ period }) => `${period}_limit_usd`)
      .filter((key) => Object.hasOwn(sub, key));
    if (limits.length && limits.every((key) => sub[key] === null || pickNumber(sub, [key]) === 0)) {
      parts.push("unlimited");
    }
    const expires = shortDate(sub.expires_at);
    if (expires) parts.push(`Exp ${expires}`);
  } else {
    parts.push("no active subscription");
  }
  const name = planName(root.planName);
  if (name) parts.push(`plan ${name}`);
  return parts.join(" | ");
}
