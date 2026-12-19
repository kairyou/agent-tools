// Cloud plans query the account using signed control-plane APIs.
import { createHash, createHmac, randomUUID } from "node:crypto";
import { requestPrivateJson } from "./http.mjs";
import { cloudCredentials } from "./provider-config.mjs";
import { formatCredits, pickNumber, planName } from "./format.mjs";
import { countdown, durationLabel, percentWindows } from "./plan-windows.mjs";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const hmac = (key, text) => createHmac("sha256", key).update(text).digest();

function post(url, headers, body) {
  return requestPrivateJson(url, { headers, body });
}

function canonicalPost(url, headers, digest) {
  const fields = { ...headers, host: url.host };
  const names = Object.keys(fields).sort();
  const signed = names.join(";");
  const lines = names.map((name) => `${name}:${fields[name]}\n`).join("");
  const request = ["POST", url.pathname, url.search.slice(1), lines, signed, digest].join("\n");
  return { signed, hash: sha256(request) };
}

async function tencentRequest(credentials, region, action, params) {
  const { accessKeyId, accessKeySecret, sessionToken } = credentials;
  const url = new URL("https://tokenhub.tencentcloudapi.com/");
  const body = JSON.stringify(params);
  const timestamp = Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const headers = { "content-type": "application/json; charset=utf-8", "x-tc-action": action.toLowerCase() };
  const { signed, hash } = canonicalPost(url, headers, sha256(body));
  const scope = [date, "tokenhub", "tc3_request"];
  const key = scope.reduce((key, part) => hmac(key, part), `TC3${accessKeySecret}`);
  const stamp = scope.join("/");
  const signature = hmac(key, ["TC3-HMAC-SHA256", timestamp, stamp, hash].join("\n")).toString("hex");
  headers.authorization = `TC3-HMAC-SHA256 Credential=${accessKeyId}/${stamp}, SignedHeaders=${signed}, Signature=${signature}`;
  headers["x-tc-action"] = action;
  headers["x-tc-region"] = region;
  headers["x-tc-timestamp"] = String(timestamp);
  headers["x-tc-version"] = "2026-03-22";
  if (sessionToken) headers["x-tc-token"] = sessionToken;
  const reply = await post(url, headers, body);
  if (!reply?.Response || reply.Response.Error) throw new Error(`Tencent Cloud ${action} failed`);
  return reply.Response;
}

function tencentReset(plan, pack) {
  const end = plan.TokenSummary?.CycleEndTime;
  if (end) return end;
  const start = new Date(pack.StartTime);
  if (!Number.isFinite(start.getTime()) || (pack.CycleUnit && pack.CycleUnit !== "month")) return;
  const now = new Date();
  const elapsed = (now.getUTCFullYear() - start.getUTCFullYear()) * 12 + now.getUTCMonth() - start.getUTCMonth();
  const cycle = Math.max(1, elapsed, Number(pack.CurrentCycle) || 0);
  function boundary(months) {
    // Clamp Jan 29-31 to February's last day without shifting later renewals.
    const date = new Date(start);
    date.setUTCMonth(start.getUTCMonth() + months + 1, 0);
    date.setUTCDate(Math.min(start.getUTCDate(), date.getUTCDate()));
    return date.getTime();
  }
  let reset = boundary(cycle);
  if (reset <= now) reset = boundary(cycle + 1);
  const expiry = Date.parse(pack.ExpireTime);
  return expiry < reset ? expiry : reset;
}

export async function tencentPlan({ region }) {
  const credentials = cloudCredentials("tencent");
  if (!credentials.accessKeyId || !credentials.accessKeySecret) {
    throw new Error("Tencent Cloud requires TENCENTCLOUD_SECRET_ID and TENCENTCLOUD_SECRET_KEY or providerUsage.tencent");
  }
  const teams = [];
  let offset = 0;
  while (true) {
    const list = await tencentRequest(credentials, region, "DescribeTokenPlanList", { Offset: offset, Limit: 100 });
    const page = list.TokenPlanSet;
    if (!Array.isArray(page) || !page.length) break;
    teams.push(...page.filter((team) => team?.TeamId));
    offset += page.length;
    if (!(offset < list.TotalCount)) break;
  }
  const readings = await Promise.all(teams.map(async (team) => {
    const detail = await tencentRequest(credentials, region, "DescribeTokenPlan", { TeamId: team.TeamId }).catch(() => null);
    const plan = { ...team, ...detail };
    const pack = { ...team.PackageInfo, ...detail?.PackageInfo };
    const used = pickNumber(pack, ["TotalUsed"]);
    const cycle = pickNumber(pack, ["CycleQuota"]);
    const limit = cycle > 0 ? cycle : pickNumber(pack, ["TotalQuota"]);
    if (used === undefined || !(limit > 0)) return "";
    const label = teams.length > 1 ? `${planName(team.Name) || planName(team.TeamId)} ` : "";
    const unit = plan.ProductType === "enterprise-auto" ? "tokens" : "credits";
    const status = planName(plan.Status);
    const suffix = status && status.toLowerCase() !== "enable" ? ` (${status})` : "";
    return `${label}${unit} ${formatCredits(used)}/${formatCredits(limit)}${countdown(tencentReset(plan, pack))}${suffix}`;
  }));
  return readings.filter(Boolean).join(" | ");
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
