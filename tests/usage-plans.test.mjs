import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "agent-tools-plans-"));
process.env.AGENT_TOOLS_HOME = home;
delete process.env.PROVIDER_USAGE_PRESET;
writeFileSync(join(home, "config.jsonc"), JSON.stringify({ providerUsage: { quotaDisplay: "left" } }));
const { orderedUsageRoutes } = await import("../capabilities/usage/lib/routes.mjs");
const { usageAccountCacheKey } = await import("../capabilities/usage/lib/cache-policy.mjs");

async function query(baseUrl, key = "model-key") {
  const context = { baseUrl, key };
  const [route] = await orderedUsageRoutes(context);
  return (await route.run(context)).text;
}

test("GLM uses raw authorization for plan quotas and Bearer for pay-as-you-go balances", async (t) => {
  const reset = Date.now() + 90_000;
  let response = { success: true, data: { level: "Pro", limits: [
    { type: "TIME_LIMIT", unit: 5, percentage: 0 },
    { type: "TOKENS_LIMIT", unit: 3, percentage: 33, nextResetTime: reset },
    { type: "TOKENS_LIMIT", unit: 6, percentage: "50" },
    { type: "TOKENS_LIMIT", unit: 3 },
  ] } };
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(response));
  assert.equal(await query("https://open.bigmodel.cn/api/coding/paas/v4"),
    "5h 67% ⟳\u20091m / 7d 50% / MCP M 100% left | plan Pro");
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, "https://open.bigmodel.cn/api/monitor/usage/quota/limit");
  assert.equal(options.headers.authorization, "model-key");
  response.success = false;
  await assert.rejects(query("https://api.z.ai/api/anthropic"), /no balance or quota/);
  response = { success: true, data: { availableBalance: "2.5" } };
  assert.equal(await query("https://api.z.ai/api/paas/v4"), "balance $2.5");
  assert.equal(fetch.mock.calls.at(-1).arguments[1].headers.authorization, "Bearer model-key");
  const baseUrl = "https://api.z.ai/api/anthropic";
  const { rememberUsageRoute } = await import("../capabilities/usage/lib/cache.mjs");
  await rememberUsageRoute({ baseUrl }, { id: "glm" }, { source: "glm" });
  const routes = await orderedUsageRoutes({ baseUrl });
  assert.deepEqual(routes.map((r) => r.id), ["glm-plan", "glm"]);
});

test("MiniMax separates model buckets, skips unlimited windows and honors exhausted status", async (t) => {
  let response = { base_resp: { status_code: 0 }, model_remains: [
    { model_name: "video", current_interval_status: 2, current_interval_remaining_percent: 90 },
    { model_name: "general", start_time: 1700000000, end_time: 1700018000,
      current_interval_remaining_percent: "72.2", current_weekly_remaining_percent: 12 },
    { model_name: "music", current_interval_status: 3, current_interval_remaining_percent: 100 },
  ] };
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(response));
  assert.equal(await query("https://api.minimax.io/anthropic"), "5h 72.2% / 7d 12% left | video Session 0% left");
  assert.equal(fetch.mock.calls[0].arguments[0], "https://api.minimax.io/v1/token_plan/remains");
  response.base_resp.status_code = 1004;
  await assert.rejects(query("https://api.minimaxi.com/v1"), /no balance or quota/);
  response = { base_resp: { status_code: 0 }, available_amount: 0 };
  assert.equal(await query("https://api.minimax.cn/v1", "sk-api-example"), "balance ¥0.0");
  assert.equal(fetch.mock.calls.at(-1).arguments[0], "https://api.minimax.cn/account/query_balance");
});

test("Kimi combines counts and ratios without repeating weekly and monthly windows", async (t) => {
  const response = {
    usage: { limit: "100", used: "25" },
    limits: [{ window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
      detail: { limit: 100, remaining: 56, resetTime: new Date(Date.now() + 90_000).toISOString() } }],
    usages: { limit_5h: { used_ratio: 0.4372 }, limitMonthCode: { usedRatio: 0.1 }, limitMonthTotal: { usedRatio: "0.3" } },
    boosterWallet: { balance: { type: "BOOSTER", amount: 1000000000, amountLeft: 350000000 }, monthlyUsed: { currency: "CNY" } },
  };
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(response));
  assert.equal(await query("https://api.kimi.com/coding"), "5h 56.3% ⟳\u20091m / 7d 75% / M 70% left | extra ¥3.5");
  assert.equal(fetch.mock.calls[0].arguments[0], "https://api.kimi.com/coding/v1/usages");
  delete response.usages;
  delete response.boosterWallet;
  assert.equal(await query("https://api.kimi.ai/coding/v1"), "5h 56% ⟳\u20091m / 7d 75% left");
  fetch.mock.mockImplementation(async () => Response.json({}, { status: 401 }));
  await assert.rejects(query("https://api.kimi.ai/coding/v1"), /401/);
});

test("Ark signs the regional action, scopes snapshots to the cloud account and handles both plans", async (t) => {
  process.env.VOLCENGINE_ACCESS_KEY = "AKLTexample";
  process.env.VOLCENGINE_SECRET_KEY = "c2VjcmV0LWV4YW1wbGU=";
  delete process.env.VOLCENGINE_SESSION_TOKEN;
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-09T08:30:15Z") });
  const baseUrl = "https://ark.cn-beijing.volces.com/api/coding/v3";
  const context = { baseUrl, key: "model-key" };
  const before = usageAccountCacheKey(context);
  let Result = { QuotaUsage: [
    { Level: "weekly", Percent: "25" }, { Level: "session", Percent: 0, ResetTimestamp: (Date.now() + 90000) / 1000 },
  ] };
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ Result }));
  assert.equal(await query(baseUrl), "5h 100% ⟳\u20091m / 7d 75% left");
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, "https://open.volcengineapi.com/?Action=GetCodingPlanUsage&Version=2024-01-01");
  assert.equal(options.body, "{}");
  // Volcengine SDK fixture from Magpie's TestVolcSignMatchesSDK.
  assert.match(options.headers.authorization, /Signature=deb80c0cd8bd77768ca40f6d47c7204621c0994428f6ab77e23b76e15dc4c047$/);
  Result = { Tier: "Pro", AFPFiveHour: { Used: 1, Quota: 4 }, AFPMonthly: { Percent: "10" } };
  assert.equal(await query("https://ark.cn-shanghai.volces.com/api/plan/v3"), "5h 75% / M 90% left | plan Pro");
  assert.match(fetch.mock.calls.at(-1).arguments[0], /Action=GetAFPUsage/);
  process.env.VOLCENGINE_ACCESS_KEY = "different";
  assert.notEqual(usageAccountCacheKey(context), before);
  delete process.env.VOLCENGINE_SECRET_KEY;
  await assert.rejects(query(baseUrl), /requires VOLCENGINE/);
  assert.equal(fetch.mock.callCount(), 2);
});

test("Bailian exchanges signed credentials for a temporary console token in the selected region", async (t) => {
  process.env.ALIBABA_CLOUD_ACCESS_KEY_ID = "example-id";
  process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET = "example-secret";
  delete process.env.ALIBABA_CLOUD_SECURITY_TOKEN;
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.redirect, "error");
    assert.equal(options.method, "POST");
    assert.doesNotMatch(JSON.stringify(options), /model-key|example-secret/);
    if (url.includes("generateAccessToken")) {
      assert.match(options.headers.authorization, /^ACS3-HMAC-SHA256 Credential=example-id,.*Signature=[0-9a-f]{64}$/);
      return Response.json({ cliAccessToken: "temporary" });
    }
    assert.equal(options.headers.authorization, "Bearer temporary");
    const form = new URLSearchParams(options.body);
    const { Api, Data } = JSON.parse(form.get("params"));
    assert.equal(Api, new URL(url).searchParams.get("api"));
    if (form.get("region") === "ap-southeast-1") {
      assert.match(url, /^https:\/\/bailian-singapore-cs\.alibabacloud\.com\/cli\/api.json/);
      assert.match(Api, /tokenplan\/personal/);
      const data = { per1MonthPercentage: 0.1, per5HourPercentage: "0.2", per1WeekPercentage: 0, per1DayPercentage: null };
      return Response.json({ data: { DataV2: { data: { data } } } });
    }
    assert.equal(Data.queryCodingPlanInstanceInfoRequest.commodityCode, "sfm_codingplan_public_cn");
    const codingPlanQuotaInfo = { perWeekTotalQuota: 10, perWeekUsedQuota: 3, per5HourTotalQuota: 0 };
    const codingPlanInstanceInfos = [{ status: "EXPIRED" }, { status: "VALID", instanceType: "Lite", codingPlanQuotaInfo }];
    return Response.json({ data: { DataV2: { data: { codingPlanInstanceInfos } } } });
  });
  assert.equal(await query("https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic"),
    "5h 80% / 7d 100% / M 90% left");
  assert.equal(await query("https://coding.dashscope.aliyuncs.com/v1"), "7d 70% left | plan Lite");
  assert.equal(fetch.mock.callCount(), 4);
  delete process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
  await assert.rejects(query("https://coding-intl.dashscope.aliyuncs.com/v1"), /requires ALIBABA/);
  assert.equal(fetch.mock.callCount(), 4);
});

test("bundled CLI honors configured cloud accounts and isolates incomplete credentials from snapshots", () => {
  const root = mkdtempSync(join(tmpdir(), "agent-tools-cloud-account-"));
  const cli = fileURLToPath(new URL("../dist/usage/cli.mjs", import.meta.url));
  const mock = `
    globalThis.fetch = async (url, { headers }) => {
      // Match fetch's header validation, which can echo invalid values in its error.
      const auth = new Headers(headers).get("authorization");
      if (headers["x-security-token"] || headers["x-acs-security-token"]) throw new Error("unrelated token");
      if (auth.startsWith("HMAC-SHA256 Credential=fixture-ark/")) {
        return Response.json({ Result: { QuotaUsage: [{ Level: "weekly", Percent: 25 }] } });
      }
      if (auth.startsWith("ACS3-HMAC-SHA256 Credential=fixture-bailian,")) {
        return Response.json({ cliAccessToken: "fixture-temporary" });
      }
      if (auth === "Bearer fixture-temporary") {
        return Response.json({ data: { DataV2: { per1MonthPercentage: 0.2 } } });
      }
      return Response.json({ Result: { QuotaUsage: [{ Level: "weekly", Percent: 99 }] } });
    };
  `;
  const preload = `data:text/javascript,${encodeURIComponent(mock)}`;
  const ark = "https://ark.cn-beijing.volces.com/api/coding/v3";
  const bailian = "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1";
  const providerUsage = {
    ark: { accessKeyId: { env: "TEST_ARK_ID" }, accessKeySecret: "fixture-ark-secret" },
    bailian: { accessKeyId: "fixture-bailian", accessKeySecret: { env: "TEST_BAILIAN_SECRET" } },
  };
  writeFileSync(join(root, "config.jsonc"), `{ // cloud credentials\n"providerUsage": ${JSON.stringify(providerUsage)}, }`);
  function run(baseUrl, overrides = {}) {
    return execFileSync(process.execPath, ["--import", preload, cli, "--agent", "codex"], {
      encoding: "utf8",
      env: {
        ...process.env, AGENT_TOOLS_HOME: root, CODEX_HOME: root, PROVIDER_USAGE_DEBUG: "1",
        PROVIDER_USAGE_BASE_URL: baseUrl, PROVIDER_USAGE_API_KEY: "fixture-model-key",
        VOLCENGINE_ACCESS_KEY: "other-ark", VOLCENGINE_SECRET_KEY: "other-secret", VOLCENGINE_SESSION_TOKEN: "other-token",
        ALIBABA_CLOUD_ACCESS_KEY_ID: "other-bailian", ALIBABA_CLOUD_ACCESS_KEY_SECRET: "other-secret",
        ALIBABA_CLOUD_SECURITY_TOKEN: "other-token", TEST_ARK_ID: "fixture-ark", TEST_BAILIAN_SECRET: "fixture-secret",
        ...overrides,
      },
    }).trim();
  }
  assert.equal(run(ark), "7d 25%");
  assert.equal(run(bailian), "M 20%");
  assert.equal(run(ark, { TEST_ARK_ID: "" }), "");
  assert.equal(run(ark, { TEST_ARK_ID: "fixture-invalid\nheader" }), "");
  assert.equal(run(bailian, { TEST_BAILIAN_SECRET: "" }), "");
  for (const file of ["cache/usage-snapshot.json", "cache/usage-refresh-state.json", "logs/usage-debug.log"]) {
    assert.doesNotMatch(readFileSync(join(root, file), "utf8"), /fixture-|other-token|other-secret/);
  }
});

test("plan routing excludes lookalikes and ordinary inference endpoints", async () => {
  for (const baseUrl of [
    "https://api.kimi.com/coding-other", "https://api.kimi.ai/v1", "https://api.z.ai.example.com/api/coding",
    "https://ark.cn-beijing.volces.com/api/v3", "https://ark.cn-beijing.volces.com/api/plan-b",
    "https://coding.dashscope.aliyuncs.com.example.org/v1", "https://dashscope.aliyuncs.com/compatible-mode/v1",
  ]) {
    assert.equal((await orderedUsageRoutes({ baseUrl }))[0].id, "v1-usage", baseUrl);
  }
});
