export function quotaPercentageDisplay(value) {
  return value === "left" ? "left" : "used";
}

export function quotaPercentageSuffix(display) {
  return display === "left" ? " left" : "";
}

export function quotaPercentage(usedPercent, display, decimalPlaces = 0) {
  const scale = 10 ** decimalPlaces;
  // Round once so the two display modes remain exact complements.
  const used = Math.round(Math.max(0, Math.min(100, usedPercent)) * scale);
  return `${(display === "left" ? 100 * scale - used : used) / scale}%`;
}
