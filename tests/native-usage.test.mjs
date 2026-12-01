import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = new URL("../", import.meta.url);
const home = mkdtempSync(join(tmpdir(), "agent-tools-native-usage-"));
process.env.AGENT_TOOLS_HOME = home;
writeFileSync(join(home, "config.jsonc"), JSON.stringify({ providerUsage: { preset: "sub2api" } }));
const { createDshUsagePlugin } = await import(new URL("dist/usage/dsh-plugin.mjs", root));

async function withGateway(run, beforeResponse = async () => {}) {
  const server = createServer(async (req, res) => {
    const provider = req.url.split("/")[1];
    const amount = { "a:Bearer fixture-a": 10, "b:Bearer fixture-b": 20, "b:Bearer fixture-c": 30 }[`${provider}:${req.headers.authorization}`];
    if (!amount) { res.writeHead(401).end(); return; }
    await beforeResponse(provider);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ balance: amount }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try { await run(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

test("Paseo usage follows the selected session's native gateway and key", async (t) => {
  const paseoHome = join(home, "paseo");
  mkdirSync(paseoHome);
  t.after(() => rmSync(paseoHome, { recursive: true, force: true }));
  writeFileSync(join(paseoHome, "config.jsonc"), JSON.stringify({ providerUsage: { preset: "sub2api" } }));
  const { outputFiles: [bundle] } = await build({
    entryPoints: [fileURLToPath(new URL("dist/usage/paseo/index.server.ts", root))],
    bundle: true, platform: "node", format: "esm", write: false,
    plugins: [{
      name: "paseo-test-sdk",
      setup(builder) {
        builder.onResolve({ filter: /^@getpaseo\/plugin$/ }, () => ({ path: "sdk", namespace: "paseo-test" }));
        builder.onLoad({ filter: /^sdk$/, namespace: "paseo-test" }, () => ({
          contents: "export const defineRpc = (definition) => definition;",
        }));
      },
    }],
  });
  let contribute;
  const originalHome = process.env.AGENT_TOOLS_HOME;
  process.env.AGENT_TOOLS_HOME = paseoHome;
  try {
    ({ default: contribute } = await import(`data:text/javascript;base64,${Buffer.from(bundle.contents).toString("base64")}`));
  } finally {
    process.env.AGENT_TOOLS_HOME = originalHome;
  }

  await withGateway(async (base) => {
    const claudeHome = join(paseoHome, "claude");
    const codexHome = join(paseoHome, "codex");
    mkdirSync(claudeHome);
    mkdirSync(codexHome);
    writeFileSync(join(claudeHome, "settings.json"), JSON.stringify({
      env: { ANTHROPIC_BASE_URL: `${base}/a`, ANTHROPIC_AUTH_TOKEN: "fixture-a" },
    }));
    const writeCodexConfig = (key) => writeFileSync(join(codexHome, "config.toml"), [
      'model_provider = "relay"', "[model_providers.relay]", `base_url = "${base}/b/v1"`,
      `experimental_bearer_token = "${key}"`,
    ].join("\n"));
    writeCodexConfig("fixture-b");

    const agents = new Map();
    const paseo = {
      config: { get: async () => ({ config: { providers: {} } }) },
      agents: { ref: (id) => ({ refresh: async () => {}, current: () => agents.get(id) }) },
    };
    let open;
    let readUsage;
    const dispose = contribute({
      before(_name, handler) { open = handler; return () => {}; },
      on() { return () => {}; },
      handle(_contract, handler) { readUsage = handler; },
    });
    const signal = new AbortController().signal;
    async function launch(agentId, provider, env) {
      agents.set(agentId, { provider });
      await open({ request: { purpose: "interactive", agentId, provider, cwd: home, env: {
        ANTHROPIC_API_KEY: "", OPENAI_BASE_URL: "", OPENAI_API_KEY: "",
        PROVIDER_USAGE_BASE_URL: "", PROVIDER_USAGE_API_KEY: "", SUB2API_BASE_URL: "", SUB2API_API_KEY: "", ...env,
      } } }, { paseo, signal });
    }
    const read = async (agentId) => (await readUsage({ agentId }, { paseo })).gateway;
    try {
      await launch("session-a", "claude", { CLAUDE_CONFIG_DIR: claudeHome });
      await launch("session-b", "codex", { CODEX_HOME: codexHome });
      assert.equal(await read("session-a"), "balance $10.0");
      assert.equal(await read("session-b"), "balance $20.0");
      assert.equal(await read("session-a"), "balance $10.0");
      writeCodexConfig("fixture-c");
      assert.equal(await read("session-b"), "balance $20.0");
      await launch("session-b", "codex", { CODEX_HOME: codexHome });
      assert.equal(await read("session-b"), "balance $30.0");
      assert.equal(await read("session-a"), "balance $10.0");
    } finally {
      dispose();
    }
  });
});

function runZcode(file, mode = "print", env = {}) {
  const script = mode === "hook" ? new URL("dist/usage/core.mjs", root) : new URL("dist/usage/cli.mjs", root);
  const args = mode === "hook" ? ["hook", "--agent", "zcode"] : ["--agent", "zcode"];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [fileURLToPath(script), ...args], {
      env: { ...process.env, AGENT_TOOLS_HOME: home, ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: file,
        ZCODE_SESSION_ID: "", ZCODE_SESSION_DB_PATH: "", ZCODE_SESSION_DB: "",
        PROVIDER_USAGE_BASE_URL: "", PROVIDER_USAGE_API_KEY: "", SUB2API_API_KEY: "", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdin.end(JSON.stringify({ hookEventName: "Stop", sessionId: "zcode-native" }));
    child.on("close", (status) => { assert.equal(status, 0, stderr); resolve(stdout.trim()); });
  });
}

test("ZCode CLI and hooks use the configured provider and keep rotated keys isolated", async () => {
  await withGateway(async (base) => {
    const file = join(home, "provider_config.json");
    const config = { schemaVersion: 1, config: {
      defaultModelSelection: { providerId: "a", modelId: "model" },
      providerConfigRules: { providerRules: ["a", "b"].map((providerId) => ({ providerId, config: {
        api: { type: "openai-chat-completions", baseUrl: `${base}/${providerId}/v1` },
        access: { type: "api-key", apiKey: `fixture-${providerId}` },
      } })) },
    } };
    writeFileSync(file, JSON.stringify(config));
    assert.equal(await runZcode(file), "balance $10.0");
    config.config.defaultModelSelection.providerId = "b";
    writeFileSync(file, JSON.stringify(config));
    assert.equal(await runZcode(file), "balance $20.0");
    assert.equal(JSON.parse(await runZcode(file, "hook")).systemMessage, "balance $20.0");
    config.config.providerConfigRules.providerRules[1].config.access.apiKey = "fixture-c";
    writeFileSync(file, JSON.stringify(config));
    assert.equal(await runZcode(file), "balance $30.0");
    const raw = readFileSync(join(home, "cache", "usage-snapshot.json"), "utf8");
    assert.doesNotMatch(raw, /fixture-[abc]/);
    assert.equal(Object.keys(JSON.parse(raw).items).length, 3);
    config.schemaVersion = 99;
    writeFileSync(file, JSON.stringify(config));
    assert.equal(await runZcode(file), "");
  });
});

test("ZCode uses the saved session provider and only falls back when selection is unambiguous", async (t) => {
  await withGateway(async (base) => {
    const file = join(home, "no-default-provider.json");
    const rule = (providerId) => ({ providerId, config: {
      api: { baseUrl: `${base}/${providerId}/v1` },
      access: { type: "api-key", apiKey: `fixture-${providerId}` },
    } });
    const config = { providerOrder: ["a", "b"], providerConfigRules: { providerRules: [rule("b")] }, modelConfigRules: {} };
    const save = () => writeFileSync(file, JSON.stringify({ schemaVersion: 1, config }));
    save();
    assert.equal(await runZcode(file), "balance $20.0", "a single personal provider needs no saved default");
    config.providerConfigRules.providerRules.unshift(rule("a"));
    save();
    assert.equal(await runZcode(file), "", "provider order does not identify a session account");

    const database = join(home, "provider-selection.sqlite");
    const db = new DatabaseSync(database);
    t.after(() => db.close());
    db.exec(`CREATE TABLE session_entry (
      id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT
    )`);
    const select = (sessionId, providerId) => db.prepare(`
      INSERT OR REPLACE INTO session_entry VALUES (?, ?, 'runtime/model_selection', 100, 100, ?)
    `).run(`${sessionId}:runtime-model-selection`, sessionId, JSON.stringify({ modelSelection: { providerId, modelId: "model" } }));
    select("other-session", "a");
    select("zcode-native", "b");
    const env = { ZCODE_SESSION_ID: "zcode-native", ZCODE_SESSION_DB_PATH: database, ZCODE_SESSION_DB: database };
    assert.equal(await runZcode(file, "print", env), "balance $20.0");
    config.defaultModelSelection = { providerId: "a", modelId: "model" };
    save();
    assert.equal(JSON.parse(await runZcode(file, "hook", env)).systemMessage, "balance $20.0");
    select("zcode-native", "a");
    assert.equal(await runZcode(file, "print", env), "balance $10.0");
    select("zcode-native", "builtin:official");
    assert.equal(await runZcode(file, "print", env), "", "an unconfigured session provider must not query a different account");
  });
});

test("Grok refreshes the selected gateway on timer runs and only reads cache on state runs", async (t) => {
  const grokHome = join(home, "grok");
  const runtime = join(grokHome, "runtime");
  mkdirSync(grokHome);
  t.after(() => rmSync(grokHome, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("dist/usage/grok-statusline.mjs", root));
  const status = (id, trigger = "state", payload = {}) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], {
      env: {
        ...process.env, AGENT_TOOLS_HOME: runtime, GROK_HOME: grokHome, GROK_CONFIG: "", GROK_CONFIG_PATH: "",
        PROVIDER_USAGE_PRESET: "sub2api", MISSING_GROK_FIXTURE_KEY: "", FIXTURE_B_KEY: "fixture-b",
      },
      stdio: ["pipe", "pipe", "inherit"],
    });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve(output) : reject(new Error(`Grok status command exited ${code}`)));
    child.stdin.end(JSON.stringify({ model: { id }, trigger, ...payload }));
  });
  let requests = 0;
  await withGateway(async (base) => {
    writeFileSync(join(grokHome, "config.toml"), `
[model.a]
model = "upstream-a"
base_url = "${base}/a/v1"
api_key = "fixture-a"
[model.b]
model = "upstream-b"
model_provider = "relay"
[model_providers.relay]
base_url = "${base}/b/v1"
env_key = ["MISSING_GROK_FIXTURE_KEY", "FIXTURE_B_KEY"]
[model.ambiguous]
model = "upstream-a"
base_url = "${base}/b/v1"
api_key = "fixture-b"
`);
    assert.equal(await status("a"), "");
    assert.equal(requests, 0);
    assert.equal(await status("upstream-a", "refresh_interval"), "");
    assert.equal(await status("grok-4.5", "refresh_interval"), "");
    assert.equal(requests, 0);
    assert.equal(await status("a", "refresh_interval"), "balance $10.0");
    assert.equal(await status("upstream-b"), "");
    assert.equal(await status("upstream-b", "refresh_interval"), "balance $20.0");
    assert.equal(await status("a"), "balance $10.0");
    assert.equal(await status("b", "refresh_interval"), "balance $20.0");

    const transcript = join(grokHome, "updates.jsonl");
    const payload = { transcript_path: transcript, session_id: "session" };
    const chunk = (promptId, agentTimestampMs, sessionId = "session") => ({
      params: {
        sessionId, update: { sessionUpdate: "agent_message_chunk" },
        _meta: { promptId, streamStartMs: 2000, agentTimestampMs },
      },
    });
    const complete = (promptId, modelCalls = 1, stopReason = "end_turn") => ({
      params: {
        sessionId: "session",
        update: { sessionUpdate: "turn_completed", prompt_id: promptId, stop_reason: stopReason,
          usage: { modelCalls, outputTokens: 20 } },
        _meta: { agentTimestampMs: 18000 },
      },
    });
    const valid = [chunk("p1", 2250), chunk("p1", 2500), chunk("p1", 2800, "another-session"), complete("p1")];
    const writeUpdates = (...events) => writeFileSync(transcript, events.map((event) => JSON.stringify(event)).join("\n") + "\n");
    writeUpdates(...valid);
    assert.equal(await status("a", "state", payload), "balance $10.0");

    mkdirSync(runtime, { recursive: true });
    writeFileSync(join(runtime, "config.jsonc"), JSON.stringify({ providerUsage: { outputSpeed: true } }));
    assert.equal(await status("a", "state", payload), "balance $10.0 | 40.0 tok/s");
    assert.equal(await status("official", "state", payload), "40.0 tok/s");
    assert.equal(await status("a", "state", { ...payload, session_id: "another-session" }), "balance $10.0");
    writeUpdates(...valid, complete("p2"));
    assert.equal(await status("a", "state", payload), "balance $10.0");
    writeUpdates(...valid, chunk("p2", 2500), complete("p2", 2));
    assert.equal(await status("a", "state", payload), "balance $10.0");
    writeUpdates(...valid, chunk("p2", 2500), complete("p2", 1, "error"));
    assert.equal(await status("a", "state", payload), "balance $10.0");
    assert.equal(requests, 2);
  }, () => { requests++; });
});

test("DSH dock and slash command share quota without adding speed or returning the previous provider", async () => {
  let requests = 0;
  let releaseA;
  let observeA;
  const startedA = new Promise((resolve) => { observeA = resolve; });
  const waitForA = new Promise((resolve) => { releaseA = resolve; });
  let releaseB;
  let observeB;
  const startedB = new Promise((resolve) => { observeB = resolve; });
  const waitForB = new Promise((resolve) => { releaseB = resolve; });
  await withGateway(async (base) => {
    const handlers = new Map();
    let command, route;
    let selection = { provider: "a", model: "model" };
    let credentialB = "fixture-b";
    const agents = new Map();
    const sessionId = "dsh-session";
    const agent = { id: sessionId, model: { current: () => selection } };
    const ctx = {
      on(name, callback) { handlers.set(name, callback); },
      effect() {},
      inject(_services, mount) { mount(this); },
      connection: { fetch: { register(value) { route = value; } } },
      agents,
      sessionController: { projections: async ({ sessionId: id }) => id === sessionId
        ? { kind: "sequenced", values: { modelSelection: { next: selection } } } : null },
      commands: { register(value) { command = value; } },
      llm: { listConfigurableProviders: () => ["a", "b"].map((provider) => ({ provider, settingsNs: "models", settingsPath: [provider] })) },
      get(name) {
        return {
          launchEnvironment: { get: () => undefined },
          credentials: { resolve: async (ref) => ({ value: ref === "b" ? credentialB : `fixture-${ref}` }) },
          settings: { describe: () => [{ ns: "models", value: { a: { baseURL: `${base}/a/v1`, apiKeyEnv: "a" }, b: { baseURL: `${base}/b/v1`, apiKeyEnv: "b" } } }] },
        }[name];
      },
    };
    await createDshUsagePlugin()(ctx);
    const dock = async (id = sessionId) => {
      const response = await route.fetch(new Request(`http://localhost${route.path}?sessionId=${id}`));
      assert.equal(response.headers.get("cache-control"), "no-store");
      return await response.json();
    };
    assert.deepEqual(await dock("unknown-session"), { text: "" });
    const views = Promise.all([dock(), dock()]);
    await startedA;
    agents.set(agent.id, agent);
    const exec = { agent, rawInput: "", signal: new AbortController().signal };
    const manual = command.handler(exec);
    await new Promise(setImmediate);
    releaseA();
    assert.deepEqual(await views, [{ text: "balance $10.0" }, { text: "balance $10.0" }]);
    assert.deepEqual(await manual, { kind: "success", text: "balance $10.0" });
    assert.equal(requests, 1, "dock and slash command join the same in-flight query");
    assert.deepEqual(await command.handler(exec), { kind: "success", text: "balance $10.0" });
    assert.deepEqual(await dock(), { text: "balance $10.0" });
    assert.equal(requests, 2, "manual query refreshes the same cache the dock reads");
    selection = { provider: "b", model: "model" };
    handlers.get("session/event")({ id: agent.id }, { type: "model/selection", data: selection });
    const delayed = dock();
    await Promise.race([startedB, delayed.then(() => { throw new Error("Dock returned before querying the new provider"); })]);
    credentialB = "fixture-c";
    releaseB();
    assert.deepEqual(await delayed, { text: "" }, "a query started under the old key must not reach the dock");
    assert.deepEqual(await dock(), { text: "balance $30.0" });
    const raw = readFileSync(join(home, "cache", "usage-snapshot.json"), "utf8");
    assert.doesNotMatch(raw, /fixture-[abc]|tok\/s/);
  }, async (provider) => {
    requests++;
    if (provider === "a" && requests === 1) { observeA(); await waitForA; }
    if (provider === "b") { observeB(); await waitForB; }
  });
});
