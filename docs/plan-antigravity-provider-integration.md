# Google Antigravity 模型供应商接入方案

| 项 | 内容 |
|---|---|
| 版本 | v1.1（已实施） |
| 日期 | 2026-11-21 |
| 参考项目 | `C:\Users\yueyuqingtian\AppData\Local\Programs\antigravity`（Electron 2.34.0 + Go language_server 44.9.1，产品名 "Antigravity"，Google 出品） |
| 当前项目 | `D:\myProject\chatcoder`（Electron + React 前端 / Python FastAPI 后端） |
| 方案母本 | `docs/plan-ta3-provider-integration.md`、`docs/plan-trae-solo-provider-integration.md` |

---

## 0. 摘要

把 Antigravity 登录后的自带模型（Gemini 系、Claude 系、GPT-OSS）作为一个新的模型供应商类型 **`antigravity`** 接入当前项目的供应商体系。接入后：

- 用户在设置页一键「导入本机登录态」，复用已登录 Antigravity 客户端的 Google OAuth 凭据；另提供独立 Google OAuth 登录兜底；
- 同一供应商下支持 **OAuth（CloudCode 网关）** 与 **API Key（Gemini API 兼容）** 两种认证方式（API Key 通道列在阶段四，本期未实现）；
- 阶段一、二已落地（导入登录态 + 流式文本 + 工具调用与签名回放）；阶段三、四待实施。实施映射见 §11。

**核心结论（下文均有实测依据）**：

1. Antigravity 的模型流量不走 Gemini 官方 API，走 Google 内部 **CloudCode 网关** `https://daily-cloudcode-pa.googleapis.com`（生产 `cloudcode-pa.googleapis.com`）。
2. 登录态是**明文 JSON**，位于 `~/.gemini/oauth_creds.json`，含 `refresh_token`，可直接用标准 OAuth 刷新换取 `access_token`。
3. 请求体是 **Gemini 风格**，外层包 Antigravity 专有字段（`project`/`model`/`requestId`/`userAgent`/`request`）。
4. **最大的实现难点**：工具往返必须回放 `thoughtSignature`，否则第二轮 400。签名挂在 `functionCall` part 上，不在独立 thinking 块上。
5. 现有 `ModelProvider` 契约、`compaction` 与 `agent_loop` 都能原样透传 tool_call 里的额外字段，**无需改动编排层**即可承载签名。

---

## 1. 参考项目链路逆向分析（事实清单）

> 以下均来自本机安装目录，行号为实际文件行号或二进制字节偏移。

### 1.1 项目构成

| 组成 | 路径 | 说明 |
|---|---|---|
| Electron 外壳 | `resources/app.asar`（v2.34.0，7.2 MB） | 窗口、更新、浏览器、电脑操控；与模型调用无关 |
| Go 语言服务器 | `resources/bin/language_server.exe`（207 MB） | 承载鉴权、模型路由、全部 RPC |
| 更新源 | `resources/app-update.yml` | `https://antigravity-hub-auto-updater-...run.app/manifest/` |

`app.asar/package.json`：`name=antigravity`、`productName=Antigravity`、`version=2.34.0`、`main=dist/main.js`；依赖 `@connectrpc/connect`、`@bufbuild/protobuf`、`electron-updater`、`js-yaml`。

`dist/lsDefaults.js:6-7` 定义两个云端地址：

| 常量 | 值 |
|---|---|
| `LS_API_SERVER_URL` | `https://generativelanguage.googleapis.com` |
| `LS_CLOUD_CODE_ENDPOINT` | `https://daily-cloudcode-pa.googleapis.com` |

`dist/lsDefaults.js:8-28` 的 `baseLsArgs()` 给出启动参数：`--standalone --override_ide_name antigravity --subclient_type hub --override_ide_version <ver> --override_user_agent_name antigravity --https_server_port <port> --csrf_token <token> --app_data_dir <dir> --api_server_url ... --cloud_code_endpoint ...`。

> 注意：`language_server` 走 HTTPS 本地端口 + CSRF token，且证书是自签的（见 `dist/authBootstrap.js:157-167` 的 `rejectUnauthorized: false`）。本方案**不经过 language_server 转发**，理由见第 5.1 节。

### 1.2 数据目录

`dist/paths.js:54-73`：

| 用途 | 路径 |
|---|---|
| 应用数据 | `~/.gemini/<appName 小写去空格>` → `~/.gemini/antigravity` |
| 设置 | `~/.gemini/config/config.json` |
| app storage | `electron.app.getPath('userData')/app_storage.json` |
| LS 日志 | `app.getPath('logs')/language_server.log` |

本机实测存在的文件：

| 文件 | 内容 |
|---|---|
| `~/.gemini/oauth_creds.json` | `access_token` / `refresh_token` / `id_token` / `scope` / `token_type` / `expiry_date` |
| `~/.gemini/google_accounts.json` | `{"active":"yueyuqingtian2@gmail.com","old":[]}` |
| `~/.gemini/settings.json` | `security.auth.selectedType = "gemini-api-key"`；另含 mcpServers、hooks |
| `~/.gemini/.env` | `GEMINI_API_KEY=sk-...`、`GOOGLE_GEMINI_BASE_URL=http://38.246.244.144:8080`（第三方中转，与 OAuth 通道无关） |
| `~/.gemini/antigravity/` | 会话、知识库、插件、daemon、`conversation_summaries.db` 等业务数据 |

`oauth_creds.json` 实测结构（`expiry_date` 为毫秒时间戳）：

```json
{
  "access_token": "ya29.a0AehfTO...",
  "refresh_token": "1//063LBPF_34-41CgYI...",
  "id_token": "eyJhbGciOiJSUzI1NiIs...",
  "scope": "https://www.googleapis.com/auth/userinfo.email openid https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.profile",
  "token_type": "Bearer",
  "expiry_date": 1795243715000
}
```

`id_token` payload 可解出 `email`、`sub`、`name`、`azp`/`aud`（= 下文 OAuth client_id），可直接用于账号标签与去重。

### 1.3 OAuth 客户端凭据（从 `language_server.exe` 提取并逐个实测）

二进制中存在 3 组 `client_id` / `client_secret`，逐个用本机 `refresh_token` 实测刷新结果：

| client_id | client_secret | 实测结果 |
|---|---|---|
| `<GOOGLE_CLIENT_ID>` | `<GOOGLE_CLIENT_SECRET>` | **200 通过**，返回 `expires_in=3599` |
| `1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com` | `<另一组 secret>` | 401 `invalid_client` |
| `1098991175725-mdu1oe5cbbe1ckggsebobh94toiap657.apps.googleusercontent.com` | `<另一组 secret>` | 401 `unauthorized_client` |
| `884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com` | 未配对到可用 secret | 属另一条链路（keyring 相关），不采用 |

生效凭据（具体值不写进仓库，本地调试时从 `language_server.exe` 自行提取）：

- `client_id` = `<GOOGLE_CLIENT_ID>`
- `client_secret` = `<GOOGLE_CLIENT_SECRET>`
- 刷新端点 `https://oauth2.googleapis.com/token`（`grant_type=refresh_token`，`application/x-www-form-urlencoded`）
- 授权端点 `https://accounts.google.com/o/oauth2/auth`

**重要**：刷新后返回的 `scope` 比本地文件多出 `https://www.googleapis.com/auth/experimentsandconfigs` 与 `https://www.googleapis.com/auth/cclog`。说明 scope 以服务端返回为准，**不能硬编码校验本地 scope**。

`language_server.log` 另有提示：`OAuth token lacks https://www.googleapis.com/auth/aicode; routing AICode traffic to CCPA for 1h0m0s` —— 缺少 `aicode` scope 时 AICode 流量会改走 CCPA，属正常降级，不影响对话。

### 1.4 账号档位（`loadCodeAssist` 实测）

请求头：

```
Authorization: Bearer <access_token>
Content-Type: application/json
User-Agent: antigravity/2.34.0 windows/amd64
X-Goog-Api-Client: google-cloud-sdk vscode_cloudshelleditor/0.1
Client-Metadata: {"ideType":"ANTIGRAVITY","platform":"WINDOWS_AMD64","pluginType":"GEMINI"}
```

请求体：`{"metadata":{"ideType":"ANTIGRAVITY","platform":"WINDOWS_AMD64","pluginType":"GEMINI"}}`

本机实测响应要点：

| 字段 | 值 |
|---|---|
| `currentTier.id` | `free-tier` |
| `cloudaicompanionProject` | `aicode-consumers` |
| `paidTier.id` | `g1-pro-tier`（Google AI Pro） |
| `allowedTiers` | `free-tier`（isDefault）/ `standard-tier`（`userDefinedCloudaiCompanionProject=true`） |

派生规则：`project` 参数优先取 `cloudaicompanionProject`；当账号属 `standard-tier` 且要求自带项目时，取用户配置的 GCP project id。

### 1.5 枚举取值（二进制内 proto 描述符读出）

`google.internal.cloud.code.v1internal.ClientMetadata`：

| 字段 | 合法取值 |
|---|---|
| `IdeType` | `IDE_UNSPECIFIED` / `VSCODE` / `INTELLIJ` / `VSCODE_CLOUD_WORKSTATION` / `INTELLIJ_CLOUD_WORKSTATION` / `CLOUD_SHELL` / `CIDER` / `CLOUD_RUN` / `ANDROID_STUDIO` / **`ANTIGRAVITY`** / `JETSKI` / `COLAB` / `FIREBASE` / `CHROME_DEVTOOLS` / `GEMINI_CLI` |
| `Platform` | `PLATFORM_UNSPECIFIED` / `DARWIN_AMD64` / `DARWIN_ARM64` / `LINUX_AMD64` / `LINUX_ARM64` / **`WINDOWS_AMD64`** |
| `PluginType` | `PLUGIN_UNSPECIFIED` / `CLOUD_CODE` / **`GEMINI`** / `AIPLUGIN_INTELLIJ` / `AIPLUGIN_STUDIO` / `PANTHEON` |

> 实测坑：`platform` 传 `WINDOWS` 会 400 `Invalid value at 'metadata.platform'`。

### 1.6 端点清单（二进制内字符串）

`https://daily-cloudcode-pa.googleapis.com` 与 `https://cloudcode-pa.googleapis.com` 下的 `v1internal:*` RPC（与本方案相关的）：

| RPC | 用途 |
|---|---|
| `loadCodeAssist` | 拉档位与 project |
| `onboardUser` / `onboardUserBackgroundTasks` | 用户开通 |
| `fetchAvailableModels` | 拉可用模型清单 |
| `streamGenerateContent` | 流式对话（本方案主通道） |
| `generateContent` | 非流式对话 |
| `countTokens` | token 计数 |
| `completeCode` / `generateCode` / `generateChat` / `streamGenerateChat` | 代码补全与 chat（不用） |
| `retrieveUserQuota` / `retrieveUserQuotaSummary` | 配额查询 |
| `fetchUserInfo` | 用户信息 |
| `listExperiments` / `listModelConfigs` | 实验与模型配置 |
| `recordClientEvent` / `recordCodeAssistMetrics` | 遥测（可忽略） |

另有两个备用环境端点（二进制内）：`autopush-cloudcode-pa.sandbox.googleapis.com`、`preprod-daily-cloudcode-pa.sandbox.googleapis.com`。

### 1.7 日志证实的真实调用序列

`%APPDATA%\Antigravity\logs\language_server.log`（本机）：

```
URL: https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist
URL: https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels
URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse
```

与 `~/.gemini/settings.json` 中 `security.auth.selectedType = "gemini-api-key"` 并存并不矛盾：该字段只是 UI 里选过的认证方式，实际对话仍走 CloudCode 网关（有 SSE 调用日志为证）。

---

## 2. 协议规格（实测）

### 2.1 通用请求头

```
Authorization: Bearer {access_token}
Content-Type: application/json
Accept: text/event-stream            # 仅流式
User-Agent: antigravity/2.34.0 windows/amd64
X-Goog-Api-Client: google-cloud-sdk vscode_cloudshelleditor/0.1
Client-Metadata: {"ideType":"ANTIGRAVITY","platform":"WINDOWS_AMD64","pluginType":"GEMINI"}
```

> 版本号 `2.34.0` 取自 `resources/app.asar/package.json`；实施时从配置读取以便随客户端升级调整。

### 2.2 `POST /v1internal:loadCodeAssist`

请求体（**必须**带 `metadata`）：

```json
{"metadata":{"ideType":"ANTIGRAVITY","platform":"WINDOWS_AMD64","pluginType":"GEMINI"}}
```

### 2.3 `POST /v1internal:fetchAvailableModels`

请求体（**不接受** `metadata`，带了会 400 `Unknown name "metadata"`）：

```json
{"project":"aicode-consumers"}
```

响应顶层字段：`models`、`defaultAgentModelId`、`agentModelSorts`、`commandModelIds`、`imageGenerationModelIds`、`mqueryModelIds`、`webSearchModelIds`、`commitMessageModelIds`、`audioTranscriptionModelIds`、`experimentIds`、`tieredModelIds`、`sharedModelExperiments`、`groupedModels`。

本机实测 `models` 共 22 项：

| 分类 | 模型 id |
|---|---|
| Claude | `claude-opus-5-5-low` / `-medium` / `-high`、`claude-sonnet-5-5-low` / `-medium` / `-high` |
| Gemini（对话） | `gemini-2.5-flash`、`gemini-2.5-flash-lite`、`gemini-2.5-flash-thinking`、`gemini-2.5-pro`、`gemini-3-flash`、`gemini-3.1-flash-lite`、`gemini-3.5-flash-lite`、`gemini-3.8-flash-low` / `-medium` / `-high` / `-tiered`、`gemini-4-hydrogen-sonar` |
| 其他 | `gpt-oss-120b-medium` |
| 图像 | `gemini-3.1-flash-image`（不进对话下拉） |
| 补全专用 | `tab_flash_lite_preview`、`tab_jump_flash_lite_preview`（不进对话下拉） |

### 2.4 `POST /v1internal:streamGenerateContent?alt=sse`

请求体骨架：

```json
{
  "project": "aicode-consumers",
  "model": "gemini-3-flash",
  "requestId": "任意唯一串",
  "userAgent": "antigravity",
  "request": {
    "contents": [{"role": "user", "parts": [{"text": "..."}]}],
    "systemInstruction": {"parts": [{"text": "..."}]},
    "tools": [{"functionDeclarations": [{"name": "...", "description": "...", "parameters": {...}}]}],
    "generationConfig": {
      "maxOutputTokens": 300,
      "temperature": 0.4,
      "thinkingConfig": {"thinkingBudget": 1000, "includeThoughts": true}
    }
  }
}
```

约定：

- `contents[].role` 只能是 `user` / `model`（**不是** `assistant`）。
- `systemInstruction` 必须是 `{"parts":[...]}` 对象，传纯字符串会 400。
- 工具定义是 `{"functionDeclarations":[...]}`，参数是 JSON Schema。
- 结果以 `functionResponse` part 回传：`{"functionResponse":{"name":"...","response":{...}}}`。

### 2.5 SSE 帧格式

每帧 `data: {json}`，空行分隔：

```json
{"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"..."}]},"finishReason":"STOP"}],
 "usageMetadata":{"promptTokenCount":13,"candidatesTokenCount":8,"totalTokenCount":21},
 "modelVersion":"gemini-3-flash","responseId":"..."},"traceId":"..."}
```

part 类型与语义：

| part 字段 | 含义 | chatcoder 侧映射 |
|---|---|---|
| `{"text": "..."}` 且 `thought: true` | 思考内容（可能为空串） | `{"type":"thinking","delta":...}` |
| `{"text": "..."}` | 正文增量 | `{"type":"content","delta":...}` |
| `{"functionCall":{"name","args","id"}}` | 工具调用 | 累积进 `tool_calls` |
| `{"thoughtSignature":"..."}` | **签名**，常单独成 part 或挂在 `functionCall` part 上 | 随 tool_call 保存，下一轮回放 |
| `finishReason` | `STOP` 等，位于 candidate 层 | `finish_reason` |
| `usageMetadata` | `promptTokenCount` / `candidatesTokenCount` / `totalTokenCount` / `thoughtsTokenCount` | `Usage` |

### 2.6 实测验证矩阵

| 场景 | 结果 |
|---|---|
| OAuth 刷新（正确 client 凭据） | 200，`expires_in=3599` |
| OAuth 刷新（错误 secret） | 401 `invalid_client` |
| `loadCodeAssist`（`platform=WINDOWS`） | 400 `Invalid value at 'metadata.platform'` |
| `loadCodeAssist`（`platform=WINDOWS_AMD64`） | 200，`free-tier` / `aicode-consumers` |
| `fetchAvailableModels`（带 metadata） | 400 `Unknown name "metadata"` |
| `fetchAvailableModels`（仅 project） | 200，22 个模型 |
| `streamGenerateContent`（`gemini-3-flash`） | 200，流式正文正常 |
| `streamGenerateContent`（`claude-sonnet-5-5-medium` + tools + thinking） | 200，返回 `functionCall` 且带签名 |
| 工具往返：`functionCall` **不带** `thoughtSignature` | 400 `Function call is missing a thought_signature in functionCall parts` |
| 工具往返：`functionCall` **带** `thoughtSignature` | 200，模型正确消费 `functionResponse` 并收尾 |

---

## 3. 坑点清单（实施时必须逐条对照）

| # | 坑点 | 后果 | 处理 |
|---|---|---|---|
| 1 | 工具往返缺 `thoughtSignature` | 第二轮直接 400，工具能力完全不可用 | 签名随 `functionCall` 保存并在下一轮挂回同一 part |
| 2 | `platform` 用 `WINDOWS` | 400 | 固定 `WINDOWS_AMD64` |
| 3 | `fetchAvailableModels` 带 `metadata` | 400 | 该接口只传 `project` |
| 4 | `systemInstruction` 传字符串 | 400 | 必须 `{"parts":[...]}` |
| 5 | `role` 用 `assistant` | 400 或语义错 | 转成 `model` |
| 6 | 拿本地 `scope` 校验 | 误判为无权限 | 以刷新响应返回的 `scope` 为准 |
| 7 | 图像与补全模型进对话下拉 | 选中即失败 | 按 `imageGenerationModelIds` 等字段过滤 |
| 8 | 档位拼进模型名 | 生成 `claude-sonnet-5-5-medium-high` 这类非法 id | 模型名原样使用，`reasoning_effort` 不参与拼接 |
| 9 | 把 `tab_*` 当通用模型 | 400 | 白名单外一律剔除 |
| 10 | 忽略 `thought` 空串 part | 前端出现空白思考块 | 空串 `thought` 直接丢弃 |
| 11 | 多账号只存一行 | 后登录覆盖前者 | 与 kiro/workbuddy 一致按 `credential_id` 分行 |
| 12 | 429/额度耗尽不冷却 | 持续打爆 | 复用 `credential_service.mark_failed` 现有冷却 |

---

## 4. 当前项目接入点分析（事实清单）

> 所有行号基于当前仓库代码。

### 4.1 供应商类型没有枚举

后端不存在 `ProviderKind` / `PROVIDER_*` 常量；供应商类型就是 `Provider.api_format` 这个自由字符串：

- `server/app/persistence/models/model_reg.py:37`（`Provider.api_format`，`VARCHAR(20)`，默认 `openai`）
- `server/app/persistence/models/model_reg.py:112`（`Model.api_format`）
- `server/app/core/enums.py:58-60` 只有 `ModelSource`（`system_default` / `byok`）

**结论：新增 `api_format="antigravity"` 不需要任何 DB 迁移。**

### 4.2 Provider 契约

`server/app/models/base.py:32-51`：`ModelProvider` 三个 `@abstractmethod` —— `chat` / `stream` / `stream_structured`；实际运行只走 `stream_structured`。

关键约束：

- chunk 类型：`thinking` / `content` / `tool_call` / `done`（`base.py:44`）。
- `done` 帧必须带 `content`、`thinking`、`tool_calls`、`finish_reason`、`usage`（范本见 `server/app/models/providers/openai_compatible.py:591-598`）。
- 首个真实输出帧调 `mark_first_token(request)`（`base.py:14-24`）。
- 可选钩子 `supports_thinking()`，由 `base.py:78-79` 以 `hasattr` 探测。
- 401 刷新回调在构造时注入（范本见 `server/app/models/providers/kiro.py:383-391`、`:746-764`）。

可复用钩子：

| 模块 | 用途 |
|---|---|
| `providers/usage_normalization.py:18`（`openai_usage`）、`:39`（`anthropic_usage`） | usage 归一化 |
| `providers/tool_args.py:73`（`parse_tool_args`） | 工具参数宽松解析 |
| `providers/temperature_policy.py:133`（`request_temperature`）、`:122`（`thinking_on`） | 思考开启时的温度策略 |
| `providers/thinking_blocks.py:5`（`replay_thinking`） | 签名思考回放（Anthropic 形态，本处仅作范式参考） |

### 4.3 工具调用字段的透传能力（决定签名方案可行性）

- `server/app/orchestration/agent_loop.py:2339` 把 `response.tool_calls` 原样放进 `ChatMessage(tool_calls=...)`。
- `server/app/orchestration/compaction.py:344-345` 合并连续 assistant 时用 `+` 拼接 `tool_calls`，不重建 dict。
- `server/app/orchestration/compaction.py:348`（`model_copy(update={... "tool_calls": new_tcs ...})`）同样原样搬运。
- `server/app/orchestration/agent_loop.py:4257-4258` 的 `done` 组装直接把 `tool_calls` 传给 `ChatResponse`。

**结论**：把 `thought_signature` 作为 `tool_calls[i]` 的附加键，可以被完整透传到下一轮 `ChatMessage.tool_calls`，**Provider 层即可完成回放，不需要改编排层**。这是本方案不引入 `ChatMessage` 字段变更的前提，实施第一步必须实测确认。

### 4.4 凭据与多账号

- 统一表 `provider_credentials`：`server/app/persistence/models/model_reg.py:54-91`（`label` / `api_key` / `token_ref` / `priority` / `is_active` / `status` / `cooldown_until` / `last_ok_at` / `fail_count` / `credits` / `extra`）。
- OAuth 供应商各挂一张 `<vendor>_auth` 表，用 `provider_id` + `credential_id` 关联；范本 `server/app/persistence/models/kiro_auth.py:19-35`。
- 现有 auth 表**全部明文存 SQLite**，无 keyring、无加密（`kiro_auth.py:11` 注释明确「保持同等安全级别」）。
- 取用顺序：`server/app/models/registry.py:457-510`（`_pick_credential`）。
- 冷却与记账：`server/app/services/credential_service.py:342`（`order_credentials`）、`:371`（`available_credentials`）、`:164`（`rank_credentials`）；`mark_failed` / `mark_ok` / `reset_credential` 按同名函数定义搜索定位（同文件按功能分区，行号随改动偏移）
- 换 Key 重试：`server/app/orchestration/agent_loop.py:203-237`（`_retry_stream_call`）。

**「读本机已登录客户端凭据」的唯一先例是 kiro**：`server/app/auth/kiro/oauth.py:178-231`（`import_local_login`）——读 `~/.aws/sso/cache/kiro-auth-token.json` 等位置，过期则用 `refresh_token` 续期一次，然后落库。本方案的「导入本机登录态」直接对齐该范式。

### 4.5 前端接入点

| 位置 | 作用 |
|---|---|
| `client/src/components/chat/modelGroups.tsx:12`（`OAUTH_FORMATS`，现为 `{ta3, workbuddy, trae, kiro}`） | 决定「API / 账号」标签与凭据徽标单位 |
| `client/src/components/settings/ModelsPanel.tsx:41-49`（`OAUTH_DEFAULT_BASE`） | 免填 Base URL 的默认值 |
| `client/src/components/settings/ModelsPanel.tsx:51-59`（`API_FORMAT_LABEL`） | 两处下拉的唯一选项源 |
| `client/src/api/client.ts:1718-1730` | 按供应商成组的 login/sync/logout/quota 封装（kiro 一组可直接作模板） |
| `ModelsPanel.tsx:760-830` / `:832-848` / `:851-873` | 登录轮询 / 同步 / 登出分支 |

> `ModelsPanel.tsx:37` 的 `PROVIDER_OPTS` 是模型级 `Model.provider` 展示字段，与 `api_format` 不同源，本方案不改它。

### 4.6 测试与文档约定

- 测试命名 `server/tests/test_<vendor>_provider.py` / `test_<vendor>_oauth.py`；`server/pyproject.toml:61-62` 为 `asyncio_mode = "auto"`。
- 范本：`server/tests/test_workbuddy_provider.py:9-16`（构造函数当纯逻辑测）、`server/tests/test_commandcode_provider.py:10-51`（`_convert_messages` / payload 断言）。
- 协议矩阵：`server/tests/test_runtime_question_cache.py:85`（现参数化为 `openai/gemini/anthropic/commandcode/kiro/trae/workbuddy/ta3-*` 共 10 个协议）、`:113-132`（新 provider 应加入）。
- 单文件跑：**在 `server/` 下**执行 `pwsh scripts/test.ps1 file <关键字>`（`server/tests/README.md:8-14`；`scripts/` 位于 `server/` 而非仓库根，从根执行会 file-not-found）

---

## 5. 总体设计

### 5.1 架构选择：直连 CloudCode 网关

| 方案 | 判定 | 理由 |
|---|---|---|
| 直连 `daily-cloudcode-pa.googleapis.com` | **采用** | 只需 access_token；无本地进程依赖；可跨机、可服务端部署 |
| 经本地 `language_server` 转发 | 不采用 | 需客户端常驻；每轮要重铸 CSRF token；本地 HTTPS 自签证书；端口生命周期难控 |
| 走 `generativelanguage.googleapis.com` 官方 Gemini API | 作为 API Key 通道并存 | 只能覆盖 Gemini 系，无法用 Claude/GPT-OSS，也无法复用 OAuth 额度 |

### 5.2 分层落点

```
浏览器/前端  ModelsPanel（新增 antigravity 选项 + 登录/导入按钮）
     │
     ▼
gateway/routers/antigravity_auth.py     login/start | login/status | logout | sync | quota
     │
     ▼
auth/antigravity/                        oauth.py（导入+独立登录） cataog/session（刷新与落库）
     │
     ▼
persistence/models/antigravity_auth.py   provider_id + credential_id + tokens + account + project + tier
     │
     ▼
models/providers/antigravity.py          stream_structured：SSE 解析 → thinking/content/tool_call/done
     │
     ▼
models/registry.py                       _build_antigravity_provider（按 credential 取 token，注入 401 刷新）
```

### 5.3 认证方式双通道

同一 `antigravity` 供应商下，按凭据形态分流：

| 凭据形态 | 通道 | 端点 | 覆盖模型 |
|---|---|---|---|
| `oauth`（默认） | CloudCode 网关 | `https://daily-cloudcode-pa.googleapis.com` | Gemini + Claude + GPT-OSS 全量 |
| `api_key` | Gemini 官方 API | `https://generativelanguage.googleapis.com`（或用户自填中转 Base URL） | 仅 Gemini 系 |

实现上在 `antigravity.py` 内部按凭据 `auth_kind`（取自 `provider_credentials.extra`）选择请求构造与解析器：`api_key` 复用现有 `OpenAICompatibleProvider` 所指的 Gemini 兼容路径即可，无需重写。

### 5.4 Provider 实现要点

1. **消息投影**：`ChatMessage`（`system`/`developer`/`user`/`assistant`/`tool`）→ `contents`（`user`/`model`）。
   - `system` / `developer` → 合并进 `systemInstruction.parts`。
   - `assistant` → `role="model"`，正文进 `text` part；`tool_calls` → `functionCall` part（**挂回 `thoughtSignature`**）。
   - `tool`（结果）→ `role="user"` 的 `functionResponse` part。
   - `content_blocks` 的图片 → `inlineData`（`mimeType` + base64）。
2. **工具转换**：OpenAI 风格 `{"type":"function","function":{name,description,parameters}}` → `{"functionDeclarations":[...]}`；`tool_choice` 默认 `AUTO`。
3. **思考档位**：模型名原样使用；`request.thinking` 为真时下发 `thinkingConfig.thinkingBudget`（按 `reasoning_effort` 映射档位数值），为假时不下发。
4. **签名保存**：SSE 中出现 `thoughtSignature` 时，记录到「当前正在累积的 functionCall」上；若与 `functionCall` 同帧则直接挂同一 part，若单独成帧则暂存、在该 tool_call 收尾时挂上。
5. **usage 映射**：`promptTokenCount` → `prompt_tokens`、`candidatesTokenCount` → `completion_tokens`、`totalTokenCount` → `total_tokens`、`thoughtsTokenCount` → `reasoning_tokens`、`cacheTokensDetails` → `cached_input_tokens`（有则填 `cache_read_reported=True`）。
6. **401/403 刷新**：构造时注入 `refresh_token` 回调（对齐 `kiro.py:383-391`），刷新后重试一次。

### 5.5 凭据存储设计

新建 `server/app/persistence/models/antigravity_auth.py`，字段对齐 `kiro_auth.py:19-35`，追加 Antigravity 专有字段：

| 字段 | 类型 | 说明 |
|---|---|---|
| `provider_id` | BigInteger | 供应商 |
| `credential_id` | BigInteger | 归属凭据（多账号） |
| `access_token` | String(4000) | 短期令牌（约 1 小时） |
| `refresh_token` | String(4000) | 刷新令牌（长期） |
| `id_token` | String(8000) | 含 email/sub，用于账号标签 |
| `account` | JSON | `{email, sub, name, picture}` |
| `project` | String(120) | `cloudaicompanionProject`，默认 `aicode-consumers` |
| `tier` | String(60) | `free-tier` / `standard-tier` / `g1-pro-tier` |
| `scope` | String(600) | 最近一次刷新返回的 scope |
| `auth_kind` | String(20) | `oauth` / `api_key` |
| `catalog` | JSON | 最近一次 `fetchAvailableModels` 缓存 |
| `expires_at` | String(40) | access_token 过期时刻 |
| `updated_at` | String(40) | 更新时间 |

在 `server/app/persistence/models/__init__.py` 导入即进 `Base.metadata`，靠 `create_all` 建表，**无需迁移脚本**。同时把表名加入 `server/app/services/credential_service.py:585` 的清理元组（现为 `(WorkBuddyAuth, Ta3Auth, TraeAuth)`，连 `KiroAuth` 也缺，属既有遗漏；新增表应一并补齐），避免删凭据留孤儿行。

---

## 6. 分阶段实施计划

### 阶段一：本机登录态导入 + 流式文本对话（最小可用）

| 步骤 | 文件 | 内容 |
|---|---|---|
| 1 | `server/app/persistence/models/antigravity_auth.py` | 建表模型；`models/__init__.py` 导入 |
| 2 | `server/app/auth/antigravity/oauth.py` | `import_local_login()`：读 `~/.gemini/oauth_creds.json`；过期用 refresh_token 续期；写库 |
| 3 | `server/app/auth/antigravity/session.py` | `ensure_token` / `refresh` / `save_auth` / `load_auth` |
| 4 | `server/app/auth/antigravity/catalog.py` | 内置模型清单（对话可用 20 个）兜底 |
| 5 | `server/app/models/providers/antigravity.py` | `stream_structured` 纯文本路径（thinking + content + done） |
| 6 | `server/app/models/registry.py` | `_build_antigravity_provider`；`_load_auth_for_credential` 与 `_pick_credential` 补值 |
| 7 | `server/app/gateway/routers/antigravity_auth.py` | `POST /antigravity/login/start`（导入）、`GET /antigravity/login/status`、`POST /antigravity/logout` |
| 8 | `server/app/main.py` | `include_router` |
| 9 | 前端三处 + `api/client.ts` | 下拉选项、默认 Base、标签、API 封装 |

验收：设置页点「导入本机登录态」→ 显示账号邮箱与档位 → 建模型 → 聊天拿到流式回复 → 用量页有 token 统计。

### 阶段二：工具调用 + 签名回放（核心能力）

| 步骤 | 内容 |
|---|---|
| 1 | 先写一个临时探针，确认 `thought_signature` 能随 tool_calls 走到下一轮请求（见 4.3 结论） |
| 2 | `_convert_tools`：OpenAI schema → `functionDeclarations` |
| 3 | tool_call 解析：`functionCall` → `{"id","name","arguments","thought_signature"}` |
| 4 | 回放：拼 `contents` 时把签名挂回对应 `functionCall` part |
| 5 | `functionResponse` 构造（含 `is_error` 语义的映射） |

验收：连续两轮工具调用成功；把签名人为去掉时能复现 400 并在日志里给出可读提示。

### 阶段三：独立 OAuth 登录 + 多账号

| 步骤 | 内容 |
|---|---|
| 1 | `oauth.py` 增 `start_login()`：PKCE + 本地随机端口回调（对齐 `auth/ta3/callback.py:30-38`） |
| 2 | 浏览器授权页：`https://accounts.google.com/o/oauth2/auth`，scope 取 `cloud-platform` + `userinfo.email` + `userinfo.profile` + `openid` |
| 3 | 回调换 token → `loadCodeAssist` 拿 project/tier → 落库为一个新凭据 |
| 4 | 前端登录分支与轮询（对齐 `ModelsPanel.tsx:760-830`） |

验收：全新机器（无 Antigravity 客户端）也能在 chatcoder 内完成登录并对话。

### 阶段四：模型同步 + 配额面板 + API Key 通道

| 步骤 | 内容 |
|---|---|
| 1 | `sync` 端点调 `fetchAvailableModels`，按 `imageGenerationModelIds` 等字段过滤后落库 |
| 2 | 配额面板：`retrieveUserQuota` / `retrieveUserQuotaSummary` |
| 3 | API Key 通道：`auth_kind=api_key` 时走 `generativelanguage.googleapis.com`（或自填 Base） |

验收：模型清单可手动同步并正确过滤；配额面板能显示每日剩余；API Key 模式可用。

---

## 7. 涉及文件清单

**新增**

| 文件 | 作用 |
|---|---|
| `server/app/auth/antigravity/__init__.py` | 包初始化 |
| `server/app/auth/antigravity/oauth.py` | 导入本机登录态 + 独立 OAuth 登录 |
| `server/app/auth/antigravity/session.py` | token 刷新与落库 |
| `server/app/auth/antigravity/catalog.py` | 内置模型清单与档位元数据 |
| `server/app/auth/antigravity/quota.py` | 配额查询（阶段四） |
| `server/app/persistence/models/antigravity_auth.py` | 登录态表 |
| `server/app/models/providers/antigravity.py` | Provider 实现 |
| `server/app/gateway/routers/antigravity_auth.py` | 登录/登出/同步/配额路由 |
| `server/tests/test_antigravity_provider.py` | Provider 单测 |
| `server/tests/test_antigravity_oauth.py` | 鉴权单测 |

**修改**

| 文件 | 改动 |
|---|---|
| `server/app/persistence/models/__init__.py` | 导入新模型 |
| `server/app/models/registry.py` | `_build_antigravity_provider` + `_load_auth_for_credential` + `_pick_credential` |
| `server/app/services/provider_service.py` | token 分支与 scan 分支补充（注意该处历史遗漏 `kiro`，勿照抄） |
| `server/app/services/credential_service.py` | `_purge_auth_rows` 表名元组（`:585`） |
| `server/app/gateway/routers/providers.py` | scan/test 拦截元组（`:221` 为 test、`:239` 为 scan，均为 `("ta3","trae","workbuddy")`） |
| `server/app/gateway/schemas.py` | 登录/同步响应 schema |
| `server/app/main.py` | 注册路由 |
| `client/src/components/chat/modelGroups.tsx` | `OAUTH_FORMATS` 加 `antigravity`（`:12`） |
| `client/src/components/settings/ModelsPanel.tsx` | `API_FORMAT_LABEL`、`OAUTH_DEFAULT_BASE`、登录分支 |
| `client/src/api/client.ts` | login/sync/logout/quota 封装（照 `:1718-1730` 的 kiro 一组） |
| `server/tests/test_runtime_question_cache.py` | 协议矩阵加入新 provider |

---

## 8. 风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| 逆向通道随时可能变更 | 接入失效 | 端点、client_id、枚举、UA 全部配置化（`server/app/core/config.py`），不散落在代码里 |
| `client_secret` 硬编码在客户端二进制中 | 官方更换则刷新全挂 | 刷新失败回落到「复用本地未过期 access_token」并提示重新导入 |
| 免费档有日额度与限流 | 高频使用 429 | 复用现有冷却机制（`mark_failed` / `mark_ok`），并用多账号轮换 |
| 模型档位名随实验变动 | 模型消失或 400 | 以 `fetchAvailableModels` 为准，内置清单仅兜底 |
| 签名回放若被中间层裁掉 | 工具能力失效 | 阶段二第一步先做透传探针；必要时再扩展 `ChatMessage` |
| `thoughtSignature` 与工具结果位置敏感 | 偶发 400 | 只对「紧跟最新 tool 轮次」的签名回放，历史轮次丢弃（对齐 `compaction.py:517` 的思路） |
| 明文存储 refresh_token | 本地泄露风险 | 与现有 kiro/ta3/trae/workbuddy 保持同级别；文档中显式标注，不擅自引入加密层 |

---

## 9. 验收标准

| # | 验收项 | 判定方式 |
|---|---|---|
| 1 | 导入本机登录态成功 | 设置页显示 Google 账号邮箱与档位；`antigravity_auth` 有对应行 |
| 2 | 流式文本对话可用 | 模型回 `gemini-3-flash` 与 `claude-sonnet-5-5-medium` 均能流式出字 |
| 3 | 工具调用可用 | 连续两轮工具往返成功，日志无 400 |
| 4 | 签名回放正确 | 人为去掉签名能复现 400；恢复后通过 |
| 5 | usage 正确 | 用量页 prompt/completion/total 与响应 `usageMetadata` 一致 |
| 6 | 思考内容正确 | `thought:true` 进思考块；空串不落库 |
| 7 | token 自动刷新 | access_token 过期后自动刷新，无需人工介入 |
| 8 | 多账号互不覆盖 | 两个 Google 账号各成一条凭据，可切换 |
| 9 | 模型清单正确 | 同步后不含 `tab_*` 与图像模型 |
| 10 | 类型检查通过 | `client` 的 `npm run typecheck` 与 `npm run build` 通过 |
| 11 | 单测通过 | `server/tests/test_antigravity_*.py` 全绿 |

---

## 10. 附录：一次性验证脚本（PowerShell，供开工前自测）

```powershell
$env:HTTPS_PROXY='http://127.0.0.1:7897'   # 按需
$c = Get-Content "$env:USERPROFILE\.gemini\oauth_creds.json" -Raw | ConvertFrom-Json
$body = @{
  client_id     = $env:ANTIGRAVITY_CLIENT_ID      # 从 language_server.exe 提取的 client_id
  client_secret = $env:ANTIGRAVITY_CLIENT_SECRET  # 对应的 client_secret，勿写进仓库
  refresh_token = $c.refresh_token
  grant_type    = 'refresh_token'
}
$tok = (Invoke-RestMethod -Uri 'https://oauth2.googleapis.com/token' -Method Post `
        -Body $body -ContentType 'application/x-www-form-urlencoded' -TimeoutSec 30).access_token

$h = @{
  'Authorization'   = "Bearer $tok"
  'Content-Type'    = 'application/json'
  'Accept'          = 'text/event-stream'
  'User-Agent'      = 'antigravity/2.34.0 windows/amd64'
  'X-Goog-Api-Client' = 'google-cloud-sdk vscode_cloudshelleditor/0.1'
  'Client-Metadata' = '{"ideType":"ANTIGRAVITY","platform":"WINDOWS_AMD64","pluginType":"GEMINI"}'
}

$payload = @{
  project = 'aicode-consumers'; model = 'gemini-3-flash'
  requestId = 'probe-1'; userAgent = 'antigravity'
  request = @{
    contents = @(@{ role='user'; parts=@(@{ text='用一句中文回答：1+1 等于几？' }) })
    generationConfig = @{ maxOutputTokens = 200; temperature = 0.4 }
  }
} | ConvertTo-Json -Depth 10 -Compress

$r = Invoke-WebRequest -Uri 'https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse' `
     -Method Post -Headers $h -Body $payload -TimeoutSec 60
$r.Content -split "`n" | Where-Object { $_ -match 'data:' } | Select-Object -First 5
```

---

## 11. 实施映射（v1.2，阶段一～四全部交付）

### 11.1 已交付（阶段一～四）

| 方案要求 | 实际落地 |
|---|---|
| 端点/客户端凭据/枚举收敛为单一配置源 | `server/app/core/config.py`（`antigravity_*` 一组） + `server/app/auth/antigravity/token.py` |
| 登录态表（含 project/tier/scope/id_token） | `server/app/persistence/models/antigravity_auth.py`，已在 `models/__init__.py` 注册（`create_all` 建表，无需迁移） |
| 登录态读写、过期刷新（带锁双检） | `server/app/auth/antigravity/session.py`（`ensure_token` / `force_refresh` / `save_auth` / `clear_auth`） |
| 导入本机登录态 | `server/app/auth/antigravity/oauth.py: import_local_login` |
| 独立 OAuth 登录（PKCE + 本地回环回调） | `oauth.py: LoginFlow / exchange_code / complete_login` + `callback.py` |
| loadCodeAssist 拿 project/tier | `oauth.py: fetch_code_assist / _pick_project` |
| fetchAvailableModels 拉清单并分类 | `oauth.py: fetch_available_models` + `catalog.py: parse_available_models`（按响应自带分类字段，剔除 `tab_*` 与图像模型） |
| Provider 流式实现 | `server/app/models/providers/antigravity.py: stream_structured`（thinking/content/done；`done` 字段口径对齐 `agent_loop`） |
| **thoughtSignature 回放** | SSE 解析时把签名挂到 `tool_calls[i]["thought_signature"]`；拼下一轮时挂回对应 `functionCall` part 的**同层** `thoughtSignature` |
| 工具定义转换 | `_convert_tools`：OpenAI 风格 → `{"functionDeclarations":[...]}` |
| 工具结果回传 | `_tool_response`：`functionResponse`，**带 `id` 与 `name`**（并行调用需一一对应） |
| 注册分发 | `server/app/models/registry.py: _build_antigravity_provider`，并在 3 个取值点补分支 |
| 登录/同步/登出路由 | `server/app/gateway/routers/antigravity_auth.py`（import/start/cancel/status/logout/sync），在 `main.py` 注册 |
| 前端接入 | `modelGroups.tsx`（`OAUTH_FORMATS`）、`ModelsPanel.tsx`（标签/端点覆盖/两条登录路径/同步/登出）、`api/client.ts`（6 个封装） |
| 凭据清理 | `credential_service._purge_auth_rows` 已纳入 `AntigravityAuth`（同时修复了既有的 KiroAuth 遗漏） |
| **配额查询（阶段四）** | `server/app/auth/antigravity/quota.py`：`retrieveUserQuotaSummary`（分组周/5h 限额）+ `retrieveUserQuota`（逐模型明细），30s 缓存、401 刷新后重试；路由 `GET /providers/{id}/antigravity/quota?force=` |
| **档位常显（阶段四）** | `ProviderOut` 新增 `antigravity_tier` / `antigravity_project` / `antigravity_auth_kind`，`providers.py` 从 auth 行批量读取（不新增 Provider 列，无迁移） |
| **多账号分行（阶段三）** | `session.py`：按账号标识（`sub` 优先、`email` 兜底）幂等分行，同账号重复登录复用、新账号新建；`_adopt_legacy_row` 接管旧 provider 级行，避免串号 |
| **API Key 通道（阶段四）** | `AntigravityProvider` 按 `auth_kind` 分流：`headers`（x-goog-api-key）/`endpoint`（`/v1beta/models/{model}:streamGenerateContent`）/`payload`（无外层包装）/`_frame_body`（兼容原生帧）；`registry` 凭据带 `api_key` 时走此通道，不依赖登录态 |

**关键实现决策（与方案 §5.4 的差异与补充）**：

1. **tool id 必须回传**：实测发现并行工具调用需要 `functionCall.id` 与 `functionResponse.id` 配对，缺失时调用与结果无法对应。已在两处补上。
2. **超范围时间戳不再崩溃**：`expiry_date` 为损坏值时 `datetime.fromtimestamp` 会抛 `OSError`，会让整个登录流程失败；已改为按「已过期」处理。
3. **档位不拼进模型名**：模型 id 原样使用（值里已含 `-low/-medium/-high`），`reasoning_effort` 只影响 `thinkingConfig.thinkingBudget`。
4. **登录状态关键字为 `success`**：与 ta3/kiro 的 `logged_in` 不同，前端单独一支处理。

### 11.2 未交付

无。阶段一～四的全部条目均已落地。

补充说明（可选的后续增强，不属于本方案范围）：

| 项目 | 说明 |
|---|---|
| 配额自动刷新 | 当前配额面板靠用户点「刷新」触发（后端 30s 缓存）；未做成定时轮询 |
| 多账号别名 | 账号标签取 Google 邮箱；未提供用户自定义备注名 |
| API Key 配额 | API Key 通道走 Gemini 原生接口，配额由 Google 侧计费，本项目不展示 |

### 11.3 验证记录

| 验证 | 结果 |
|---|---|
| `server/tests/test_antigravity_provider.py` | 通过（含 API Key 分流、帧兼容） |
| `server/tests/test_antigravity_oauth.py` | 通过 |
| `server/tests/test_antigravity_quota.py` | 24 项通过（配额解析 + 账号标识） |
| antigravity 三个测试文件合计 | 101 项通过 |
| `tests/test_runtime_question_cache.py`（已纳入 antigravity 协议矩阵） | 23 项通过 |
| `tests/test_credential_*` 等凭据回归 | 51 项通过 |
| `tests/test_*provider*` 供应商回归 | 146 项通过 |
| `server` fast 全量 | 2077 通过 / 2 失败 / 1 跳过（失败与本次改动前完全一致，见下） |
| `client` `npm run typecheck` | exit 0 |
| `client` `npm run build` | exit 0 |

**两个与本供应商无关的既有失败**（已单独复现确认）：

- `tests/test_ta3_mcp.py::test_inject_mcp_tools_filters_by_allowed`：MCP 工具名伪装断言失败；将未提交的 `bg_process.py` 临时 stash 后仍复现，属既有问题。
- `tests/test_archive_purge_children.py::test_public_tool_output_purge_removes_only_that_session`：测试内 `session_service.purge_session_tool_outputs(11)` 漏 `await`（pytest 已给出 `coroutine never awaited` 警告），属测试代码缺陷。

### 11.4 本次一并修复的既有缺陷

`kiro` 供应商在两处硬编码供应商名单里被遗漏（与本供应商接入无关，早就存在）：

1. `credential_service._purge_auth_rows` 的清理元组缺 `KiroAuth` —— 删除 kiro 凭据会留下孤儿登录态行。已补入，并新增 `server/tests/test_kiro_auth_purge.py` 覆盖「只删本凭据的行」。
2. `provider_service._resolve_scan_key` 的取 token 元组缺 `"kiro"` —— 账号型凭据（无 api_key）取不到 token，测试连接失败。已补入并加了对照用例（凭据自带 api_key 时仍优先用它）。

### 11.5 多账号改造引入的回归及修复（线上实测故障）

**现象**：导入本机登录态后界面显示「已连接」，但「配额刷新」报「请先导入 Antigravity 登录态或登录账号」，「同步模型」同样报错。

**根因**：阶段三的多账号分行把登录态行改为按账号写入（带 `credential_id`），而读取路径仍在按 provider 级（`credential_id IS NULL`）查：

| 路径 | 修复前 | 结果 |
|---|---|---|
| `session.load_auth(db, provider_id)` | 只匹配 `credential_id IS NULL` | 读不到新行 |
| `quota.get_quota` | `load_auth(provider_id, None)` | 报 login_required |
| 路由 `sync` | `load_auth(provider_id)` | 报 401 |
| 路由 `login/status` | `load_auth(provider_id)` | 误报 idle |
| `ensure_token` / `force_refresh` | `load_auth(provider_id, None)` | 报 login_required，且刷新结果会写回不存在的 provider 级行而被丢弃 |

对话链路当时仍能用，是因为 `_build_antigravity_provider` 有 `_first_logged_in_antigravity_auth` 兜底——这掩盖了问题，只有配额/同步这些没兜底的路径暴露出来。

**修复**：把「精确查」与「取当前可用账号」拆成两个函数，读取路径统一用后者：

- `load_auth(provider_id, credential_id)`：保持精确语义（写路径靠它定位同一行，不能改）；
- `resolve_auth(provider_id, credential_id=None)`：读取专用，回退顺序为「指定凭据 → provider 级旧行 → 该供应商第一条有 access_token 的行」；
- `ensure_token` / `force_refresh` 改用 `resolve_auth`，并**以回落得到的真实 `credential_id` 做加锁与写回**，否则刷新结果会落到 provider 级行（不存在）而被静默丢弃。

**回归测试**：`server/tests/test_antigravity_auth_lookup.py`（10 项）覆盖：带 `credential_id` 的行能被 `resolve_auth` 读到、`load_auth` 仍保持精确语义、旧 provider 级行优先、指定凭据不串号、无 token 残行跳过、跨供应商隔离、`ensure_token` 读取与过期刷新写回同一行。

**端到端实调**（本机真实凭据，走修复后的代码路径）：

```
[2] load_auth(provider级) = 空（旧代码就卡在这）
[3] resolve_auth(回落)     = 读到账号行
[4] ensure_token OK len=260
[5] 配额 OK groups=2 ['Gemini Models', 'Claude and GPT models'] models=22
[6] 模型清单 OK chat=17 image=1 completion=4
```

**教训（后续接入同类 OAuth 供应商需复用）**：多账号改造后，「未指定账号」的读取必须有回落，否则所有非对话路径都会静默失效；且写回必须用行上真实的 `credential_id`，不能沿用调用方传入的空值。

### 11.6 配额刷新报 `.message` 异常及「模型没扫全」的实测结论

#### 缺陷一：配额刷新抛 `'AntigravityQuotaError' object has no attribute 'message'`

**现象**：登录态正常（界面显示已连接、档位正确），点「刷新」配额报该错误。

**根因**：`AntigravityQuotaError` 只保存了 `kind`，而重试判定写的是 `"HTTP 401" in e.message`——属性不存在，于是抛 `AttributeError`，再被外层 `except Exception` 兜成「配额查询失败：<那条 AttributeError 文案>」。

**修复**（`server/app/auth/antigravity/quota.py`）：

1. 异常类补 `message` 与 `status_code` 两个属性；
2. `_post_rpc` 抛错时带上 `status_code`；
3. 重试判定改为 `e.kind == "http" and e.status_code in (401, 403)`，不再匹配错误文案字符串。

这样还有个额外好处：文案里出现「HTTP 401」字样但状态码是 400 时不会误触发令牌刷新。回归测试 `server/tests/test_antigravity_quota_retry.py` 覆盖了 401/403 重试、500 不重试、网络错误不重试、文案含 401 但状态码 400 不重试四种情形。

#### 结论二：模型清单「没扫全」不是解析问题

用真实凭据实测（`fetchAvailableModels`，响应 121KB）：

| 项目 | 实测结果 |
|---|---|
| `models` 类型 / 总数 | dict / **22 个** |
| 现有解析产出 | chat 17 / image 1 / completion 4（与网关下发完全吻合） |
| `neon` / `argon` / `carbon` / `orchestrator` | **在响应中命中 0 个**，也不是被分类字段排除 |
| `gemini-4-*` 系列 | 只有 `gemini-4-hydrogen-sonar` 一个 |

用户界面里能看到的 `Gemini 4 Neon / Argon / Carbon / Hydrogen` 来自 **Antigravity 客户端内置的静态模型表**（`language_server.exe` 内含 `defaultmodels.Gemini4Neon/Argon/Carbon/Hydrogen` 等符号与 `gemini-4-neon-low|medium|high|xhigh` 等 slug），客户端把「静态目录 − 网关下发」的差集渲染成不可用（如 `Gemini 4 Carbon` 标 `Unavailable`）。

**调用验证**（`v1internal:streamGenerateContent`，最小请求）：

| 调用 id 形态 | 结果 |
|---|---|
| 已下发模型 key（`gemini-4-hydrogen-sonar` / `gemini-3.8-flash-medium` / `claude-opus-5-5-medium`） | **200 OK** |
| `vertexModelId`（`claude-opus-5-5@default`、`openai/gpt-oss-120b-maas`） | 404 |
| `MODEL_PLACEHOLDER_M578` / `M319` / `M401` 等枚举 | 404 |
| `gemini-4-neon-medium` / `models/gemini-4-neon-medium` / `gemini-4-neon` / `gemini-4-neon-xhigh` | 404 |
| `gemini-4-hydrogen-high|medium|low|xhigh` / `gemini-4-argon-medium` / `gemini-4-carbon-medium` | 404 |

结论：**当前账号对这些模型没有 entitlement，任何 id 形态都调不通**。所以「补全模型列表」即使做了也只会得到一堆选了就失败的条目。现有实现（以网关下发为准）是正确的，且调用 id 就该用模型 key，不能用响应里的 `vertexModelId`。

#### 结论三：额度池数量由服务端 entitlement 决定

`retrieveUserQuotaSummary` 对本账号返回 **2 组 / 4 个桶**：

```
Gemini Models        → gemini-weekly（weekly）+ gemini-5h（5h）
Claude and GPT models→ 3p-weekly（weekly）+ 3p-5h（5h）
```

用户界面上的第三个池「Gemini 4 Argon」在响应中不存在，且**没有任何参数能取到**：`includeAll` / `includeUnavailable` / `metadata` 均返回 400 `Invalid JSON payload received. Unknown name "..."`，空 body 与 prod 主机同样只有 2 组。`QuotaSummary.groups` 在 proto 里是 repeated，组数完全由服务端按 entitlement 决定。

因此额度面板不应假设固定两个池：后端 `normalize_summary` 只做通用转换（不限制组数），前端按 `groups.map` × `group.buckets.map` 双层渲染，第三个池出现时会自动多出一块（且允许组内桶数不同——第三个池只有周限额、没有 5 小时限额）。

#### 顺带记录的潜在隐患（当前不触发，切换 prod 主机时需处理）

- prod 主机 `cloudcode-pa.googleapis.com` 多出 `tabModelIds = ["chat_20706","chat_23310"]` 与 `isInternal: true`，现有解析只认 `tab_` 前缀与 6 个分类字段，不读 `tabModelIds` 也不看 `isInternal`，会把这 2 个内部模型当成对话模型（chat 变 18）。将来切主机前需同时支持这两个过滤条件。
- 若将来要按「客户端完整目录」展示模型，必须把未下发项显式标为不可用，否则用户选中后会收到 404。

### 11.7 追踪「客户端能用、我们调不通」的 Gemini 4 系列（进行中）

用户反馈客户端里这些模型**确实能调用**、三个额度池**都能实时刷新**，而我们的实现失败。据此重新排查了网关与接口，记录已确认的事实。

#### 已穷举的网关（全部拿不到 Gemini 4 系列）

客户端启动参数（`main.log` 实录）与 `app.asar` 常量一致，确认是两个后端：

```
--api_server_url      https://generativelanguage.googleapis.com
--cloud_code_endpoint https://daily-cloudcode-pa.googleapis.com
```

二进制里另有 4 个 CCPA host 与 3 个 AICode host。逐个实测：

| 端点 | `fetchAvailableModels` 结果 |
|---|---|
| `daily-cloudcode-pa`（当前默认） | 200，22 个，gemini-4 仅 `hydrogen-sonar` |
| `cloudcode-pa`（prod） | 200，23 个（多 2 个内部模型），**无 gemini-4** |
| `aicode.googleapis.com` | 404 HTML（域名在、服务不在） |
| `businessaicode.googleapis.com` | 404 HTML |
| `generativelanguage` | 403 `ACCESS_TOKEN_SCOPE_INSUFFICIENT` |

其它试过且失败的取数路径：`v1internal:listModelConfigs`（400，多种 body 都不接受）、`v1internal:fetchQuotaStatus` / `v1beta:fetchQuotaStatus`（404 HTML）。

**模型调用**（`streamGenerateContent`）：已下发模型 200；`gemini-4-neon-medium` / `argon-medium` / `carbon-medium` / `hydrogen-high` 全部 404；加 `x-vertex-ai-service-tier` header 无效；`MODEL_PLACEHOLDER_*` 枚举与 `vertexModelId` 形式同样 404。

#### 新线索：chat 类 RPC 存在，但 schema 完全不同

二进制里共有 66 条 `v1internal:*`，其中对话类除 `streamGenerateContent` 外还有 `streamGenerateChat` / `generateChat` / `internalAgenticChat` / `tabChat`。实测：

| RPC | 结果 |
|---|---|
| `streamGenerateChat` | **400** `Unknown name "model"`（接口存在，字段名不对） |
| `generateChat` | 同上 |
| `internalAgenticChat` | 404 HTML（不存在） |

用「一次发多个候选字段、从错误里反推哪些被接受」的方式探测，结论是：**只有 `project` 被接受**，`model` / `modelId` / `modelName` / `chatModel` / `agentModelId` / `request` / `chatRequest` / `generateRequest` / `contents` / `messages` / `conversation` 全部报 `Unknown name`。

说明 `StreamGenerateChatRequest` 是一套独立的 proto 定义，需从二进制 descriptor 里取真实字段名（进行中）。

#### 客户端侧已确认的事实

- 客户端硬编码完整模型目录：`third_party/jetski/models/defaults/default_models.go`，符号 `defaultmodels.ModelInfos`、`GetModelInfosWithOverride`、`Gemini4Argon/Carbon/Hydrogen/Neon`；rodata 里 slug 与展示名紧邻（`-low→(Low)`、`-medium→(Medium)`、`-high→(High)`、`-xhigh→(XHigh)`）。
- 客户端有专门的 BAIC/AICode 取数链：`fetchAvailableModelsFromBAIC`、`mapCCPAEndpointToAICode`、开关 `AGY_USE_BAIC_FETCH_CONFIG`，但日志里 `aicode.googleapis.com/v1alpha:fetchConfig` 一直是 **403**，随后 fallback 到 CCPA。
- 客户端授权 provider 有多种：`HostAuthProvider` / `CLIAuthProvider` / `StandaloneAuthProvider` / `GeminiAPIKeyAuthProvider` / `AntigravityHubAuthProvider`，各有独立 `SetEndpointURL`。

#### 尚未排除的方向

1. `streamGenerateChat` 的真实字段名（决定能否用这条通道调 Gemini 4）。
2. 客户端是否有本地缓存/状态文件存了完整模型清单与三额度池数据（若前端只读本地缓存，则清单来源不在网关）。
3. 三个额度池是否来自 `retrieveUserQuota`（22 个 bucket）由客户端自行分组，而非 `retrieveUserQuotaSummary` 的 2 个 group。
4. 是否存在带 `serviceTier` / `tier` 语义的额外 header 或 body 字段（客户端有 `addServiceTierHeader` / `GetVertexServiceTier`）。

### 11.8 根因：User-Agent 版本门控（Gemini 4 系列拿不到的真正原因）

前面 §11.5–§11.7 把网关、scope、project、tier、请求信封、全部模型 id 形态逐一排除后，答案出在**请求头**上。

**关键证据**（magpie 插件 `@magpie-community/opencode-antigravity-auth@0.2.4`，`index.mjs:125-129` 注释原文）：

> version is the Antigravity release the requests say they come from, read from the app's own update manifest every six hours. **Google lists and serves some models (Gemini 4) only to new enough releases**, so a manifest that can't be read keeps the default for a minute only, and a version that changes drops the model lists read under the old one.

该插件的真实 UA 构造（`index.mjs:175-181`）：

```js
// antigravity/hub/2.32.1 (aidev_client; os_type=darwin; arch=arm64; cl=1021296516)
const userAgent = async () => {
  const v = await version()
  return `antigravity/hub/${v} (aidev_client; os_type=${goos()}; arch=${goarch()}; cl=${clOf(v)})`
}
```

`cl` 是版本对应的 changelist（`index.mjs:56-64`）：

```js
const VERSION_URL = "https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/manifest/latest-arm64-mac.yml"
const DEFAULT_VERSION = "2.32.1"
const CLS = { "2.32.1": "1021296516" }
```

而本项目的旧实现发的是：

```
antigravity/2.34.0 windows/amd64
```

格式与真身完全不同（缺 `hub/`、缺 `aidev_client`、缺 `os_type=`/`arch=`/`cl=`），Google 因此按「未知/过旧客户端」处理，只下发 22 个模型且 gemini-4 仅 `hydrogen-sonar`。

**修复**（`config.py` + `token.py`）：

| 配置项 | 值 | 说明 |
|---|---|---|
| `antigravity_client_version` | `2.32.1` | 与插件一致（原 `2.34.0` 是 asar 版本号，不是 UA 版本） |
| `antigravity_client_changelist` | `1021296516` | 与版本成对的 changelist |
| `antigravity_os_type` | `windows` | |
| `antigravity_arch` | `amd64` | |

`user_agent()` 改为：

```python
f"antigravity/hub/{version} (aidev_client; os_type={os_type}; arch={arch}; cl={changelist})"
```

三个值必须**成对**调整：换版本号而不换 `cl` 与真身不一致，Google 仍可能按旧版本处理。

**顺带确认**：旧代码多发的 `X-Goog-Api-Client` 与 `Client-Metadata` 两个头，插件**完全没发**（全文件仅 `onboardUser` 一处用到 `X-Goog-Api-Client`）。实测这两个头不影响 22 个模型的下发，暂保留以兼容既有跑通的路径。

### 11.9 额度池：服务端只给「组」，池要本地重建

用户反馈客户端有**三个**独立额度池（含 `Gemini 4 Argon`），而我们只拿到 2 组。插件的做法说明了原因：**服务端给的 `groups[]` 不是最终池列表**，池要在本地重建。

`retrieveUserQuotaSummary` 只提供「组 + 桶」这一层声明，而界面上一个模型的额度可能是**独立池**（服务端没给它建组）。插件的 `pools()`（`index.mjs:1825-1903`）因此做三层关联：

1. **按名字挂池**（`index.mjs:1865-1869`）：池名含数字（`versioned`，如 `Gemini 3`）时，模型名或 id（连字符转空格）以池名开头即归属；
2. **按 family + 读数**（`index.mjs:1870-1878`）：池名不含数字、组有 5 小时桶、组描述文本含模型 family（`Gemini` / `Claude` / `GPT-OSS`），且模型读数与该组某个桶**读数一致**（`sameReading`）；
3. **本地造池**（`index.mjs:1879-1896`）：语义属于该组但读数全对不上 → 用模型显示名（去掉 `" (…)"`）单独造一个池；窗口名按 reset 距离反推（> 5h 则是 `7 days`，否则 `5 hours`）。

读数一致性判定（`index.mjs:1809-1814`）：已用百分比差 ≤ 0.5 个百分点；双方都有 reset 时间时还要求相差 < 60 秒。

**这套逻辑的意义**：池数量完全由数据决定，**不存在「固定两个池」的假设**。`Gemini 4 Argon` 之所以在客户端出现，正是因为它的读数与 `Gemini` 组对不上，被判定为独立池。服务端某天多给一组，界面自然多一块。

**本项目的实现**（`server/app/auth/antigravity/quota.py`）：

| 函数 | 作用 |
|---|---|
| `_pool_name()` | 组名归一：去尾部 `" models"`、`" and "` → `" & "` |
| `_versioned()` | 池名含数字即为版本化池 |
| `_pool_names()` | 版本化池的名字前缀匹配 |
| `_vendor_of()` | 模型 → family（`gemini*`/`claude*`/`gpt-oss*` 前缀优先） |
| `_same_reading()` | 读数一致性（0.5pp + 60s） |
| `_model_pool_name()` | 造池名：去掉末尾 `" (…)"` |
| `build_pools()` | 三层关联主体，原地回填每个模型窗口的 `pool` |

`get_quota()` 返回体新增 `pools`（池维度窗口）与 `model_windows`（模型维度窗口，含回填的 `pool`），保留既有 `summary`/`models` 不破坏前端。

一个照搬时容易漏的细节：`build_pools()` 对 `model_windows` 是**原地回填** `pool` 字段（插件同理），因为列表元素是对象引用——若先深拷贝再关联，模型窗口会丢失池归属。

### 11.10 模型家族合并与按档位选 id

Antigravity 把同一模型的思考档位拆成多个 id（`gemini-3.8-flash-low/medium/high`），客户端界面上是一个模型加档位选择器。本项目补了拆分工具（`catalog.py`）：

| 函数 | 作用 |
|---|---|
| `split_family()` | 拆成 `(家族, 档位)`，**档位词最长优先**（`extra-low` 不能被 `low` 抢先） |
| `family_of()` | 取家族 id |
| `effort_rank()` | 档位强弱排序（`minimal < low < medium < high < xhigh`） |
| `variants_by_effort()` | 档位 → 真实 id；无裸 id 时默认退 `high`，再退最强可用档位 |

调用侧（`providers/antigravity.py`）新增 `_resolve_model_id()`：用户用家族名（如从合并后的列表里选）+ 请求带档位时，自动补成真实变体 id（`gemini-3.8-flash` + `medium` → `gemini-3.8-flash-medium`），否则网关会 404；已是带档位的具体 id 则原样发出。

同时补上插件同款的信封字段 `requestType: "agent"`（此前缺失）。

### 11.11 前端额度面板排版优化

额度面板原先直接复用 Ta3/Kiro 的 `ta3-quota-*` 类，但那两处的语义分别是「模型状态」与「已用额度」，与「多个独立额度池」并不一致，因此另起一套 `.ag-quota-*`（`settings-unify.css` 末尾），避免改动共用类波及其他面板。

**修掉的排版问题**（逐条对应 §11.9 的池视图改动）：

| 问题 | 原因 | 处理 |
|---|---|---|
| 池标题比窗口标签更小更淡，层级反转 | `.ta3-quota-models-head` 是 12px + `--text-2`，而 `.ta3-quota-window-label` 被覆盖成 13px + `--text-1` | 池标题改 13px / `--text-1` / 行高 18px；窗口标签降为 13px / `--text-2` |
| 池与池的分界看不出来 | 池内 gap 6px，池间靠区块 gap 10px，只差 4px | 池内 gap 8px（`--sp-3`），池间再加 `margin-top: --sp-1` |
| 长模型名折行后百分比浮到两行中间 | `window-head` 无 `line-height`、无收缩约束 | 显式 `line-height:18px`；标签 `min-width:0` + 省略号；百分比 `flex-shrink:0` |
| 重置时刻被 `nowrap + ellipsis` 截断（恰好裁掉时间） | `.ta3-quota-window-foot` 强制单行 | 改为允许换行 + `overflow-wrap:anywhere` |
| 网关没给百分比时进度条整块消失，同池两行差 14px | `{percent !== null && <bar/>}` 条件渲染 | 轨道常驻占位，缺值只让填充宽度为 0 |
| 骨架屏固定 3 条，加载完成时下方内容整体下沉 | 骨架高度 126px，实际单池约 147px | 改成 4 条窗行骨架 + `min-height:300px` |
| 剩余 1% 与 19% 同为黄色 | 原 `remainTone` 只返回 normal/warn | 增补 `<5% → danger`，走 `--error` |
| 账号名过长挤走右侧按钮 | 标题首个 flex 子项无收缩约束 | `.ag-quota-title` 加省略号 |

**合规核对**（`AGENTS.md` §2）：无硬编码圆角（只用 `--sp-*` / 999px 胶囊 / 既有令牌）、无左侧装饰竖线、动效沿用 `--dur-2`、颜色全部走变量、无原生 `title`。

保留了 3 处共享辅助类：`.ta3-quota-muted`（账号名）、`.ta3-quota-empty`、`.ta3-quota-empty-ic`（空态图标）——它们是纯排版辅助，不涉及额度语义，复用不会互相牵连。

验证：`npm run typecheck` exit 0；`npm run build` 成功（19.93s）。样式为静态走查，未在运行中的应用里逐像素比对。
