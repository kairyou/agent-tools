// Pure URL helpers for gateway base URLs and route cache keys.

export function isOfficialBaseUrl(baseUrl) {
  if (!baseUrl) return true;
  const clean = baseUrl.replace(/\/+$/, "");
  return [
    "https://api.openai.com",
    "https://api.openai.com/v1",
    "https://api.anthropic.com",
    "https://api.anthropic.com/v1",
  ].includes(clean);
}

const BAILIAN_REGIONS = new Map([
  ["coding.dashscope.aliyuncs.com", "cn-beijing"],
  ["coding-intl.dashscope.aliyuncs.com", "ap-southeast-1"],
  ["token-plan.cn-beijing.maas.aliyuncs.com", "cn-beijing"],
  ["token-plan.ap-southeast-1.maas.aliyuncs.com", "ap-southeast-1"],
]);

export function isOpenCodeGo(url) {
  return url.origin === "https://opencode.ai" && /^\/(?:zen|inference)\/go(?:\/|$)/.test(url.pathname);
}

// Cloud APIs report the account signing the request, independent of the inference key.
export function cloudPlanFor(baseUrl) {
  if (!URL.canParse(baseUrl)) return;
  const url = new URL(baseUrl);
  if (url.protocol !== "https:" || url.port) return;
  if (/^\/plan(?:\/|$)/.test(url.pathname)) {
    if (url.hostname === "tokenhub.tencentmaas.com") return { id: "tencent", region: "ap-guangzhou" };
    if (url.hostname === "tokenhub-intl.tencentmaas.com") return { id: "tencent", region: "ap-singapore" };
  }
  const region = BAILIAN_REGIONS.get(url.hostname);
  if (region) return {
    id: "bailian", region, tokenPlan: url.hostname.startsWith("token-plan."),
  };
  const ark = /^ark\.([a-z0-9-]+)\.volces\.com$/.exec(url.hostname);
  const path = /^\/api\/(coding|plan)(?:\/|$)/.exec(url.pathname);
  if (ark && path) return {
    id: "ark", region: ark[1], agentPlan: path[1] === "plan",
  };
}

export function cleanBaseUrl(baseUrl) {
  return String(baseUrl || "").replace(/\/+$/, "");
}

export function serviceRoot(baseUrl) {
  const clean = cleanBaseUrl(baseUrl);
  return clean.endsWith("/v1") ? clean.slice(0, -3) : clean;
}

export function usageRouteCacheKey(baseUrl) {
  try {
    const url = new URL(cleanBaseUrl(baseUrl));
    url.hash = "";
    url.search = "";
    url.pathname = url.pathname
      .replace(/\/+$/, "")
      .replace(/\/api\/v1$/i, "")
      .replace(/\/v1$/i, "");
    return url.toString().replace(/\/$/, "");
  } catch {
    return serviceRoot(baseUrl);
  }
}

export function joinUrl(baseUrl, path) {
  return `${cleanBaseUrl(baseUrl)}${path.startsWith("/") ? path : `/${path}`}`;
}

export function hostIncludes(baseUrl, value) {
  try {
    return new URL(baseUrl).hostname.toLowerCase().includes(value);
  } catch {
    return false;
  }
}
