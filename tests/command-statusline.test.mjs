import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

test("CLI usage footers isolate accounts and skip ambiguous Qwen models", { timeout: 15_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "agent-tools-usage-footer-"));
  const workspace = join(home, "workspace");
  mkdirSync(workspace);
  const requests = [];
  const subscription = { daily_usage_usd: 21, daily_limit_usd: 180, weekly_usage_usd: 34, weekly_limit_usd: 500 };
  const subscriptionLine = "D $21/$180 | W $34/$500";
  let releaseGateway;
  const blocked = new Promise((resolve) => { releaseGateway = resolve; });
  const gateway = createServer(async (req, res) => {
    requests.push([req.url, req.headers.authorization]);
    const match = /^\/(a|b)\/v1\/usage\?days=30$/.exec(req.url);
    if (!match || req.headers.authorization !== `Bearer key-${match[1]}`) return res.writeHead(404).end();
    await blocked;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(match[1] === "a" ? { subscription } : { balance: 42 }));
  });
  await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    releaseGateway();
    gateway.closeAllConnections();
    await new Promise((resolve) => gateway.close(resolve));
    rmSync(home, { recursive: true, force: true });
  });

  const write = (file, value) => writeFileSync(join(home, file), JSON.stringify(value));
  const ids = ["a", "b"];
  const baseUrl = (id) => `http://127.0.0.1:${gateway.address().port}/${id}/v1`;
  write("config.jsonc", { providerUsage: { preset: "sub2api" } });
  write("providers.json", {
    providers: ids.map((id) => ({ name: id, baseUrl: baseUrl(id), apiKey: `key-${id}` })),
    models: ids.map((id) => ({ id: "same-model", provider: id })),
  });
  const qwenModels = ids.map((id) => ({ id, name: `Model ${id}`, baseUrl: baseUrl(id), envKey: `KEY_${id}` }));
  write("settings.json", { modelProviders: { openai: qwenModels } });
  mkdirSync(join(home, ".gemini", "config"), { recursive: true });
  write(".gemini/config/config.json", { gateway: { enabled: true, url: baseUrl("a"), apiKey: "key-a" } });
  const env = {
    ...process.env, AGENT_TOOLS_HOME: home, COPILOT_HOME: home, QWEN_HOME: home,
    HOME: home, USERPROFILE: home, AGY_LLM_GATEWAY_URL: "", AGY_LLM_GATEWAY_API_KEY: "",
    COPILOT_PROVIDER_BASE_URL: "", COPILOT_PROVIDERS_CONFIG: "", QWEN_RUNTIME_DIR: "", KEY_a: "key-a", KEY_b: "key-b",
  };

  function render(agent, model, input = {}) {
    const script = fileURLToPath(new URL(`../dist/usage/${agent}-statusline.mjs`, import.meta.url));
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, [script], { env, timeout: 2_500 }, (error, stdout, stderr) => {
        if (error) reject(error);
        else if (stderr) reject(new Error(stderr));
        else resolve(stdout);
      });
      child.stdin.end(JSON.stringify({ model, workspace: { current_dir: workspace }, ...input }));
    });
  }

  assert.equal(await render("copilot", { id: "a/same-model" }), "");
  assert.equal(await render("qwen", { display_name: "Model b" }), "");
  releaseGateway();
  for (let attempt = 0; attempt < 30; attempt++) {
    const [a, b] = await Promise.all([
      render("copilot", { id: "a/same-model" }),
      render("qwen", { display_name: "Model b" }),
    ]);
    if (a === subscriptionLine && b === "balance $42") break;
    if (attempt === 29) assert.fail(`Expected cached balances, got ${a} and ${b}`);
    await delay(30);
  }
  assert.equal(await render("copilot", { id: "b/same-model" }), "balance $42");
  assert.equal(await render("qwen", { display_name: "Model a" }), subscriptionLine);
  assert.equal(await render("agy", { display_name: "Model a" }), subscriptionLine);
  assert.equal(await render("copilot", { id: "same-model" }), "");

  write("settings.json", { modelProviders: { openai: qwenModels, anthropic: [{ ...qwenModels[1], name: "Model a" }] } });
  assert.equal(await render("qwen", { display_name: "Model a" }), "");
  mkdirSync(join(workspace, ".qwen"));
  write("workspace/.qwen/settings.json", { modelProviders: { openai: qwenModels } });
  assert.equal(await render("qwen", { display_name: "Model b" }), "");

  assert.deepEqual(requests.sort(), [
    ["/a/v1/usage?days=30", "Bearer key-a"],
    ["/b/v1/usage?days=30", "Bearer key-b"],
  ]);

  const copilotTranscript = join(home, "copilot-session");
  mkdirSync(copilotTranscript);
  const copilotUsage = { model: "fixture", outputTokens: 40, duration: 700, outputTtftMs: 200, apiCallId: "reply", interactionType: "conversation-agent" };
  const jsonLines = (entries) => entries.map((entry) => JSON.stringify(entry)).join("\n");
  writeFileSync(join(copilotTranscript, "events.jsonl"), jsonLines([
    { type: "session.usage_record", data: { usage: copilotUsage } },
    { type: "assistant.message", data: { model: "fixture", apiCallId: "reply" } },
    { type: "session.usage_record", data: { usage: { ...copilotUsage, apiCallId: "auxiliary", outputTokens: 100 } } },
  ]));
  const sessionId = "00000000-0000-4000-8000-000000000001";
  const projectPath = (process.platform === "win32" ? workspace.toLowerCase() : workspace).replace(/[^a-zA-Z0-9]/g, "-");
  const qwenChats = join(home, "projects", projectPath, "chats");
  mkdirSync(qwenChats, { recursive: true });
  const qwenApiResponse = {
    "event.name": "qwen-code.api_response", model: "fixture", status_code: 200, output_token_count: 40, generation_ms: 800,
  };
  const uiTelemetry = (uiEvent) => ({ sessionId, type: "system", subtype: "ui_telemetry", systemPayload: { uiEvent } });
  writeFileSync(join(qwenChats, `${sessionId}.jsonl`), jsonLines([
    { sessionId, type: "user" },
    uiTelemetry(qwenApiResponse),
    uiTelemetry({ ...qwenApiResponse, generation_ms: 100, subagent_id: "worker" }),
    { sessionId, type: "assistant", model: "fixture", usageMetadata: { candidatesTokenCount: 40 } },
    uiTelemetry({ ...qwenApiResponse, generation_ms: 120 }),
  ]));
  assert.equal(await render("copilot", { id: "native" }, { transcript_path: copilotTranscript }), "");
  assert.equal(await render("qwen", { display_name: "Native" }, { session_id: sessionId }), "");
  write("config.jsonc", { providerUsage: { preset: "sub2api", outputSpeed: true } });
  assert.equal(await render("copilot", { id: "a/same-model" }, { transcript_path: copilotTranscript }), `${subscriptionLine} | 80.0 tok/s`);
  assert.equal(await render("qwen", { display_name: "Native" }, { session_id: sessionId }), "50.0 tok/s");
});

test("Antigravity CLI footer displays native quotas and reads the active gateway from settings", { timeout: 15_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "agent-tools-agy-footer-"));
  const settingsDir = join(home, ".gemini", "antigravity-cli");
  const configDir = join(home, ".gemini", "config");
  mkdirSync(settingsDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  const requests = [];
  const gateway = createServer((req, res) => {
    requests.push([req.url, req.headers.authorization]);
    const key = req.headers.authorization;
    if (!req.url.endsWith("/usage?days=30") || !["Bearer native-key", "Bearer relay-key"].includes(key)) {
      return res.writeHead(404).end();
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ balance: key === "Bearer native-key" ? 11 : 7 }));
  });
  await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    gateway.closeAllConnections();
    await new Promise((resolve) => gateway.close(resolve));
    rmSync(home, { recursive: true, force: true });
  });

  writeFileSync(join(home, "config.jsonc"), JSON.stringify({ providerUsage: { preset: "sub2api" } }));
  const writeSettings = (value) => writeFileSync(join(settingsDir, "settings.json"), JSON.stringify(value));
  const writeGateway = (value) => writeFileSync(join(configDir, "config.json"), JSON.stringify({ gateway: value }));
  const baseUrl = `http://127.0.0.1:${gateway.address().port}`;
  const env = {
    ...process.env, AGENT_TOOLS_HOME: home, HOME: home, USERPROFILE: home,
    AGY_LLM_GATEWAY_URL: "", AGY_LLM_GATEWAY_API_KEY: "",
    GOOGLE_GEMINI_BASE_URL: "", GEMINI_API_KEY: "",
  };
  const script = fileURLToPath(new URL("../dist/usage/agy-statusline.mjs", import.meta.url));
  const render = (display_name, quota, email) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [script], { env, timeout: 2_500 }, (error, stdout, stderr) => {
      if (error) reject(error);
      else if (stderr) reject(new Error(stderr));
      else resolve(stdout);
    });
    child.stdin.end(JSON.stringify({ model: { id: display_name, display_name }, quota, email, workspace: { current_dir: home } }));
  });

  writeSettings({});
  assert.equal(await render("Gemini 4 Argon"), "");
  const weeklyReset = new Date(Date.now() + ((4 * 24 + 19) * 3600 + 30) * 1000).toISOString();
  const fiveReset = "\u27f3\u20091h30m";
  const weekReset = "\u27f3\u20094d19h";
  const quota = {
    "gemini-5h": { remaining_fraction: 0.9989, reset_in_seconds: 90 * 60 },
    "gemini-weekly": { remaining_fraction: 0.6764, reset_time: weeklyReset, reset_in_seconds: 60 },
    "3p-5h": { remaining_fraction: 0 },
    "3p-weekly": { remaining_fraction: 0.5 },
    "gemini-argon-wtu-weekly": { remaining_fraction: 0.8, reset_time: "2020-01-01T00:00:00Z", reset_in_seconds: 60 },
  };
  assert.equal(await render("Gemini 4 Argon", quota),
    `Gemini 5h 0.1% ${fiveReset} / 7d 32.4% ${weekReset} | Claude/GPT 5h 100% / 7d 50% | Argon 7d 20%`);
  writeFileSync(join(home, "config.jsonc"), JSON.stringify({ providerUsage: { preset: "sub2api", quotaDisplay: "left" } }));
  const official = `Gemini 5h 99.9% ${fiveReset} / 7d 67.6% left ${weekReset} | Claude/GPT 5h 0% / 7d 50% left | Argon 7d 80% left`;
  assert.equal(await render("Gemini 4 Argon", quota), official);
  const older = { "gemini-weekly": { remaining_fraction: 0.1, reset_time: new Date(Date.now() + 90_000).toISOString() } };
  assert.equal(await render("Gemini", quota, "a@example.test"), official);
  assert.equal(await render("Gemini", older, "a@example.test"), `Gemini 7d 67.6% left ${weekReset}`);
  assert.equal(await render("Gemini", older, "b@example.test"), "Gemini 7d 10% left ⟳\u20091m");
  assert.equal(await render("Gemini", older), "Gemini 7d 10% left ⟳\u20091m");
  assert.equal(await render("Gemini", { "gemini-weekly": { remaining_fraction: 0, reset_time: weeklyReset } },
    "a@example.test"), `Gemini 7d 0% left ${weekReset}`);
  assert.equal(await render("Gemini 4 Argon", {
    "3p-5h": { remaining_fraction: -1 },
    "gemini-weekly": { remaining_fraction: 1 },
  }), "Gemini 7d 100% left");
  await delay(200);
  assert.deepEqual(requests, []);

  async function expectBalance(model, balance) {
    for (let attempt = 0; attempt < 30; attempt++) {
      const result = await render(model);
      if (result === balance) return;
      if (attempt === 29) assert.fail(`Expected ${balance}, got ${result}`);
      await delay(30);
    }
  }

  writeGateway({ enabled: true, url: baseUrl, apiKey: "native-key", wireProtocol: "openai" });
  assert.equal(await render("Gemini 4 Argon", quota), official);
  await expectBalance("GPT", "balance $11");
  assert.ok(requests.every(([, auth]) => auth === "Bearer native-key"));
  writeGateway({ enabled: false, url: baseUrl, apiKey: "native-key" });
  assert.equal(await render("Gemini 4 Argon"), "");

  env.GOOGLE_GEMINI_BASE_URL = baseUrl;
  env.GEMINI_API_KEY = "relay-key";
  writeSettings({
    modelProvider: "gemini",
    customModelsConfig: { customModels: { other: { modelName: "gemini-api://other.example/models/x", label: "Other" } } },
  });
  await expectBalance("Other", "balance $7");
  assert.ok(requests.some(([, auth]) => auth === "Bearer relay-key"));
});
