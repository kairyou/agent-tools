// Ark and Model Studio query the cloud account, using their signed control-plane APIs.
import { createHash, createHmac, randomUUID } from "node:crypto";
import { DEFAULT_REQUEST_TIMEOUT_MS } from "./http.mjs";
import { cloudCredentials } from "./provider-config.mjs";
import { pickNumber } from "./format.mjs";
import { durationLabel, percentWindows } from "./plan-windows.mjs";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const hmac = (key, text) => createHmac("sha256", key).update(text).digest();

// Keep temporary tokens and signed request details out of relay debug logs and snapshots.
async function post(url, headers, body) {
  let response;
  try {
    response = await fetch(url.href, {
      method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    // Header validation errors can include the entire Authorization or session token.
    const reason = error?.name === "TimeoutError" ? "timed out" : "failed";
    throw new Error(`${url.host} request ${reason}`);
  }
  if (!response.ok) throw new Error(`${url.host} returned HTTP ${response.status}`);
  try {
    return await response.json();
  } catch {
    throw new Error(`${url.host} returned invalid JSON`);
  }
}

function canonicalPost(url, headers, digest) {
  const fields = { ...headers, host: url.host };
  const names = Object.keys(fields).sort();
  const signed = names.join(";");
  const lines = names.map((name) => `${name}:${fields[name]}\n`).join("");
  const request = ["POST", url.pathname, url.search.slice(1), lines, signed, digest].join("\n");
  return { signed, hash: sha256(request) };
}

function usedPercent(used, total) {
  if (used !== undefined && total > 0) return 100 * used / total;
}

function arkWindows(result, agentPlan) {
  const windows = [];
  const quotas = Array.isArray(result?.QuotaUsage) ? result.QuotaUsage : [];
  for (const [label, level, field] of [
    ["5h", "session", "AFPFiveHour"], ["7d", "weekly", "AFPWeekly"], ["M", "monthly", "AFPMonthly"],
  ]) {
    const bucket = agentPlan ? result?.[field] : quotas.find((q) => String(q?.Level).toLowerCase() === level);
    const used = pickNumber(bucket, ["Percent"]) ?? usedPercent(
      pickNumber(bucket, ["Used"]), pickNumber(bucket, ["Quota", "Total"])
    );
    if (used !== undefined) windows.push({ label, used, reset: bucket.ResetTime ?? bucket.ResetTimestamp });
  }
  return percentWindows(windows, result?.Tier);
}

export async function arkPlan({ region, agentPlan }) {
  const { accessKeyId, accessKeySecret, sessionToken } = cloudCredentials("ark");
  if (!accessKeyId || !accessKeySecret) {
    throw new Error("Ark requires VOLCENGINE_ACCESS_KEY and VOLCENGINE_SECRET_KEY or providerUsage.ark");
  }
  const action = agentPlan ? "GetAFPUsage" : "GetCodingPlanUsage";
  const url = new URL(`https://open.volcengineapi.com/?Action=${action}&Version=2024-01-01`);
  const time = new Date().toISOString().replace(/[-:]|\.\d{3}/g, "");
  const digest = sha256("{}");
  const headers = { "content-type": "application/json", "x-content-sha256": digest, "x-date": time };
  if (sessionToken) headers["x-security-token"] = sessionToken;
  const { signed, hash } = canonicalPost(url, headers, digest);
  const scope = [time.slice(0, 8), region, "ark", "request"];
  const key = scope.reduce((key, part) => hmac(key, part), accessKeySecret);
  const stamp = scope.join("/");
  const signature = hmac(key, ["HMAC-SHA256", time, stamp, hash].join("\n")).toString("hex");
  headers.authorization = `HMAC-SHA256 Credential=${accessKeyId}/${stamp}, SignedHeaders=${signed}, Signature=${signature}`;
  const response = await post(url, headers, "{}");
  if (response?.ResponseMetadata?.Error) throw new Error(`Ark ${action} failed`);
  return arkWindows(response?.Result, agentPlan);
}

async function bailianToken(region) {
  const { accessKeyId, accessKeySecret, sessionToken } = cloudCredentials("bailian");
  if (!accessKeyId || !accessKeySecret) {
    throw new Error("Bailian requires ALIBABA_CLOUD_ACCESS_KEY_ID and ALIBABA_CLOUD_ACCESS_KEY_SECRET or providerUsage.bailian");
  }
  const url = new URL(`https://modelstudio.${region}.aliyuncs.com/modelstudio/cli/generateAccessToken`);
  const digest = sha256("");
  const headers = {
    "content-type": "application/json",
    "x-acs-action": "GenerateCLIAccessToken",
    "x-acs-content-sha256": digest,
    "x-acs-date": new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    "x-acs-signature-nonce": randomUUID(),
    "x-acs-version": "2026-02-10",
  };
  if (sessionToken) headers["x-acs-security-token"] = sessionToken;
  const { signed, hash } = canonicalPost(url, headers, digest);
  const signature = hmac(accessKeySecret, `ACS3-HMAC-SHA256\n${hash}`).toString("hex");
  headers.authorization = `ACS3-HMAC-SHA256 Credential=${accessKeyId},SignedHeaders=${signed},Signature=${signature}`;
  const response = await post(url, headers, "");
  const token = response?.cliAccessToken;
  if (typeof token !== "string" || !token.trim()) throw new Error("Bailian GenerateCLIAccessToken failed");
  return token.trim();
}

function bailianCoding(data) {
  const instances = data?.codingPlanInstanceInfos;
  if (!Array.isArray(instances)) return "";
  const active = instances.find((item) => item?.status === "VALID");
  const quota = active?.codingPlanQuotaInfo;
  const windows = [];
  for (const [label, prefix] of [["5h", "per5Hour"], ["7d", "perWeek"], ["M", "perBillMonth"]]) {
    const used = usedPercent(pickNumber(quota, [prefix + "UsedQuota"]), pickNumber(quota, [prefix + "TotalQuota"]));
    if (used !== undefined) windows.push({ label, used, reset: quota[prefix + "QuotaNextRefreshTime"] });
  }
  return percentWindows(windows, active?.instanceType);
}

function bailianTokenWindows(data) {
  const windows = [];
  const hours = { Hour: 1, Day: 24, Week: 168, Month: 720 };
  for (const key of Object.keys(data ?? {})) {
    const match = /^per(\d+)(Hour|Day|Week|Month)Percentage$/.exec(key);
    const ratio = pickNumber(data, [key]);
    if (!match || ratio === undefined) continue;
    const minutes = Number(match[1]) * hours[match[2]] * 60;
    const reset = data[`per${match[1]}${match[2]}ResetTime`];
    windows.push({ minutes, label: durationLabel(minutes), used: ratio * 100, reset });
  }
  return percentWindows(windows.sort((a, b) => a.minutes - b.minutes), data?.planName);
}

export async function bailianPlan({ region, tokenPlan }) {
  const token = await bailianToken(region);
  const intl = region === "ap-southeast-1";
  const host = intl ? "bailian-singapore-cs.alibabacloud.com" : "bailian-cs.console.aliyun.com";
  const action = intl ? "IntlBroadScopeAspnGateway" : "BroadScopeAspnGateway";
  const api = tokenPlan ? "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage"
    : "zeldaEasy.broadscope-bailian.codingPlan.queryCodingPlanInstanceInfoV2";
  const url = new URL(`https://${host}/cli/api.json`);
  url.search = new URLSearchParams({ action, product: "sfm_bailian", api });
  const data = {
    cornerstoneParam: {
      protocol: "V2", console: "ONE_CONSOLE", productCode: "p_efm", switchUserType: 3, consoleSite: "BAILIAN_ALIYUN",
    },
  };
  if (!tokenPlan) data.queryCodingPlanInstanceInfoRequest = {
    commodityCode: intl ? "sfm_codingplan_public_intl" : "sfm_codingplan_public_cn", onlyLatestOne: true,
  };
  const params = JSON.stringify({ Api: api, V: "1.0", Data: data });
  const response = await post(url, {
    authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded",
  }, new URLSearchParams({ params, region }).toString());
  const payload = response?.data;
  const result = payload?.DataV2;
  if ([response, payload, result, result?.data].some((layer) => layer?.success === false)) {
    throw new Error("Bailian console rejected usage query");
  }
  const usage = result?.data?.data ?? result?.data ?? result;
  return tokenPlan ? bailianTokenWindows(usage) : bailianCoding(usage);
}
