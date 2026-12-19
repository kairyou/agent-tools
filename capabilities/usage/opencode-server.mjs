import { queryCachedProviderUsage } from "./lib/query.mjs";
import { usageAccountCacheKey } from "./lib/cache-policy.mjs";
import { agentConfig } from "./lib/config.mjs";
import { isOpenCodeGo } from "./lib/urls.mjs";
import { formatOutputSpeed } from "./lib/output-speed-format.mjs";
import { usageRpc } from "./lib/opencode-usage-rpc.mjs";
import { AgentToolsUsage } from "./opencode-plugin.mjs";

function requestContext({ model, request }) {
  const url = new URL(request.url);
  const go = isOpenCodeGo(url);
  const endpoint = /\/(?:chat\/completions|responses|messages)\/?$/.exec(url.pathname) ||
    (go && /\/models\/[^/]+:(?:streamGenerateContent|generateContent)$/.exec(url.pathname));
  if (!endpoint || !["https:", "http:"].includes(url.protocol) || url.username || url.password) return;
  const hostname = url.hostname.replace(/\.$/, "");
  if (hostname === "opencode.ai" && !go) return;
  if (["api.openai.com", "api.anthropic.com", "chatgpt.com", "api.x.ai"].includes(hostname)) return;
  const authorization = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") || "")?.[1];
  const baseUrl = process.env.PROVIDER_USAGE_BASE_URL || url.origin + url.pathname.slice(0, endpoint.index);
  const target = new URL(baseUrl);
  if (!["https:", "http:"].includes(target.protocol) || target.username || target.password || target.search || target.hash) return;
  const googleKey = go && (request.headers.get("x-goog-api-key") || url.searchParams.get("key"));
  const key = process.env.PROVIDER_USAGE_API_KEY || process.env.SUB2API_API_KEY ||
    (target.origin === url.origin && (request.headers.get("x-api-key") || authorization || googleKey));
  if (key) return { providerName: model.providerID, baseUrl, key };
}

export default {
  id: "agent-tools-usage",
  server: AgentToolsUsage,
  async setup(ctx) {
    const sessions = new Map();
    const speedEnabled = (await agentConfig()).outputSpeed === true;
    const controller = new AbortController();
    const registration = await ctx.rpc.register(usageRpc, {
      async read({ sessionID }) {
        const state = sessions.get(sessionID);
        return { quota: state?.quota || "", speed: state?.speed || "" };
      },
    });
    const updated = (sessionID) => registration.events.emit("updated", { sessionID }).catch(() => {});
    const stateFor = (sessionID) => {
      let state = sessions.get(sessionID);
      if (!state) {
        state = {};
        sessions.set(sessionID, state);
      }
      return state;
    };

    await ctx.session.hook("http.request", async (event) => {
      if (event.kind !== "primary") return;
      const state = stateFor(event.sessionID);
      let context;
      try { context = requestContext(event); } catch { /* A malformed usage endpoint must not interrupt inference. */ }
      const account = context && usageAccountCacheKey(context);
      if (state.account === account) return;
      Object.assign(state, { account, context, quota: "", speed: "", timing: undefined });
      await updated(event.sessionID);
    });

    async function refresh(sessionID, state) {
      const context = state.context;
      await updated(sessionID);
      if (!context || state.pending === context || state.context !== context || sessions.get(sessionID) !== state) return;
      state.pending = context;
      try {
        const quota = await queryCachedProviderUsage(context, { agent: "opencode" });
        if (controller.signal.aborted || sessions.get(sessionID) !== state || state.context !== context) return;
        if (state.quota === quota) return;
        state.quota = quota;
        await updated(sessionID);
      } finally {
        if (state.pending === context) state.pending = undefined;
      }
    }

    const types = ["session.step.ended", "session.step.failed", "session.model.selected", "session.deleted"];
    if (speedEnabled) types.push("session.step.first-token", "session.step.streamed");
    void (async () => {
      for await (const { type, data, created } of ctx.event.subscribe({ types, signal: controller.signal })) {
        const { sessionID, assistantMessageID } = data;
        if (type === "session.deleted" || type === "session.model.selected") {
          sessions.delete(sessionID);
          await updated(sessionID);
          continue;
        }
        const state = stateFor(sessionID);
        if (type === "session.step.first-token") {
          state.timing = { assistantMessageID, start: created };
        } else if (type === "session.step.streamed") {
          if (state.timing && state.timing.assistantMessageID === assistantMessageID) state.timing.end = created;
        } else {
          const timing = state.timing;
          state.timing = undefined;
          state.speed = type === "session.step.ended" && timing && timing.assistantMessageID === assistantMessageID
            ? formatOutputSpeed(data.tokens.output + data.tokens.reasoning, timing.end - timing.start)
            : "";
          // The native step event arrives after the model response even when
          // the server does not emit the compatibility session.idle events.
          void refresh(sessionID, state).catch(() => {});
        }
      }
    })().catch(() => {});
    return () => {
      controller.abort();
      sessions.clear();
    };
  },
};
