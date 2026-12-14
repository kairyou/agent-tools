import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function usageCliHome(agent) {
  const home = homedir();
  // Antigravity CLI has no documented override for its settings directory.
  if (agent === "agy") return join(home, ".gemini", "antigravity-cli");
  const configured = process.env[`${agent.toUpperCase()}_HOME`]?.trim();
  if (!configured) return join(home, `.${agent}`);
  if (agent !== "copilot" && /^~(?:[/\\]|$)/.test(configured)) return resolve(home, configured.slice(2));
  return resolve(configured);
}
