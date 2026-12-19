import { formatMoney, pickNumber, planName } from "./format.mjs";
import { durationLabel, percentWindows } from "./plan-windows.mjs";

export function glmPlan(response) {
  const data = response?.data;
  if (response?.success === false || !Array.isArray(data?.limits)) return "";
  const windows = [];
  const tools = [];
  for (const limit of data.limits) {
    const used = pickNumber(limit, ["percentage"]);
    if (used === undefined) continue;
    const unit = pickNumber(limit, ["unit"]);
    let label = "Plan";
    if (limit.type === "TIME_LIMIT") {
      tools.push({ label: "MCP M", used, reset: limit.nextResetTime });
      continue;
    }
    if (unit === 3) label = `${pickNumber(limit, ["number"]) || 5}h`;
    else if (unit === 6) label = "7d";
    windows.push({ label, used, reset: limit.nextResetTime });
  }
  return percentWindows([...windows, ...tools], data.level);
}

function intervalLabel(bucket) {
  const start = pickNumber(bucket, ["start_time"]);
  const end = pickNumber(bucket, ["end_time"]);
  if (!(start > 0 && end > start)) return "Session";
  const minute = start >= 1e12 ? 60_000 : 60;
  return durationLabel(Math.round((end - start) / minute));
}

export async function miniMaxPlan(data) {
  if (pickNumber(data?.base_resp, ["status_code"]) !== 0 || !Array.isArray(data.model_remains)) return "";
  const parts = [];
  for (const bucket of data.model_remains) {
    const model = planName(bucket?.model_name);
    if (!model) continue;
    const windows = [];
    for (const period of ["interval", "weekly"]) {
      const status = pickNumber(bucket, [`current_${period}_status`]);
      // 3 is unlimited, 2 is exhausted even when the reported percentage lags.
      const left = pickNumber(bucket, [`current_${period}_remaining_percent`]);
      if (status === 3 || (left === undefined && status !== 2)) continue;
      windows.push({
        label: period === "weekly" ? "7d" : intervalLabel(bucket),
        used: status === 2 ? 100 : 100 - left,
        reset: period === "weekly" ? bucket.weekly_end_time : bucket.end_time,
      });
    }
    if (!windows.length) continue;
    const text = await percentWindows(windows);
    if (model.toLowerCase() === "general") parts.unshift(text);
    else parts.push(`${model} ${text}`);
  }
  return parts.join(" | ");
}

function kimiReset(row) {
  return row.resetTime ?? row.resetAt ?? row.reset_time ?? row.reset_at;
}

function kimiCount(windows, minutes, row) {
  const limit = pickNumber(row, ["limit"]);
  if (!(limit > 0)) return;
  const used = pickNumber(row, ["used"]);
  const left = pickNumber(row, ["remaining"]);
  if (used === undefined && left === undefined) return;
  windows.set(minutes, { used: 100 * (used ?? (limit - left)) / limit, reset: kimiReset(row) });
}

const MINUTES = { MINUTE: 1, HOUR: 60, DAY: 1440, WEEK: 10080, MONTH: 43200 };

export async function kimiPlan(data) {
  const windows = new Map();
  for (const entry of Array.isArray(data?.limits) ? data.limits : []) {
    const window = entry?.window;
    const unit = String(window?.timeUnit ?? window?.time_unit).replace(/^TIME_UNIT_/, "");
    const minutes = pickNumber(window, ["duration"]) * MINUTES[unit];
    if (minutes > 0) kimiCount(windows, minutes, entry.detail ?? window);
  }
  kimiCount(windows, MINUTES.WEEK, data?.usage);

  // Ratio readings are more precise than counts. Prefer the full monthly allowance.
  const shares = data?.usages;
  for (const [minutes, row] of [
    [300, shares?.limit_5h ?? shares?.limit5h],
    [MINUTES.WEEK, shares?.limit_7d ?? shares?.limit7d],
    [MINUTES.MONTH, shares?.limit_month_code ?? shares?.limitMonthCode],
    [MINUTES.MONTH, shares?.limit_month_total ?? shares?.limitMonthTotal],
  ]) {
    const ratio = pickNumber(row, ["used_ratio", "usedRatio"]);
    if (ratio !== undefined) windows.set(minutes, {
      used: ratio * 100, reset: kimiReset(row) ?? windows.get(minutes)?.reset,
    });
  }
  const text = await percentWindows([...windows].sort(([a], [b]) => a - b)
    .map(([minutes, window]) => ({ label: durationLabel(minutes), ...window })));
  const wallet = data?.booster_wallet ?? data?.boosterWallet;
  const balance = wallet?.balance;
  if (!text || balance?.type !== "BOOSTER" || !(pickNumber(balance, ["amount"]) > 0)) return text;
  // Kimi reports millionths of a cent.
  const left = pickNumber(balance, ["amountLeft", "amount_left"]) ?? 0;
  const limit = wallet.monthlyChargeLimit ?? wallet.monthly_charge_limit;
  const spent = wallet.monthlyUsed ?? wallet.monthly_used;
  const currency = limit?.currency || spent?.currency || "USD";
  if (currency !== "CNY" && currency !== "USD") return text;
  return `${text} | extra ${formatMoney(left / 1e8, currency === "CNY" ? "¥" : "$")}`;
}
