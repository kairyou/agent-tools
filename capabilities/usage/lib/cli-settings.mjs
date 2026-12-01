import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function usageCliHome(agent) {
  const home = homedir();
  const configured = process.env[`${agent.toUpperCase()}_HOME`]?.trim();
  if (!configured) return join(home, `.${agent}`);
  if (agent !== "copilot" && /^~(?:[/\\]|$)/.test(configured)) return resolve(home, configured.slice(2));
  return resolve(configured);
}
