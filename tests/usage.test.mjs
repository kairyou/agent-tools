import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROVIDER_SCRIPT = join(ROOT, "capabilities", "usage", "core.mjs");
const USAGE_CLI = join(ROOT, "capabilities", "usage", "cli.mjs");
const DIST_USAGE_CLI = join(ROOT, "dist", "usage", "cli.mjs");
const CODEX_USAGE_HOOK = join(ROOT, "capabilities", "usage", "codex-hook.mjs");

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function runProvider({ baseUrl, preset = "auto", config = {}, codexHome, agentHome, env = {} }) {
  const temp = codexHome && agentHome ? "" : mkdtempSync(join(tmpdir(), "agent-tools-provider-"));
  codexHome ||= join(temp, "codex");
  agentHome ||= join(temp, "agent");
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(agentHome, { recursive: true });
  writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "test-key" }));
  writeFileSync(
    join(codexHome, "config.toml"),
    `model_provider = "mock"\n[model_providers.mock]\nname = "Mock"\nbase_url = "${baseUrl}"\n`
  );
  // Comment + trailing commas: every provider test exercises tolerant parsing.
  writeFileSync(
    join(agentHome, "config.jsonc"),
    `// agent-tools test config\n{\n  "providerUsage": ${JSON.stringify(config)},\n}\n`
  );

  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [USAGE_CLI, "--agent", "codex"], {
      cwd: ROOT,
      env: {
        ...process.env,
        CODEX_HOME: codexHome,
        AGENT_TOOLS_HOME: agentHome,
        PROVIDER_USAGE_PRESET: preset,
        PROVIDER_USAGE_BASE_URL: "",
        SUB2API_BASE_URL: "",
        OPENAI_BASE_URL: "",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("exit", (status) => {
      resolve({ status, stdout, stderr });
    });
  });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, "");
  const systemMessage = result.stdout.trim();
  return systemMessage ? { continue: true, systemMessage } : { continue: true };
}

async function runHook(env, args = []) {
  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [PROVIDER_SCRIPT, "hook", "--agent", "codex", ...args], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("exit", (status) => resolve({ status, stdout, stderr }));
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

async function waitFor(check, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail("timed out waiting for expected condition");
}

function writeCodexProvider(codexHome, agentHome, baseUrl) {
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(agentHome, { recursive: true });
  writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "test-key" }));
  writeFileSync(
    join(codexHome, "config.toml"),
    `model_provider = "mock"\n[model_providers.mock]\nname = "Mock"\nbase_url = "${baseUrl}"\n`
  );
  writeFileSync(join(agentHome, "config.jsonc"), JSON.stringify({ providerUsage: {} }));
}

async function runUsageCli(agent, env, entry = USAGE_CLI) {
  return await new Promise((resolve) => {
    const child = spawn(process.execPath, agent ? [entry, "--agent", agent] : [entry], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("exit", (status) => resolve({ status, stdout, stderr }));
  });
}

test("local usage CLI queries Codex and Claude without a package manager", async () => {
  await withServer((req, res) => {
    if (req.url === "/v1/usage?days=30") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ balance: 18.75 }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  }, async (baseUrl) => {
    const temp = mkdtempSync(join(tmpdir(), "agent-tools-usage-cli-"));
    const codexHome = join(temp, "codex");
    const agentHome = join(temp, "agent");
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(agentHome, { recursive: true });
    writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "test-key" }));
    writeFileSync(
      join(codexHome, "config.toml"),
      `model_provider = "mock"\n[model_providers.mock]\nname = "Mock"\nbase_url = "${baseUrl}/v1"\n`
    );
    writeFileSync(join(agentHome, "config.jsonc"), JSON.stringify({ providerUsage: {} }));
    const common = {
      AGENT_TOOLS_HOME: agentHome,
      PROVIDER_USAGE_PRESET: "sub2api",
      PROVIDER_USAGE_BASE_URL: "",
      SUB2API_BASE_URL: "",
    };

    const codex = await runUsageCli("codex", {
      ...common,
      CODEX_HOME: codexHome,
      OPENAI_BASE_URL: "",
    });
    assert.deepEqual(codex, { status: 0, stdout: "balance $18.8\n", stderr: "" });

    const claudeEnv = {
      ...common,
      ANTHROPIC_BASE_URL: `${baseUrl}/v1`,
      ANTHROPIC_AUTH_TOKEN: "test-key",
      ANTHROPIC_API_KEY: "",
    };
    const claude = await runUsageCli("claude", claudeEnv);
    assert.deepEqual(claude, { status: 0, stdout: "balance $18.8\n", stderr: "" });

    // The bundled dist entry must behave exactly like the source entry.
    const bundled = await runUsageCli("claude", claudeEnv, DIST_USAGE_CLI);
    assert.deepEqual(bundled, claude);

    writeFileSync(join(codexHome, "config.toml"), `openai_base_url = "${baseUrl}/v1"\n`);
    const codexWithBuiltInProvider = await runUsageCli("codex", {
      ...common,
      CODEX_HOME: codexHome,
      OPENAI_BASE_URL: `${baseUrl}/unused/v1`,
    }, DIST_USAGE_CLI);
    assert.deepEqual(codexWithBuiltInProvider, codex);
  });
});

test("Codex usage reads the experimental bearer token of a quoted provider ID", async () => {
  const seen = [];
  await withServer((req, res) => {
    seen.push({ url: req.url, authorization: req.headers.authorization });
    if (req.url === "/v1/usage?days=30") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ balance: 18.75 }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  }, async (baseUrl) => {
    const temp = mkdtempSync(join(tmpdir(), "agent-tools-codex-provider-token-"));
    const codexHome = join(temp, "codex");
    const agentHome = join(temp, "agent");
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(agentHome, { recursive: true });
    writeFileSync(
      join(codexHome, "config.toml"),
      `model_provider = "relay.eu"\n[model_providers."relay.eu"] # relay\nname = "Mock"\nbase_url = "${baseUrl}/v1"\nexperimental_bearer_token = "config-token"\n`
    );
    writeFileSync(join(agentHome, "config.jsonc"), JSON.stringify({ providerUsage: {} }));

    const result = await runUsageCli("codex", {
      CODEX_HOME: codexHome,
      AGENT_TOOLS_HOME: agentHome,
      PROVIDER_USAGE_PRESET: "sub2api",
      PROVIDER_USAGE_BASE_URL: "",
      SUB2API_BASE_URL: "",
      OPENAI_BASE_URL: "",
      OPENAI_API_KEY: "",
    }, DIST_USAGE_CLI);

    assert.deepEqual(result, { status: 0, stdout: "balance $18.8\n", stderr: "" });
    assert.deepEqual(seen, [
      { url: "/v1/usage?days=30", authorization: "Bearer config-token" },
    ]);
  });
});

test("Sub2API weekly limits include the time until reset", async () => {
  const resetInMs = ((3 * 24 + 1) * 60 + 30) * 60 * 1000;
  const weeklyWindowStart = new Date(Date.now() + resetInMs - 7 * 86400 * 1000).toISOString();

  await withServer((req, res) => {
    if (req.url === "/v1/usage?days=30") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        subscription: {
          weekly_limit_usd: 480,
          weekly_usage_usd: 153.0666432,
          weekly_window_start: weeklyWindowStart,
        },
      }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  }, async (baseUrl) => {
    const payload = await runProvider({ baseUrl: `${baseUrl}/v1`, preset: "sub2api" });
    assert.equal(payload.systemMessage, "W $153/$480 ⟳\u20093d1h");
  });
});

test("v1 usage rate-limit windows require an explicit reset time", async () => {
  const fiveHourReset = new Date(Date.now() + ((2 * 60 + 54) * 60 + 30) * 1000).toISOString();
  const weeklyResetInMs = ((3 * 24 + 1) * 60 + 30) * 60 * 1000;
  const weeklyWindowStart = new Date(Date.now() + weeklyResetInMs - 7 * 86400 * 1000).toISOString();

  await withServer((req, res) => {
    if (req.url === "/v1/usage?days=30") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        mode: "quota_limited",
        quota: { limit: 100, used: 20 },
        rate_limits: [
          { window: "5h", limit: 10, used: 2.1, reset_at: fiveHourReset },
          { window: "W", limit: 480, used: 153.0666432, window_start: weeklyWindowStart },
        ],
      }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  }, async (baseUrl) => {
    const payload = await runProvider({ baseUrl: `${baseUrl}/v1`, preset: "openai-compatible" });
    assert.equal(payload.systemMessage, "Q $20.0/$100 | 5h $2.1/$10.0 ⟳\u20092h54m | W $153/$480");
  });
});

test("expired Sub2API windows omit the reset countdown", async () => {
  const expiredWindowStart = new Date(Date.now() - 8 * 86400 * 1000).toISOString();

  await withServer((req, res) => {
    if (req.url === "/v1/usage?days=30") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        subscription: {
          weekly_limit_usd: 480,
          weekly_usage_usd: 0,
          weekly_window_start: expiredWindowStart,
        },
      }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  }, async (baseUrl) => {
    const payload = await runProvider({ baseUrl: `${baseUrl}/v1`, preset: "sub2api" });
    assert.equal(payload.systemMessage, "W $0.0/$480");
  });
});

test("OpenRouter limit reset is displayed as a compact countdown", async () => {
  const resetAt = new Date(Date.now() + ((3 * 24 + 1) * 60 + 30) * 60 * 1000).toISOString();

  await withServer((req, res) => {
    if (req.url === "/api/v1/key") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: {
        limit: 20,
        limit_remaining: 15,
        usage: 5,
        limit_reset: resetAt,
      } }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  }, async (baseUrl) => {
    const payload = await runProvider({ baseUrl: `${baseUrl}/api/v1`, preset: "openrouter" });
    assert.equal(payload.systemMessage, "balance $15.0 | used $5.0/$20.0 | ⟳\u20093d1h");
  });
});

test("a future reset less than one minute away is displayed as zero minutes", async () => {
  const resetAt = new Date(Date.now() + 45 * 1000).toISOString();

  await withServer((req, res) => {
    if (req.url === "/api/v1/key") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: { usage: 5, limit_reset: resetAt } }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  }, async (baseUrl) => {
    const payload = await runProvider({ baseUrl: `${baseUrl}/api/v1`, preset: "openrouter" });
    assert.equal(payload.systemMessage, "used $5.0 | ⟳\u20090m");
  });
});

test("local usage CLI rejects unsupported agents without querying", async () => {
  const result = await runUsageCli("opencode", {});
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "Unsupported agent: opencode\n");

  const missing = await runUsageCli(null, {});
  assert.equal(missing.status, 2);
  assert.equal(missing.stdout, "");
  assert.equal(missing.stderr, "Missing --agent <claude|codex|zcode>\n");
});

test("custom routes from config.jsonc probe first and are preset-selectable", async () => {
  const temp = mkdtempSync(join(tmpdir(), "agent-tools-custom-route-"));
  const codexHome = join(temp, "codex");
  const agentHome = join(temp, "agent");
  mkdirSync(join(agentHome, "custom"), { recursive: true });
  writeFileSync(
    join(agentHome, "custom", "my-gateway.mjs"),
    'export const meta = { id: "my-gateway" };\n' +
      "export async function run(context, { requestJson, agentConfig }) {\n" +
      '  if (typeof requestJson !== "function") throw new Error("helpers missing");\n' +
      "  const config = await agentConfig();\n" +
      '  if (!Array.isArray(config.routes)) throw new Error("agentConfig missing");\n' +
      "  return { text: `custom $1 ${context.label}` };\n" +
      "}\n"
  );
  const config = { routes: ["custom/my-gateway.mjs"] };

  // Auto mode: the declared route wins before any built-in probe (the base URL
  // points at a closed port, so a network probe would fail loudly).
  const auto = await runProvider({ baseUrl: "http://127.0.0.1:9/v1", config, codexHome, agentHome });
  assert.equal(auto.systemMessage, "custom $1 MOCK");

  const byPreset = await runProvider({
    baseUrl: "http://127.0.0.1:9/v1",
    preset: "my-gateway",
    config,
    codexHome,
    agentHome,
  });
  assert.equal(byPreset.systemMessage, "custom $1 MOCK");
});

test("packaged routes under dist/usage/routes load automatically", async () => {
  const temp = mkdtempSync(join(tmpdir(), "agent-tools-packaged-route-"));
  const codexHome = join(temp, "codex");
  const agentHome = join(temp, "agent");
  const packagedDir = join(agentHome, "dist", "usage", "routes");
  mkdirSync(packagedDir, { recursive: true });
  writeFileSync(
    join(packagedDir, "corp.mjs"),
    "export async function run(context) {\n" +
      "  return { text: `packaged ${context.label}` };\n" +
      "}\n"
  );

  // No config needed: the packaged route probes before the built-ins.
  const auto = await runProvider({ baseUrl: "http://127.0.0.1:9/v1", codexHome, agentHome });
  assert.equal(auto.systemMessage, "packaged MOCK");

  // A config-declared route with the same id overrides the packaged one.
  mkdirSync(join(agentHome, "custom"), { recursive: true });
  writeFileSync(
    join(agentHome, "custom", "corp.mjs"),
    "export async function run() {\n" +
      '  return { text: "declared" };\n' +
      "}\n"
  );
  const declared = await runProvider({
    baseUrl: "http://127.0.0.1:9/v1",
    config: { routes: ["custom/corp.mjs"] },
    codexHome,
    agentHome,
  });
  assert.equal(declared.systemMessage, "declared");
});

test("a broken custom route is skipped and built-ins still answer", async () => {
  await withServer((req, res) => {
    if (req.url === "/api/usage/token/") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: { quota: 10_000_000, used_quota: 2_500_000 } }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  }, async (base) => {
    const temp = mkdtempSync(join(tmpdir(), "agent-tools-broken-route-"));
    const codexHome = join(temp, "codex");
    const agentHome = join(temp, "agent");
    mkdirSync(join(agentHome, "custom"), { recursive: true });
    writeFileSync(join(agentHome, "custom", "broken.mjs"), "export const nothing = 1;\n");

    const payload = await runProvider({
      baseUrl: `${base}/v1`,
      preset: "new-api",
      config: { routes: ["custom/broken.mjs"] },
      codexHome,
      agentHome,
    });
    assert.equal(payload.systemMessage, "balance $15.0 | used $5.0/$20.0");
  });
});

test("provider usage accepts New API total quota field names", async () => {
  await withServer((req, res) => {
    if (req.url === "/api/usage/token/") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        data: {
          total_granted: 10_000_000,
          total_used: 2_500_000,
          total_available: 7_500_000,
        },
      }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  }, async (base) => {
    const payload = await runProvider({ baseUrl: `${base}/v1`, preset: "new-api" });
    assert.equal(payload.systemMessage, "balance $15.0 | used $5.0/$20.0");
  });
});

test("provider usage reads One API billing with the relay API key", async () => {
  const seen = [];
  await withServer((req, res) => {
    seen.push({ url: req.url, authorization: req.headers.authorization });
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/dashboard/billing/subscription") {
      res.end(JSON.stringify({ object: "billing_subscription", hard_limit_usd: 20 }));
      return;
    }
    if (req.url === "/v1/dashboard/billing/usage") {
      res.end(JSON.stringify({ object: "list", total_usage: 500 }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  }, async (base) => {
    const payload = await runProvider({ baseUrl: `${base}/v1`, preset: "one-api" });
    assert.equal(payload.systemMessage, "balance $15.0 | used $5.0/$20.0");
    assert.deepEqual(seen, [
      { url: "/v1/dashboard/billing/subscription", authorization: "Bearer test-key" },
      { url: "/v1/dashboard/billing/usage", authorization: "Bearer test-key" },
    ]);
  });
});

test("OneHub and DoneHub presets reuse One API billing", async () => {
  await withServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/dashboard/billing/subscription") {
      res.end(JSON.stringify({ hard_limit_usd: 20 }));
      return;
    }
    if (req.url === "/v1/dashboard/billing/usage") {
      res.end(JSON.stringify({ total_usage: 500 }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  }, async (base) => {
    for (const preset of ["one-hub", "done-hub"]) {
      const payload = await runProvider({ baseUrl: `${base}/v1`, preset });
      assert.equal(payload.systemMessage, "balance $15.0 | used $5.0/$20.0");
    }
  });
});

test("One API sentinel hard limits are not reported as spendable balance", async () => {
  await withServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/dashboard/billing/subscription") {
      res.end(JSON.stringify({ hard_limit_usd: 1_000_000 }));
      return;
    }
    if (req.url === "/v1/dashboard/billing/usage") {
      res.end(JSON.stringify({ total_usage: 500 }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  }, async (base) => {
    const payload = await runProvider({ baseUrl: `${base}/v1`, preset: "one-api" });
    assert.equal(payload.systemMessage, "used $5.0");
  });
});

test("provider usage auto-detects Claude Code Hub self-service quota", async () => {
  const seen = [];
  await withServer((req, res) => {
    seen.push({ url: req.url, authorization: req.headers.authorization });
    if (req.url === "/api/v1/me/quota") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        keyLimit5hUsd: 10,
        keyCurrent5hUsd: 2.1,
        keyLimitDailyUsd: 0,
        keyCurrentDailyUsd: 4,
        userLimitDailyUsd: 20,
        userCurrentDailyUsd: 8,
        expiresAt: "2026-09-30T00:00:00.000Z",
        userExpiresAt: "2026-08-31T00:00:00.000Z",
      }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  }, async (base) => {
    const payload = await runProvider({ baseUrl: `${base}/v1`, preset: "auto" });
    assert.equal(payload.systemMessage, "5h $2.1/$10.0 | D $8.0/$20.0 | Exp 08-31");
    assert.deepEqual(seen, [
      { url: "/v1/usage?days=30", authorization: "Bearer test-key" },
      { url: "/api/usage/token/", authorization: "Bearer test-key" },
      { url: "/v1/dashboard/billing/subscription", authorization: "Bearer test-key" },
      { url: "/api/v1/me/quota", authorization: "Bearer test-key" },
    ]);
  });
});

test("Command Code usage reads credits and rolling windows with its API key", async () => {
  const seen = [];
  await withServer((req, res) => {
    seen.push({ url: req.url, authorization: req.headers.authorization });
    if (req.url === "/alpha/billing/credits") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        credits: { monthlyCredits: 69.5897838933, purchasedCredits: 0, freeCredits: 0 },
        windowLimits: {
          limited: true,
          fiveHour: { used: 0, cap: 14, exceeded: false, resetAt: 0 },
          weekly: { used: 0.4102161067, cap: 35, exceeded: false, resetAt: 0 },
        },
      }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  }, async (base) => {
    const payload = await runProvider({
      baseUrl: `${base}/provider/v1`,
      preset: "commandcode",
    });
    assert.equal(payload.systemMessage, "credits 69.6 | 5h 0/14 | W 0.4/35");
    assert.deepEqual(seen, [
      { url: "/alpha/billing/credits", authorization: "Bearer test-key" },
    ]);
  });
});

test("Command Code provider URLs select only the Command Code usage route", async () => {
  const { orderedUsageRoutes } = await import("../capabilities/usage/lib/routes.mjs");
  const routes = await orderedUsageRoutes({
    baseUrl: "https://api.commandcode.ai/provider/v1",
  });
  assert.deepEqual(routes.map((route) => route.id), ["commandcode"]);
});

test("provider usage fails open when no compatible usage endpoint exists", async () => {
  const seen = [];
  await withServer((req, res) => {
    seen.push(req.url);
    res.statusCode = 404;
    res.end("{}");
  }, async (base) => {
    const payload = await runProvider({ baseUrl: `${base}/v1`, preset: "auto" });
    assert.deepEqual(payload, { continue: true });
    assert.deepEqual(seen, [
      "/v1/usage?days=30",
      "/api/usage/token/",
      "/v1/dashboard/billing/subscription",
      "/api/v1/me/quota",
    ]);
  });
});

test("provider usage caches the successful route for a service root", async () => {
  const temp = mkdtempSync(join(tmpdir(), "agent-tools-provider-cache-"));
  const codexHome = join(temp, "codex");
  const agentHome = join(temp, "agent");
  const seen = [];

  await withServer((req, res) => {
    seen.push(req.url);
    if (req.url === "/v1/usage?days=30") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ object: "list", data: [] }));
      return;
    }
    if (req.url === "/api/usage/token/") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: { quota: 10_000_000, used_quota: 2_500_000 } }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  }, async (base) => {
    const first = await runProvider({ baseUrl: `${base}/v1`, preset: "auto", codexHome, agentHome });
    const second = await runProvider({ baseUrl: `${base}/v1`, preset: "auto", codexHome, agentHome });
    assert.equal(first.systemMessage, "balance $15.0 | used $5.0/$20.0");
    assert.equal(second.systemMessage, "balance $15.0 | used $5.0/$20.0");
    assert.deepEqual(seen, ["/v1/usage?days=30", "/api/usage/token/", "/api/usage/token/"]);

    const cache = JSON.parse(readFileSync(join(agentHome, "cache", "usage-routes.json"), "utf8"));
    assert.equal(cache.routes[base].route, "newapi-token");
    assert.equal(cache.routes[base].path, "/api/usage/token/");
  });
});

test("debug log is capped instead of growing forever", async () => {
  const temp = mkdtempSync(join(tmpdir(), "agent-tools-debug-log-"));
  const codexHome = join(temp, "codex");
  const agentHome = join(temp, "agent");
  const logPath = join(agentHome, "logs", "usage-debug.log");
  mkdirSync(join(agentHome, "logs"), { recursive: true });
  writeFileSync(logPath, `${JSON.stringify({ old: "x".repeat(200) })}\n`.repeat(1600));
  assert.ok(statSync(logPath).size > 256 * 1024);

  await runProvider({
    baseUrl: "http://127.0.0.1:9/v1",
    codexHome,
    agentHome,
    env: { PROVIDER_USAGE_DEBUG: "1" },
  });
  assert.ok(statSync(logPath).size < 256 * 1024);
});

test("hook returns the latest local snapshot without waiting for a gateway request", async () => {
  const temp = mkdtempSync(join(tmpdir(), "agent-tools-provider-ttl-"));
  const codexHome = join(temp, "codex");
  const agentHome = join(temp, "agent");
  let requests = 0;

  // Only the seeding request is served; a hook that (wrongly) queried the
  // gateway would hit this delay, so the budget below has wide margin over
  // process startup without weakening the check.
  const SLOW_GATEWAY_MS = 5_000;
  const HOOK_BUDGET_MS = 2_000;

  await withServer((req, res) => {
    requests += 1;
    if (req.url === "/api/usage/token/") {
      res.setHeader("content-type", "application/json");
      setTimeout(() => {
        res.end(JSON.stringify({ data: { quota: 10_000_000, used_quota: 2_500_000 } }));
      }, requests === 1 ? 0 : SLOW_GATEWAY_MS);
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  }, async (base) => {
    await runProvider({ baseUrl: `${base}/v1`, preset: "new-api", codexHome, agentHome });
    const startedAt = Date.now();
    const payload = await runHook({
      CODEX_HOME: codexHome,
      AGENT_TOOLS_HOME: agentHome,
      PROVIDER_USAGE_PRESET: "new-api",
    });
    assert.ok(Date.now() - startedAt < HOOK_BUDGET_MS, "hook should not wait for the gateway");
    assert.deepEqual(payload, { continue: true, systemMessage: "balance $15.0 | used $5.0/$20.0" });
    assert.doesNotMatch(payload.systemMessage, /cached|refreshing/i);
    const silentPayload = await runHook({
      CODEX_HOME: codexHome,
      AGENT_TOOLS_HOME: agentHome,
      PROVIDER_USAGE_PRESET: "new-api",
    }, ["--silent"]);
    assert.deepEqual(silentPayload, { continue: true });
    assert.equal(requests, 1);
  });
});

test("hook refreshes a missing snapshot in a detached process", async () => {
  const temp = mkdtempSync(join(tmpdir(), "agent-tools-provider-refresh-"));
  const codexHome = join(temp, "codex");
  const agentHome = join(temp, "agent");
  let requests = 0;

  await withServer((req, res) => {
    requests += 1;
    assert.equal(req.url, "/api/usage/token/");
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: { quota: 10_000_000, used_quota: 2_500_000 } }));
  }, async (base) => {
    writeCodexProvider(codexHome, agentHome, `${base}/v1`);
    const payload = await runHook({
      CODEX_HOME: codexHome,
      AGENT_TOOLS_HOME: agentHome,
      PROVIDER_USAGE_PRESET: "new-api",
    });
    assert.deepEqual(payload, { continue: true });
    const snapshotPath = join(agentHome, "cache", "usage-snapshot.json");
    await waitFor(() => existsSync(snapshotPath));
    assert.equal(requests, 1);
    const snapshot = JSON.parse(readFileSync(snapshotPath, "utf8"));
    assert.equal(Object.values(snapshot.items)[0].text, "balance $15.0 | used $5.0/$20.0");
  });
});

// config.mjs resolves AGENT_TOOLS_HOME at import time, so the env has to be set
// before the first load; the module is then shared by the lock tests below.
const LOCK_TEST_HOME = mkdtempSync(join(tmpdir(), "agent-tools-refresh-lock-"));
async function lockApi() {
  process.env.AGENT_TOOLS_HOME = LOCK_TEST_HOME;
  return await import("../capabilities/usage/lib/cache.mjs");
}

test("refresh locks are per relay, not global", async () => {
  const { acquireUsageRefreshLease } = await lockApi();

  const first = await acquireUsageRefreshLease({ baseUrl: "https://relay-a.example.test/v1", key: "test-key" });
  const second = await acquireUsageRefreshLease({ baseUrl: "https://relay-b.example.test/v1", key: "test-key" });
  assert.ok(first, "first relay should get its lock");
  assert.ok(second, "a different relay must not be blocked by the first");

  // The same relay is still mutually exclusive, and /v1 normalizes to one key.
  assert.equal(await acquireUsageRefreshLease({ baseUrl: "https://relay-a.example.test", key: "test-key" }), null);
  await first();
  assert.ok(await acquireUsageRefreshLease({ baseUrl: "https://relay-a.example.test/v1", key: "test-key" }));
  await second();
});

test("a holder heartbeating its lock outlives the stale window", async () => {
  const { acquireUsageRefreshLease } = await lockApi();
  const context = { baseUrl: "https://relay-live.example.test/v1", key: "test-key" };

  // 300ms lease keeps the lock warm every 100ms, so waiting well past the
  // window must not let anyone else in.
  const held = await acquireUsageRefreshLease(context, 300);
  assert.ok(held);
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal(
    await acquireUsageRefreshLease(context, 300),
    null,
    "a holder that keeps its lock warm should not be taken over"
  );
  await held();
  assert.ok(await acquireUsageRefreshLease(context, 300));
});

test("a stale takeover keeps the new holder's lock", async () => {
  const { acquireUsageRefreshLease } = await lockApi();
  const context = { baseUrl: "https://relay-stale.example.test/v1", key: "test-key" };

  // leaseMs 0 declares any existing lock stale; the 20ms wait stays under the
  // 50ms heartbeat floor so the lock is genuinely not refreshed in between.
  const stalled = await acquireUsageRefreshLease(context, 0);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const takeover = await acquireUsageRefreshLease(context, 0);
  assert.ok(stalled);
  assert.ok(takeover, "an expired lock should be reclaimable");

  // The original holder finishing late must not release the new holder's lock.
  await stalled();
  assert.equal(
    await acquireUsageRefreshLease(context, 180_000),
    null,
    "the takeover lock must survive the original holder's release"
  );
  await takeover();
  assert.ok(await acquireUsageRefreshLease(context, 180_000));
});

test("concurrent hooks share one background refresh", async () => {
  const temp = mkdtempSync(join(tmpdir(), "agent-tools-provider-refresh-lock-"));
  const codexHome = join(temp, "codex");
  const agentHome = join(temp, "agent");
  let requests = 0;

  await withServer((req, res) => {
    requests += 1;
    assert.equal(req.url, "/api/usage/token/");
    res.setHeader("content-type", "application/json");
    setTimeout(() => res.end(JSON.stringify({ data: { quota: 10_000_000, used_quota: 2_500_000 } })), 150);
  }, async (base) => {
    writeCodexProvider(codexHome, agentHome, `${base}/v1`);
    const env = {
      CODEX_HOME: codexHome,
      AGENT_TOOLS_HOME: agentHome,
      PROVIDER_USAGE_PRESET: "new-api",
    };
    const [first, second] = await Promise.all([runHook(env), runHook(env)]);
    assert.deepEqual(first, { continue: true });
    assert.deepEqual(second, { continue: true });
    await waitFor(() => requests === 1);
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(requests, 1);
  });
});

test("Codex usage hook wrapper logs failures and exits successfully", async () => {
  const temp = mkdtempSync(join(tmpdir(), "agent-tools-usage-hook-"));
  const agentHome = join(temp, "agent");
  const hookDir = join(agentHome, "hooks", "codex");
  mkdirSync(hookDir, { recursive: true });
  copyFileSync(CODEX_USAGE_HOOK, join(hookDir, "usage-hook.mjs"));

  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [join(hookDir, "usage-hook.mjs")], {
      cwd: ROOT,
      env: {
        ...process.env,
        AGENT_TOOLS_HOME: agentHome,
        AGENT_TOOLS_USAGE_HOOK_LOG_BYTES: "1024",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("exit", (status) => {
      resolve({ status, stdout, stderr });
    });
  });

  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.continue, true);
  assert.match(payload.systemMessage, /API usage hook failed; see .+usage-hook\.log/);

  const logPath = join(agentHome, "logs", "usage-hook.log");
  const log = readFileSync(logPath, "utf8");
  assert.match(log, /missing usage script/);
});

test("Codex usage hook wrapper keeps silent hooks silent when it fails", async () => {
  const temp = mkdtempSync(join(tmpdir(), "agent-tools-usage-hook-silent-"));
  const agentHome = join(temp, "agent");
  const hookDir = join(agentHome, "hooks", "codex");
  mkdirSync(hookDir, { recursive: true });
  copyFileSync(CODEX_USAGE_HOOK, join(hookDir, "usage-hook.mjs"));

  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [join(hookDir, "usage-hook.mjs"), "--silent"], {
      cwd: ROOT,
      env: { ...process.env, AGENT_TOOLS_HOME: agentHome },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.on("exit", (status) => resolve({ status, stdout }));
  });

  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), { continue: true });
  assert.match(readFileSync(join(agentHome, "logs", "usage-hook.log"), "utf8"), /missing usage script/);
});

test("Codex usage hook wrapper caps failure log size", async () => {
  const temp = mkdtempSync(join(tmpdir(), "agent-tools-usage-hook-log-"));
  const agentHome = join(temp, "agent");
  const hookDir = join(agentHome, "hooks", "codex");
  const logDir = join(agentHome, "logs");
  const logPath = join(logDir, "usage-hook.log");
  mkdirSync(hookDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });
  copyFileSync(CODEX_USAGE_HOOK, join(hookDir, "usage-hook.mjs"));
  writeFileSync(logPath, `${"x".repeat(5000)}\n`);

  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [join(hookDir, "usage-hook.mjs")], {
      cwd: ROOT,
      env: {
        ...process.env,
        AGENT_TOOLS_HOME: agentHome,
        AGENT_TOOLS_USAGE_HOOK_LOG_BYTES: "1024",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.on("exit", (status) => {
      resolve({ status });
    });
  });

  assert.equal(result.status, 0);
  assert.ok(statSync(logPath).size < 1600);
  assert.match(readFileSync(logPath, "utf8"), /log rotated/);
});
