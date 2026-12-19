# 自定义网关路由

[网关用量](../../README.zh-CN.md#网关用量) 的高级指南: 为内置 preset 覆盖不到的中转(比如 cookie 认证的网关)编写自己的用量探测, 无需修改包内代码.

Antigravity CLI 底栏用量从 `~/.gemini/config/config.json` 读取当前启用的 Enterprise Gateway, 包括 CC Switch 写入的网关.

## 内置查询

`providerUsage.preset` 默认为 `auto`, 按域名和路径选择接口. Agent Tools 渲染的额度百分比遵循 `quotaDisplay`.
Copilot CLI 使用原生订阅用量, 可在 `/statusline` 中切换 `quota`.

- Ollama Cloud 分开显示套餐消耗和另购余额.
- OpenCode Go 的 `/zen/go` 和 `/inference/go` 端点显示 5h, 7d 和月度额度.
- OpenRouter 按接口返回值显示账户余额, Key 限额和每日免费请求次数.
- New API 的无限额 Key 在网关允许查询账户额度时显示钱包余额和套餐余量.
- GLM Coding Plan 在 Key 未返回个人额度时自动查询团队项目. `open.bigmodel.cn` 的个人套餐可同时显示加油包余量.
- GLM/Z.AI 的 `/api/coding` 查询套餐, `/api/paas` 查询余额, 共用的 Anthropic 端点优先查询套餐.
- MiniMax 按模型查询套餐额度, 国内站的 `sk-api-` 密钥查询余额.
- Kimi Code 的 `/coding` 和 `/coding/v1` 查询套餐和加油包余额, Moonshot API 查询账户余额.
- StepFun 的 `/step_plan` 路径和小米 MiMo 的 `token-plan-*` 域名查询套餐额度, 普通 API 地址查询余额.
- Sub2API 在接口提供时显示套餐名称和计费倍率. 标准周窗口按起点加 7 天计算重置时间.

## 网关账户

要同时查看账户余额和 Key 用量, 在 `~/.agent-tools/config.jsonc` 中添加对应条目.
Sub2API 用登录 JWT, New API 用访问令牌和用户 ID, AiHubMix 用管理密钥.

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

`baseUrl` 填网关地址并保留路径前缀, 末尾的 `/v1` 可省略.
同一网关有多个账户时, 在各条目的 `apiKey` 中填写对应的模型密钥或 `{ "env": "..." }` 引用.

## 云账号凭据

在 `~/.agent-tools/config.jsonc` 中按需配置当前模型密钥所属账号. 两个字段均可直接填写或引用环境变量.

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

未配置对应服务商时, 自动读取以下环境变量.

- 阿里百炼 Coding Plan 和个人 Token Plan — `ALIBABA_CLOUD_ACCESS_KEY_ID` 和 `ALIBABA_CLOUD_ACCESS_KEY_SECRET`. RAM 用户需有 `modelstudio:GenerateCLIAccessToken` 和对应套餐的查询权限.
- 火山方舟 Coding Plan (`/api/coding`) 和 Agent Plan (`/api/plan`) — `VOLCENGINE_ACCESS_KEY` 和 `VOLCENGINE_SECRET_KEY`, 分别需要 `GetCodingPlanUsage` 和 `GetAFPUsage` 权限.
- 腾讯云 Token Plan 企业版 (`/plan`) — `TENCENTCLOUD_SECRET_ID` 和 `TENCENTCLOUD_SECRET_KEY`, 需要 `DescribeTokenPlanList` 和 `DescribeTokenPlan` 权限.

## 声明路由

余额接口返回 JSON 时, 可直接在 `providerUsage.routes` 中配置. 查询使用同源 GET 请求, 以模型密钥作为 Bearer 令牌.

```jsonc
{
  "providerUsage": {
    "routes": [
      { "baseUrl": "https://relay.example.com", "path": "/api/balance", "field": "data.cents", "scale": 100, "currency": "USD" }
    ]
  }
}
```

`field` 用点号分隔嵌套字段. 余额为该字段的值除以 `scale` (默认 `1`). `currency` 支持 `USD` (默认) 或 `CNY`.

编写路由模块, 并在 `providerUsage.routes` 里声明(相对 `~/.agent-tools` 解析). 声明的路由优先探测; `"preset"` 填路由 id 可直接选中.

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

## 路由模块 API

窗口限额用 `D $12/$180 | W $34/$500` (已用 / 上限), 钱包用 `balance $42 | today $3.5 | 30d $86`. 紧凑视图显示余额和今日消耗.

```js
// ~/.agent-tools/custom/my-gateway.mjs
export const meta = { id: "my-gateway" }; // 可选; id 默认取文件名

export async function run(context, { requestJson, agentConfig }) {
  // context: { baseUrl, key, providerName, provider, label }
  const { myGateway = {} } = await agentConfig(); // providerUsage 对象, 自定义键随意加

  const login = await fetch(`${context.baseUrl}/api/user/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: myGateway.username, password: myGateway.password }),
  });
  const session = await login.json();

  // requestJson 会解析 JSON, 并在非 2xx 响应时抛错; 需要时可在这里传入
  // authorization, cookie 等自定义认证 header.
  const me = await requestJson(`${context.baseUrl}/api/user/self`, {
    headers: { authorization: `Bearer ${session?.data?.accessToken}` },
  });
  return { text: `balance ¥${me?.data?.balance}` };
}
```

`text` 是自由字符串; 成功返回 `{ text }`, 抛错则回落到下一条路由. 开启 `providerUsage.debug` 后, 探测失败会记录到 `~/.agent-tools/logs/usage-debug.log`.
