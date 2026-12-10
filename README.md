# pi-im-channel

一套**双侧可插拔的 IM ↔ 本地项目/工作区 Agent 通道**，同时作为独立本地服务与可复用的 TypeScript 库发布。

- **左侧可插拔 IM 通道层（`ChannelAdapter` + `ChannelRegistry`）**：内置**企业微信长连接 + 扫码绑定适配器（`wecom`）**、**钉钉 Stream 长连接 + AI 卡片流式适配器（`dingtalk`）**与**飞书长连接 + CardKit 流式卡片适配器（`feishu`）**；后续接入 Telegram、Slack 等仅需实现 `ChannelAdapter` 并注册。
- **中间平台无关核心**：多机器人生命周期管理、`(botId, chatId)` 到项目会话的单窗口 1:1 独占逻辑绑定（支持 `/bind`、`/unbind`、`/new`）、同会话串行 + 跨会话并发队列、结构化 JSONL 运行日志、零外部 CDN 的本地 Web 管理台（`127.0.0.1:3456`）。
- **右侧可插拔 Agent 执行层（`AgentRunner`）**：由执行器自主决定会话物理存储与列举方式；Phase 1 默认内置 `PiCliRunner`（调用本机 `pi --mode json` + 仓库内置安全守卫扩展 `guard-extension.ts`，会话隔离存放在 `<dataDir>/sessions/`，不读写 `~/.pi/agent/sessions/`）；后续基于 `@earendil-works/pi-agent-core` 自研 Agent 时仅需实现约 30 行 `AgentRunner` 适配器。

---

## 快速上手

### 1. 环境准备

- Node.js >= 20（推荐 Node 22/24）
- 本机已安装并配置好认证的 `pi` CLI（默认 `PiCliRunner` 使用 `pi --mode json`）

### 2. 安装与启动

```bash
npm install
npm run dev
```

启动后访问本地管理台：`http://127.0.0.1:3456`

常用环境变量：

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `IM_CHANNEL_PORT` | `3456` | 本地 Web 管理台端口（固定监听 `127.0.0.1`） |
| `IM_CHANNEL_DATA_DIR` | `./data` | 运行数据目录（`bots.json`、`sessions/`、`logs/`） |
| `IM_CHANNEL_MAX_CONCURRENCY` | `3` | 跨会话全局最大并发数 |
| `IM_CHANNEL_RUN_TIMEOUT_MS` | `180000` | 单次 Agent 调用超时时间（毫秒） |

---

## 企业微信扫码绑定与主动推送

1. 在管理台点击 **「+ 绑定项目机器人」**，选择平台 **企业微信 (wecom)**：
   - **扫码绑定**：点击「生成绑定二维码」，用企业微信手机端扫码确认，自动获取 `Bot ID + Secret`。
   - **手动填写**：也可切换「手动填写」标签页，填入企业微信后台创建的智能机器人 `Bot ID` 与 `Secret`。
2. 填写绑定的本地项目目录（可先填入 `./examples/sample-qa-project` 并点击 **「检测目录」**）。
3. 启用长连接后，可在单聊/群聊 `@机器人` 中直接提问；内置命令支持 `/bind` 查看并切换当前项目下的历史会话、`/unbind` 解除绑定、`/new` 开启全新对话。
4. 点击机器人卡片上的 **「主动推送」** 或调用 `POST /api/bots/:id/send` / `im.sendMessage(...)`，即可向已互动过的单聊或群聊主动推送 Markdown/文本消息。

---

## 钉钉机器人（Stream 长连接 + 扫码绑定 + AI 卡片流式回复）

1. 在管理台点击 **「+ 绑定项目机器人」**，选择平台 **钉钉 (dingtalk)**：
   - **扫码绑定（推荐）**：点击「生成绑定二维码」，用手机钉钉扫码确认创建/授权机器人（需具备组织内创建应用的权限），自动回填 `Client ID` 与 `Client Secret` 并启用 Stream 模式。
   - **手动填写**：也可在钉钉开放平台创建企业内部应用、添加「机器人」能力并将消息接收模式设为 **Stream 模式**（无需公网 IP / 域名），发布版本后切换「手动填写」录入凭证：
     - **Client ID (AppKey)** 与 **Client Secret (AppSecret)**（必填）；
     - **Robot Code**（可选，留空默认与 Client ID 相同）；
     - **AI 卡片模板 ID**（可选）：填写钉钉卡片平台创建的 AI 卡片模板 ID（并开启 `Card.Instance.Write` / `Card.Streaming.Write` 权限）后，自动启用打字机流式卡片回复；留空或卡片接口失败时自动降级为 `sessionWebhook` Markdown 回复；
     - **AI 卡片内容变量名**（可选，留空默认 `content`）。
2. 启用长连接后，支持单聊/群聊 `@机器人`（兼容纯文本、`richText` 富文本、语音转写文本），以及 `/bind`、`/unbind`、`/new` 会话管理命令。
3. 支持主动推送消息：单聊传入用户 `staffId`（调用 `oToMessages/batchSend`），群聊传入 `openConversationId`（`cid...`，调用 `groupMessages/send`）。

---

## 飞书机器人（WebSocket 长连接 + 扫码绑定 + CardKit 流式卡片）

1. 在管理台点击 **「+ 绑定项目机器人」**，选择平台 **飞书 (feishu)**：
   - **扫码绑定（推荐）**：点击「生成绑定二维码」，用手机飞书扫码确认创建/授权个人助手应用，自动回填 `App ID` 与 `App Secret`（海外 Lark 租户会自动回填 `domain: lark`）。
   - **手动填写**：也可在飞书开放平台创建企业自建应用、添加「机器人」能力、开通 `im:message` / `im:message:send_as_bot`（流式打字机卡片需开通 `cardkit:card:write`），在「事件与回调」中选择 **使用长连接接收事件** 并订阅 `im.message.receive_v1`（无需公网 IP / 域名），发布版本后切换「手动填写」录入凭证：
     - **App ID**（`cli_...`）与 **App Secret**（必填）；
     - **服务区域**（可选，留空默认 `feishu` 国内版，海外版填 `lark` 或自定义 `https://` OpenAPI 域名）。
2. 启用长连接后，支持单聊/群聊 `@机器人`（兼容纯文本与 `post` 富文本），以及 `/bind`、`/unbind`、`/new` 会话管理命令；流式输出自动使用飞书 CardKit v1 卡片打字机渲染，若未开通 `cardkit:card:write` 权限则自动降级为 Markdown 互动卡片回复。
3. 支持主动推送消息：传入会话 `chat_id`（`oc_...`，单聊/群聊通用）、用户 `open_id`（`ou_...`）、`union_id`（`on_...`）、邮箱或 `user_id`，适配器自动识别 `receive_id_type` 并发送 Markdown 互动卡片或纯文本。

---

## 三档安全权限预设（`permissionProfile`）

`PiCliRunner` 强制隔离宿主机 `~/.pi/agent` 个人全局扩展/MCP/技能，并挂载内置 `guard-extension.ts` 路径沙箱（校验 `realpath` 防止 `../` 与软链接逃逸，**始终禁止 `bash`**）：

1. **`readonly`（默认）**：仅允许 `read, grep, find, ls`，适合知识库问答、文档检索与代码阅读咨询。
2. **`scripts`**：`read, grep, find, ls` + 受限 `run_workspace_script`（仅允许 `execFile(..., { shell: false })` 执行 `<workspaceDir>/scripts/` 下 `.py`/`.js`/`.mjs`/`.sh` 白名单脚本，15s 超时且清洗环境变量）。
3. **`workspace_rw`（需手动勾选确认）**：允许 `read, grep, find, ls, edit, write`，读写均严格锁定在 `workspaceDir` 内，仍禁用任意 `bash`。

---

## 作为 TypeScript 库扩展

### 示例 1：新增自定义 IM 平台适配器

```ts
import {
  createImChannel,
  WeComAdapter,
  type ChannelAdapter,
  type BotConfig,
  type ChannelCallbacks,
} from "pi-im-channel";

class CustomImAdapter implements ChannelAdapter {
  readonly platform = "my-im";
  readonly displayName = "自定义 IM";
  readonly credentialFields = [
    { key: "appId", label: "App ID", type: "text" as const, required: true },
    { key: "appSecret", label: "App Secret", type: "password" as const, required: true },
  ];

  validateCredentials(credentials: Record<string, string>): string | null {
    if (!credentials.appId || !credentials.appSecret) {
      return "请填写 App ID 和 App Secret";
    }
    return null;
  }

  createConnection(bot: BotConfig, callbacks: ChannelCallbacks) {
    return {
      start() {
        callbacks.onStatusChange({ state: "connected" });
        // 监听平台消息后，构造 InboundMessage 与 ReplyStreamHandle 并调用 callbacks.onMessage(...)
      },
      stop() {
        callbacks.onStatusChange({ state: "stopped" });
      },
    };
  }
}

const app = createImChannel({
  adapters: [new WeComAdapter(), new CustomImAdapter()],
});
await app.start();
```

### 示例 2：接入 `@earendil-works/pi-agent-core` 自定义 `AgentRunner`

```ts
import {
  createImChannel,
  type AgentRunner,
  type AgentRunRequest,
  type AgentRunResult,
} from "pi-im-channel";

class PiAgentCoreRunner implements AgentRunner {
  readonly name = "pi-agent-core";

  async checkHealth() {
    return { ok: true, detail: "in-process pi-agent-core" };
  }

  // 可选：实现 listSessions(workspaceDir) 后即可自动支持 /bind 列举与切换项目会话
  // async listSessions(workspaceDir: string) { ... }

  async run(req: AgentRunRequest): Promise<AgentRunResult> {
    const startedAt = Date.now();
    // 在此构造并运行基于 @earendil-works/pi-agent-core 的自定义 Agent Loop
    // 流式输出时调用 req.onTextDelta?.(delta, accumulated)
    // 工具执行时调用 req.onToolStart?.(name, args) / req.onToolEnd?.(name, isError)
    const replyText = `Handled in ${req.bot.workspaceDir}: ${req.prompt}`;
    req.onTextDelta?.(replyText, replyText);

    return {
      text: replyText,
      toolsUsed: [],
      durationMs: Date.now() - startedAt,
      stopReason: "stop",
    };
  }
}

const channel = createImChannel({
  runner: new PiAgentCoreRunner(),
});
await channel.start();

// 如需同时挂载可选的本地 Web 管理台，从子入口 pi-im-channel/web 按需引入：
// import { createWebServer } from "pi-im-channel/web";
// const web = createWebServer(channel, { port: 3456 });
// await web.start();
```

---

## 构建与测试

```bash
npm run build   # 编译 TypeScript 到 dist/
npm test        # 运行全部单元测试
```
