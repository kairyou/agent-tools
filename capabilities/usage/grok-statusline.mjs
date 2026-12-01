import { join } from "node:path";
import { getStaticTOMLValue, parseTOML } from "toml-eslint-parser";
import { usageCliHome } from "./lib/cli-settings.mjs";
import { agentConfig, readTextIfExists } from "./lib/config.mjs";
import { grokOutputSpeed, withOutputSpeed } from "./lib/output-speed.mjs";
import { cachedUsage, queryCachedProviderUsage } from "./lib/query.mjs";
import { isOfficialBaseUrl } from "./lib/urls.mjs";

const text = (value) => typeof value === "string" ? value.trim() : "";

async function gatewayContext(modelId) {
  // This payload does not expose the effective config of an externally supplied overlay.
  if (!modelId || process.env.GROK_CONFIG || process.env.GROK_CONFIG_PATH) return;
  const source = await readTextIfExists(join(usageCliHome("grok"), "config.toml"));
  const config = getStaticTOMLValue(parseTOML(source.replace(/^\uFEFF/, "")));
  const models = Object.entries(config.model ?? {}).filter(([id, model]) =>
    model && typeof model === "object" && (id === modelId || model.model === modelId));
  // Different gateway entries can share the same upstream model id.
  if (models.length !== 1) return;
  const [id, model] = models[0];
  const name = text(model.model_provider);
  const providers = config.model_providers ?? {};
  if (name && !Object.hasOwn(providers, name)) return;
  const provider = name ? providers[name] : {};
  const authHeaders = [config.models, provider, model].flatMap((entry) =>
    [...Object.keys(entry?.extra_headers ?? {}), ...Object.keys(entry?.env_http_headers ?? {})]);
  if (authHeaders.some((header) => /^(authorization|x-api-key)$/i.test(header))) return;
  const base = text(model.base_url ?? provider.base_url);
  const alias = text(model.api_base_url ?? provider.api_base_url);
  if (base && alias && base !== alias) return;
  const baseUrl = base || alias;
  if (!baseUrl || isOfficialBaseUrl(baseUrl)) return;
  const url = new URL(baseUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      ["api.x.ai", "api.grok.com"].includes(url.hostname.replace(/\.$/, ""))) return;

  // Only credentials explicitly scoped to this model or provider may go to its gateway.
  const credentials = text(model.api_key) || model.env_key != null || model.auth_provider != null ? model : provider;
  const envKeys = Array.isArray(credentials.env_key) ? credentials.env_key : [credentials.env_key];
  const key = text(credentials.api_key) || envKeys.map((variable) => text(process.env[text(variable)])).find(Boolean);
  if (key) return { providerName: name || id, baseUrl, key };
}

async function gatewayUsage(data) {
  const context = await gatewayContext(text(data?.model?.id));
  if (!context) return "";
  // Grok can repaint repeatedly during a turn and stops child processes when the command exits.
  return data.trigger === "refresh_interval"
    ? await queryCachedProviderUsage(context, { agent: "grok" })
    : (await cachedUsage(context))?.text;
}

try {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  const data = JSON.parse(raw);
  const [usage, speed] = await Promise.all([
    gatewayUsage(data).catch(() => ""),
    agentConfig().then((config) => config.outputSpeed === true ? grokOutputSpeed(data) : "").catch(() => ""),
  ]);
  process.stdout.write(withOutputSpeed(usage, speed));
} catch {
  // Invalid status line input leaves the row blank.
}
