import { formatMoney, formatNewApiQuota, pickNumber } from "./format.mjs";
import { requestPrivateJson } from "./http.mjs";

export const accountRoutes = { sub2api: "v1-usage", "new-api": "newapi-token", aihubmix: "aihubmix" };

async function accountBalance({ root, type, token, userId }) {
  const sub2api = type === "sub2api";
  const url = new URL(root + (sub2api ? "/api/v1/user/profile" : "/api/user/self"));
  const authorization = sub2api && !/^Bearer /i.test(token) ? `Bearer ${token}` : token;
  const headers = { authorization, accept: "application/json" };
  if (type === "new-api") headers["New-Api-User"] = userId;
  const reply = await requestPrivateJson(url, { headers });
  if (reply?.success === false) return;
  const value = pickNumber(reply?.data, [sub2api ? "balance" : "quota"]);
  if (value === undefined) return;
  if (type === "new-api") return formatNewApiQuota(value);
  return formatMoney(sub2api ? value : value / 500000);
}

// A panel credential is bound to one configured service root. Never put it
// in a route context, which can also be passed to user-defined modules.
export function withAccountBalance(route, account) {
  return {
    ...route,
    async run(context) {
      const [key, panel] = await Promise.allSettled([route.run(context), accountBalance(account)]);
      const balance = panel.status === "fulfilled" && panel.value;
      if (key.status === "rejected") {
        if (!balance) throw key.reason;
        return {
          updatedAt: new Date().toISOString(), baseUrl: context.baseUrl, provider: context.providerName,
          source: route.id, text: `balance ${balance}`,
        };
      }
      const result = key.value;
      if (!balance) return result;
      const parts = result.text.split(" | ");
      const reportedAccount = account.type === "sub2api" || result.raw?.unlimited;
      if (parts[0].startsWith("balance ")) {
        if (reportedAccount) parts.shift();
        else parts[0] = parts[0].replace(/^balance /, "key left ");
      }
      return { ...result, text: [`balance ${balance}`, ...parts].join(" | ") };
    },
  };
}
