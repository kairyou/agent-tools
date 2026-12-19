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

test("direct providers query the selected origin with its API key and regional currency", async (t) => {
  const { orderedUsageRoutes } = await import("../capabilities/usage/lib/routes.mjs");
  const cases = [
    ["ollama.com/api", "/api/balance", { purchased: { balance_usd: "0" } }, "balance $0"],
    ["api.deepseek.com/anthropic", "/user/balance", { balance_infos: [
      { currency: "CNY", total_balance: "0" },
      { currency: "USD", total_balance: "9.5", granted_balance: "2", topped_up_balance: "7.5" },
    ] }, "balance $9.5 · ¥0 | granted $2 | top-up $7.5"],
    ["api.moonshot.cn/v1", "/v1/users/me/balance", { data: { available_balance: 3 } }, "balance ¥3"],
    ["api.moonshot.ai/v1", "/v1/users/me/balance", { data: { available_balance: "3" } }, "balance $3"],
    ["api.stepfun.com/v1", "/v1/accounts", { balance: 26 }, "balance ¥26"],
    ["api.stepfun.ai/v1", "/v1/accounts", { balance: "0" }, "balance $0"],
    ["api.xiaomimimo.com/v1", "/v1/platform/balance", { balance_infos: [
      { currency: "CNY", total_available: "55.50" },
    ] }, "balance ¥55.5"],
    ...["cn", "sgp", "ams"].map((region) => [
      `token-plan-${region}.xiaomimimo.com/v1`, "/v1/platform/token_plan",
      { plan_code: "pro", quota: { total_credits: 10000, used_credits: "1500" } }, "credits 1,500/10,000 | plan pro",
    ]),
    ["ai-gateway.vercel.sh/v1", "/v1/credits", {
      balance: "10.5", total_used: "15", token_pass: { remaining: "2" },
    }, "balance $10.5 | Token Pass $2 | used $15"],
  ];
  let payload;
  const request = t.mock.method(globalThis, "fetch", async () => Response.json(payload));
  for (const [base, path, data, expected] of cases) {
    const context = { baseUrl: `https://${base}`, key: "test-key" };
    const routes = await orderedUsageRoutes(context);
    assert.equal(routes.length, 1, base);
    payload = data;
    assert.equal((await routes[0].run(context)).text, expected, base);
    const [url, options] = request.mock.calls.at(-1).arguments;
    assert.equal(url, new URL(path, context.baseUrl).href);
    assert.equal(options.headers.authorization, "Bearer test-key");
  }
  assert.equal(request.mock.callCount(), cases.length);
  for (const baseUrl of ["https://api.siliconflow.cn/v1", "https://api.siliconflow.com/v1"]) {
    assert.deepEqual(await orderedUsageRoutes({ baseUrl }), []);
  }
  const step = { baseUrl: "https://api.stepfun.com/step_plan/v1", key: "test-key" };
  const steps = await orderedUsageRoutes(step);
  assert.deepEqual(steps.map((route) => route.id), ["stepfun-plan"]);
  payload = {
    plan: { name: "Plus" },
    quota: {
      windows: [{ type: "five_hour", used_percent: 20 }, { type: "weekly", total: 40, remaining: 10 }],
      credit_buckets: [{ total: 100, remaining: 40 }, { total: "50", remaining: "30" }],
    },
  };
  assert.equal((await steps[0].run(step)).text, "5h 20% / 7d 75% | credits 80/150 | plan Plus");
  assert.equal(request.mock.calls.at(-1).arguments[0], "https://api.stepfun.com/step_plan/v1/usage");
  for (const baseUrl of ["https://api.deepseek.com.example.org", "http://localhost:11434/v1"]) {
    const routes = await orderedUsageRoutes({ baseUrl });
    assert.equal(routes[0].id, "v1-usage");
  }
});

test("Ollama separates plan spend from purchased credits and honors quotaDisplay on legacy plans", async () => {
  const reset = new Date(Date.now() + 90_000).toISOString();
  let response = {
    included: { allowance_usd: 100, balance_usd: "72.50", period: { until: reset } },
    purchased: { balance_usd: 25 },
  };
  await withServer((req, res) => {
    assert.equal(req.url, "/api/balance");
    res.end(JSON.stringify(response));
  }, async (baseUrl) => {
    const query = async (config) => (await runProvider({ baseUrl: `${baseUrl}/v1`, preset: "ollama", config })).systemMessage;
    assert.equal(await query(), "Plan $27.5/$100 ⟳\u20091m | balance $25");
    response = { included: {
      session: { remaining_percent: "75", resets_at: reset },
      weekly: { remaining_percent: 40 },
    } };
    assert.equal(await query(), "Session 25% ⟳\u20091m / 7d 60%");
    assert.equal(await query({ quotaDisplay: "left" }), "Session 75% ⟳\u20091m / 7d 40% left");
    response = { included: { allowance_usd: 100 } };
    assert.equal(await query(), undefined);
  });
});

test("Sub2API reads key-only windows and keeps the usage when billing is unavailable", async () => {
  const seen = [];
  await withServer((req, res) => {
    seen.push(req.url);
    if (req.url === "/relay/v1/usage?days=30") {
      res.end(JSON.stringify({ mode: "quota_limited", rate_limits: [
        { window: "5h", used: 3, limit: 20 },
        { window: "7d", used: 25, limit: 80, reset_at: "2020-01-01T00:00:00Z" },
      ] }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  }, async (baseUrl) => {
    const result = await runProvider({ baseUrl: `${baseUrl}/relay/v1` });
    assert.equal(result.systemMessage, "5h $3/$20 | 7d $0/$80");
    assert.deepEqual(seen, ["/relay/v1/usage?days=30", "/relay/v1/sub2api/billing"]);
  });
});

test("Sub2API distinguishes unlimited, inactive and metered plans and reports the resolved rate", async () => {
  const { usageSummary } = await import("../capabilities/usage/lib/usage-summary.mjs");
  const plan = { mode: "unrestricted", planName: "Pro", subscription: { daily_usage_usd: 3, daily_limit_usd: null } };
  await withServer((req, res) => {
    if (req.url === "/v1/sub2api/billing") {
      assert.equal(req.headers.authorization, "Bearer test-key");
      res.end(JSON.stringify({ object: "sub2api.key_billing", resolved_rate_multiplier: 0.25, group_rate_multiplier: 2 }));
      return;
    }
    assert.equal(req.url, "/v1/usage?days=30");
    res.end(JSON.stringify({ data: plan }));
  }, async (baseUrl) => {
    const query = async () => (await runProvider({ baseUrl, preset: "sub2api" })).systemMessage;
    assert.equal(await query(), "unlimited | plan Pro | rate 0.25×");
    delete plan.subscription;
    assert.equal(await query(), "no active subscription | plan Pro | rate 0.25×");
    plan.subscription = {
      daily_limit_usd: 10, daily_usage_usd: 3, daily_reset_at: new Date(Date.now() + 90_000).toISOString(),
      weekly_limit_usd: 80, weekly_usage_usd: 65, weekly_window_start: "2020-01-01T00:00:00Z",
      monthly_limit_usd: 200, monthly_usage_usd: 98, monthly_window_start: new Date(Date.now() - 24.5 * 3_600_000).toISOString(),
      expires_at: "2030-09-01T00:00:00Z",
    };
    const text = await query();
    assert.equal(text, "D $3/$10 ⟳\u20091m | W $0/$80 | M $98/$200 ⟳\u200928d23h | Exp 09-01 | plan Pro | rate 0.25×");
    assert.equal(usageSummary(text), text.split(" | Exp")[0]);
  });
});

test("compact wallet readings keep today's spend and quota windows while hiding recent totals", async () => {
  const { usageSummary } = await import("../capabilities/usage/lib/usage-summary.mjs");
  await withServer((req, res) => {
    res.end(JSON.stringify({
      balance: 42, usage: { today: { actual_cost: 0 } }, daily_usage: [{ cost: 3.7 }],
      rate_limits: [{ window: "5h", used: 2.1, limit: 10 }],
    }));
  }, async (baseUrl) => {
    const { systemMessage } = await runProvider({ baseUrl, preset: "sub2api" });
    assert.equal(systemMessage, "balance $42 | today $0 | 30d $3.7 | 5h $2.1/$10");
    assert.equal(usageSummary(systemMessage), "balance $42 | today $0 | 5h $2.1/$10");
  });
});

test("missing limits, mixed wallet readings and string timestamps keep their reported usage", async () => {
  const { formatQuota } = await import("../capabilities/usage/lib/format.mjs");
  for (const subscription of [{}, { daily_limit_usd: "unknown" }]) {
    assert.equal(await formatQuota({ mode: "unrestricted", planName: "Pro", subscription }), "plan Pro");
  }
  const reset = String(Math.floor(Date.now() / 1000) + 90);
  const wallet = await formatQuota({
    mode: "unrestricted", balance: 40,
    rate_limits: [
      { window: "5h", used: 3, limit: 10, reset_at: "0" },
      { window: "7d", used: 6, limit: 50, reset_at: reset },
    ],
  });
  assert.equal(wallet, "balance $40 | 5h $3/$10 | 7d $6/$50 ⟳\u20091m");
  const plan = await formatQuota({
    subscription: { weekly_limit_usd: 10, weekly_usage_usd: 6, weekly_window_start: "0" },
  });
  assert.equal(plan, "W $6/$10");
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
    assert.equal(payload.systemMessage, "Q $20/$100 | 5h $2.1/$10 ⟳\u20092h54m | W $153/$480");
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
    assert.equal(payload.systemMessage, "W $0/$480");
  });
});

test("OpenRouter combines purchased funds, key limits and free requests even when one endpoint fails", async () => {
  let hasKey = true;
  await withServer((req, res) => {
    if (req.url === "/api/v1/credits") return res.end(JSON.stringify({ data: { total_credits: 20, total_usage: 3.5 } }));
    if (!hasKey) return res.writeHead(403).end("{}");
    res.end(JSON.stringify({ data: {
      usage: 2, limit: 10, limit_remaining: 8, free_model_daily_requests: { remaining: 38, limit: 50 },
    } }));
  }, async (baseUrl) => {
    const query = async () => (await runProvider({ baseUrl, preset: "openrouter" })).systemMessage;
    assert.match(await query(), /^balance \$16\.5 \| key \$2\/\$10 \| free D 12\/50 ⟳\u2009/);
    hasKey = false;
    assert.equal(await query(), "balance $16.5");
  });
});

test("New API reads an unlimited key's wallet and subscription separately and ignores stale token counters", async () => {
  const data = { unlimited_quota: true, remain_quota: -500000, used_quota: 2500000,
    total_quota: 0, user_quota: { total_available: 5000000, subscription_available: 1500000 } };
  await withServer((req, res) => res.end(JSON.stringify({ data })), async (baseUrl) => {
    const query = async () => (await runProvider({ baseUrl, preset: "new-api" })).systemMessage;
    assert.equal(await query(), "balance $10 | plan left $3 | used $5");
    data.user_quota = { subscription_available: 0 };
    assert.equal(await query(), "plan left $0 | used $5");
    delete data.user_quota;
    assert.equal(await query(), "unlimited | used $5");
  });
});

test("account credentials are scoped to one gateway, key and protocol, with private failures and key fallback", async () => {
  const calls = [];
  await withServer((req, res) => {
    calls.push([req.url, req.headers.authorization, req.headers["new-api-user"]]);
    if (req.url === "/api/v1/user/profile") return res.end(JSON.stringify({ data: { balance: 23 } }));
    if (req.url === "/api/user/self") {
      if (req.headers.authorization === "fixture-private") return res.end(JSON.stringify({ data: { quota: 3000000 } }));
      return res.writeHead(401).end(JSON.stringify({ message: req.headers.authorization }));
    }
    if (req.url === "/api/usage/token/") return res.end(JSON.stringify({ data: { remain_quota: 500000 } }));
    res.end(JSON.stringify({ mode: "quota_limited", quota: { used: 3, limit: 10 } }));
  }, async (baseUrl) => {
    const temp = mkdtempSync(join(tmpdir(), "agent-tools-gateway-"));
    const agentHome = join(temp, "agent");
    const account = { type: "new-api", baseUrl, token: { env: "TEST_PANEL_TOKEN" }, userId: 42, apiKey: "test-key" };
    const query = async (token) => (await runProvider({
      baseUrl: baseUrl + "/v1", agentHome, codexHome: join(temp, "codex"),
      config: { accounts: [{ ...account, apiKey: "other", token: "wrong" }, account], debug: true },
      env: { TEST_PANEL_TOKEN: token },
    })).systemMessage;
    assert.equal(await query("fixture-private"), "balance $6 | key left $1");
    assert.ok(calls.some(([path, auth, id]) => path === "/api/user/self" && auth === "fixture-private" && id === "42"));
    assert.equal(await query("fixture-rejected"), "balance $1");
    account.type = "sub2api";
    assert.equal(await query("fixture-jwt"), "balance $23 | Q $3/$10");
    assert.ok(calls.some(([path, auth]) => path === "/api/v1/user/profile" && auth === "Bearer fixture-jwt"));
    account.baseUrl += "/different";
    assert.equal(await query("wrong"), "Q $3/$10");
    assert.ok(calls.every(([, auth]) => !auth.includes("wrong")));
    const snapshot = readFileSync(join(agentHome, "cache/usage-snapshot.json"), "utf8");
    assert.equal(Object.keys(JSON.parse(snapshot).items).length, 4);
    for (const file of ["cache/usage-snapshot.json", "cache/usage-refresh-state.json", "logs/usage-debug.log"]) {
      assert.doesNotMatch(readFileSync(join(agentHome, file), "utf8"), /fixture-|test-key/);
    }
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
    assert.equal(payload.systemMessage, "balance $15 | used $5/$20 | ⟳\u20093d1h");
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
    assert.equal(payload.systemMessage, "used $5 | ⟳\u20090m");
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

test("JSONC balance routes use the exact gateway root, a same-origin path and a positive divisor", async () => {
  const seen = [];
  await withServer((req, res) => {
    seen.push([req.url, req.headers.authorization]);
    if (req.url === "/tenant/balance") return res.end(JSON.stringify({ data: { cents: "1230" } }));
    if (req.url === "/tenant/redirect") return res.writeHead(302, { location: "/wrong" }).end();
    res.end(JSON.stringify({ balance: 2 }));
  }, async (base) => {
    const route = { baseUrl: base + "/tenant", path: "/tenant/balance", field: "data.cents", scale: 100, currency: "CNY" };
    const config = { routes: [
      { ...route, path: "//example.org/wrong" }, { ...route, path: "/bad", scale: 0 },
      { ...route, path: "/tenant/redirect" }, route,
    ] };
    assert.equal((await runProvider({ baseUrl: base + "/tenant/v1", config })).systemMessage, "balance ¥12.3");
    assert.equal((await runProvider({ baseUrl: base + "/other/v1", config })).systemMessage, "balance $2");
    assert.deepEqual(seen, [["/tenant/redirect", "Bearer test-key"], ["/tenant/balance", "Bearer test-key"],
      ["/other/v1/usage?days=30", "Bearer test-key"]]);
  });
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
    writeFileSync(join(agentHome, "custom", "reject.mjs"), "export async function run() { throw null; }\n");

    const payload = await runProvider({
      baseUrl: `${base}/v1`,
      config: { routes: ["custom/broken.mjs", "custom/reject.mjs"] },
      codexHome,
      agentHome,
    });
    assert.equal(payload.systemMessage, "balance $15 | used $5/$20");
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
    assert.equal(payload.systemMessage, "balance $15 | used $5/$20");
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
    assert.equal(payload.systemMessage, "balance $15 | used $5/$20");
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
      assert.equal(payload.systemMessage, "balance $15 | used $5/$20");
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
    assert.equal(payload.systemMessage, "used $5");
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
    assert.equal(payload.systemMessage, "5h $2.1/$10 | D $8/$20 | Exp 08-31");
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
    assert.equal(first.systemMessage, "balance $15 | used $5/$20");
    assert.equal(second.systemMessage, "balance $15 | used $5/$20");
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
    assert.deepEqual(payload, { continue: true, systemMessage: "balance $15 | used $5/$20" });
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
    assert.equal(Object.values(snapshot.items)[0].text, "balance $15 | used $5/$20");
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
