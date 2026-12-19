import { agentConfig } from "./config.mjs";
import { compactDurationUntil } from "./countdown.mjs";
import { planName } from "./format.mjs";
import { quotaPercentage, quotaPercentageDisplay, quotaPercentageSuffix } from "./quota-percentage.mjs";

export function countdown(time) {
  const remaining = compactDurationUntil(time);
  return remaining ? ` ⟳\u2009${remaining}` : "";
}

export async function percentWindows(windows, plan) {
  if (!windows.length) return "";
  const display = quotaPercentageDisplay((await agentConfig()).quotaDisplay);
  const text = windows.map(({ label, used, reset }, index) => {
    const suffix = index === windows.length - 1 ? quotaPercentageSuffix(display) : "";
    return `${label} ${quotaPercentage(used, display, 1)}${suffix}${countdown(reset)}`;
  }).join(" / ");
  const name = planName(plan);
  return name ? `${text} | plan ${name}` : text;
}

export function durationLabel(minutes) {
  if (!(minutes > 0)) return "Session";
  if (minutes === 30 * 1440) return "M";
  if (minutes > 1440 && minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}
