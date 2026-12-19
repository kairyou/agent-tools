const COUNTER = /\d[\d,.]*[kmbt]?\s*(?:req(?:uest)?s?|tok(?:en)?s?)/i;
const WINDOW_WITH_COUNTERS = new RegExp(`^((?:today|\\d+d)\\s+\\S.*?)(?:\\s+${COUNTER.source})+$`, "i");

const LIMIT_WINDOW = /^(?:D|W|M|T|Q|credits|tokens|key|free D|\d+[hd]) \S+\/\S+(?:\s|$)/;

// Wallets show today's spend alongside the balance. Keep recent totals
// and request/token counters in the full reading.
export function usageSummary(text) {
  const parts = text.trim().split(" | ");
  const wallet = parts[0].startsWith("balance ");
  return parts
    .filter((part, index) => index === 0 || LIMIT_WINDOW.test(part) || (wallet && /^(today|plan left|key left) /.test(part)))
    .map((part) => WINDOW_WITH_COUNTERS.exec(part)?.[1] ?? part)
    .join(" | ");
}
