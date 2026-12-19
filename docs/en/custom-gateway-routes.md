# Custom gateway routes

Advanced guide for [provider usage](../../README.md#provider-usage): write your own
usage probe for relays the built-in presets cannot reach (e.g. cookie-authenticated
gateways) without modifying package code.

The Antigravity CLI usage footer reads the active Enterprise Gateway from
`~/.gemini/config/config.json`, including gateways configured by CC Switch.

## Built-in queries

`providerUsage.preset` defaults to `auto`. Usage selects the query by host and path. `quotaDisplay` controls percentages rendered by Agent Tools.
Copilot CLI uses its native plan display. Toggle `quota` in `/statusline`.

- Ollama Cloud shows included spend and purchased credits separately.
- OpenCode Go shows 5h, 7d and monthly limits for `/zen/go` and `/inference/go` endpoints.
- OpenRouter shows account credits, key limits and the daily free request count when available.
- Unlimited New API keys can show wallet and subscription balances if the relay allows account queries.
- GLM Coding Plan checks team projects when the key returns no personal quota. Personal plans on `open.bigmodel.cn` also show booster credits when available.
- GLM/Z.AI queries the plan on `/api/coding` and the balance on `/api/paas`. The shared Anthropic endpoint tries the plan first.
- MiniMax queries plan limits by model. Chinese `sk-api-` keys select the account balance.
- Kimi Code uses `/coding` or `/coding/v1` for plan limits and extra credits. Moonshot API keys select the account balance.
- StepFun's `/step_plan` path and Xiaomi MiMo's `token-plan-*` hosts select plan quotas. Regular API hosts and paths select balances.
- Sub2API shows the plan name and billing multiplier when available. Its weekly window resets seven days after the reported start.

## Gateway accounts

To see the account balance alongside key usage, add the matching entry to `~/.agent-tools/config.jsonc`.
Use a Sub2API login JWT, a New API access token and user ID, or an AiHubMix management key.

```jsonc
{
  "providerUsage": {
    "accounts": [
      { "type": "sub2api", "baseUrl": "https://relay.example.com", "token": { "env": "RELAY_JWT" } },
      { "type": "new-api", "baseUrl": "https://new.example.com", "userId": 42, "token": "your-access-token" },
      { "type": "aihubmix", "baseUrl": "https://aihubmix.com", "token": { "env": "AIHUBMIX_MANAGEMENT_KEY" } }
    ]
  }
}
```

Match the gateway URL including any path prefix. A trailing `/v1` is optional.
For multiple accounts on one gateway, set `apiKey` on each entry to the corresponding model key or an `{ "env": "..." }` reference.

## Cloud credentials

In `~/.agent-tools/config.jsonc`, configure the account that owns the model key. Both fields accept a string or an environment variable reference.

```jsonc
{
  "providerUsage": {
    "bailian": {
      "accessKeyId": "your-access-key-id",
      "accessKeySecret": "your-access-key-secret"
    },
    "ark": {
      "accessKeyId": "your-access-key-id",
      "accessKeySecret": { "env": "MY_ARK_SECRET" }
    },
    "tencent": {
      "accessKeyId": "your-secret-id",
      "accessKeySecret": { "env": "MY_TENCENT_SECRET" }
    }
  }
}
```

If you omit a provider, usage reads its standard environment variables.

- Bailian Coding Plan and personal Token Plan — `ALIBABA_CLOUD_ACCESS_KEY_ID` and `ALIBABA_CLOUD_ACCESS_KEY_SECRET`. RAM users need `modelstudio:GenerateCLIAccessToken` and access to the plan.
- Volcengine Ark Coding Plan (`/api/coding`) and Agent Plan (`/api/plan`) — `VOLCENGINE_ACCESS_KEY` and `VOLCENGINE_SECRET_KEY` with permission for `GetCodingPlanUsage` or `GetAFPUsage`, respectively.
- Tencent Cloud Token Plan Enterprise (`/plan`) — `TENCENTCLOUD_SECRET_ID` and `TENCENTCLOUD_SECRET_KEY` with `DescribeTokenPlanList` and `DescribeTokenPlan` permissions.

## Declare a route

For a JSON balance endpoint, add an entry to `providerUsage.routes`. The request uses GET and the model key as a Bearer token on the same origin.

```jsonc
{
  "providerUsage": {
    "routes": [
      { "baseUrl": "https://relay.example.com", "path": "/api/balance", "field": "data.cents", "scale": 100, "currency": "USD" }
    ]
  }
}
```

`field` selects a number by dotted path. The displayed amount is divided by `scale` (default `1`). `currency` accepts `USD` (default) or `CNY`.

Write a route module and list it in `providerUsage.routes` (paths resolve against
`~/.agent-tools`). Declared routes are probed first; setting `"preset"` to a route
id selects it directly.

```jsonc
{
  "providerUsage": {
    "routes": [
      "custom/my-gateway.mjs",
      "custom/another-gateway.mjs"
    ],
    "myGateway": { "username": "me", "password": "..." }
  }
}
```

## Route module API

Use `D $12/$180 | W $34/$500` for used amounts and limits. For wallets, use
`balance $42 | today $3.5 | 30d $86`. Compact views show the balance and today's spend.

```js
// ~/.agent-tools/custom/my-gateway.mjs
export const meta = { id: "my-gateway" }; // optional; id defaults to the file name

export async function run(context, { requestJson, agentConfig }) {
  // context: { baseUrl, key, providerName, provider, label }
  const { myGateway = {} } = await agentConfig(); // the providerUsage object; custom keys welcome

  const login = await fetch(`${context.baseUrl}/api/user/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: myGateway.username, password: myGateway.password }),
  });
  const session = await login.json();

  // requestJson parses JSON and throws on non-2xx responses; pass custom
  // authorization or cookie headers here when needed.
  const me = await requestJson(`${context.baseUrl}/api/user/self`, {
    headers: { authorization: `Bearer ${session?.data?.accessToken}` },
  });
  return { text: `balance ¥${me?.data?.balance}` };
}
```

`text` is a free-form string; return `{ text }` on success, throw to fall through
to the next route. Enable `providerUsage.debug` to log probe failures to
`~/.agent-tools/logs/usage-debug.log`.
