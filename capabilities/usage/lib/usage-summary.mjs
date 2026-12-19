const COUNTER = /\d[\d,.]*[kmbt]?\s*(?:req(?:uest)?s?|tok(?:en)?s?)/i;
const WINDOW_WITH_COUNTERS = new RegExp(`^((?:today|\\d+d)\\s+\\S.*?)(?:\\s+${COUNTER.source})+$`, "i");

const LIMIT_WINDOW = /^(?:D|W|M|T|Q|credits|\d+[hd]) \S+\/\S+(?:\s|$)/;

// Keep the main reading and quota windows in compact surfaces. The full
// reading also includes billing details such as expiry and token counts.
export function usageSummary(text) {
  const [first, ...rest] = text.trim().split(" | ");
  const main = WINDOW_WITH_COUNTERS.exec(first)?.[1] ?? first;
  return [main, ...rest.filter((part) => LIMIT_WINDOW.test(part))].filter(Boolean).join(" | ");
}
