import { usageProbe } from "./cache-policy.mjs";

export function timestampMs(value) {
  // Date.parse treats "0" as January 2000. Gateways also send Unix times as strings.
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) value = Number(value);
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function renderCountdowns(template, now = Date.now()) {
  let expired = false;
  const text = template.replace(/⟳\u2009@(\d+)/g, (_, timestamp) => {
    const remaining = compactDurationUntil(Number(timestamp), now);
    if (!remaining) expired = true;
    return `⟳\u2009${remaining}`;
  });
  return expired ? "" : text;
}

export function compactDurationUntil(value, now = Date.now()) {
  const resetMs = timestampMs(value);
  if (resetMs === undefined) return "";

  const remainingMs = resetMs - now;
  if (remainingMs <= 0) return "";
  // Preserve exact resets through sorting and joining without caching the payload.
  if (usageProbe.getStore()?.rememberSnapshot) return `@${Math.floor(resetMs)}`;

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

// Tolerate brief outages, but stop displaying a balance after three failed
// five-minute retry intervals, or as soon as a reported window resets.
export function visibleSnapshot(item, now = Date.now()) {
  if (!item?.text || !(now - Date.parse(item.updatedAt) < 15 * 60_000)) return null;
  if (typeof item.template !== "string") return item;
  const { template, ...snapshot } = item;
  snapshot.text = renderCountdowns(template, now);
  return snapshot.text ? snapshot : null;
}
