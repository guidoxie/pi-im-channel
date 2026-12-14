# pi-im-channel

> 一套**双侧可插拔的 IM ↔ 本地项目/工作区 Agent 通道**：把企业微信 / 钉钉 / 飞书机器人接到本机项目目录上的 Agent，既可作为**独立本地服务**运行，也可作为 **TypeScript 库**嵌入。

- **一个机器人 = 一个本地项目**：每个机器人绑定一个 `workspaceDir`，项目行为由目录内的 `AGENTS.md` / `CLAUDE.md` 定义。
- **左右两侧均可插拔**：IM 平台实现 `ChannelAdapter`，Agent 引擎实现 `AgentRunner`，中间核心零改动复用。
- **开箱即用**：内置企业微信 / 钉钉 / 飞书适配器、本地 Web 管理台，以及基于 `pi` CLI 的[默认 AgentRunner](#默认-agentrunnerpiclirunner)。

## 目录

- [架构概览](#架构概览)
- [快速上手](#快速上手)
- [平台接入](#平台接入)
  - [平台能力对比](#平台能力对比)
  - [企业微信](#企业微信-wecom)
  - [钉钉](#钉钉-dingtalk)
  - [飞书](#飞书-feishu)
  - [用户名与群名获取](#用户名与群名获取)
  - [外部群支持差异](#外部群支持差异)
- [会话与内置命令](#会话与内置命令)
- [默认 AgentRunner：PiCliRunner](#默认-agentrunnerpiclirunner)
- [作为 TypeScript 库使用](#作为-typescript-库使用)
- [构建与测试](#构建与测试)

---

## 架构概览

采用**端口与适配器架构（Ports & Adapters）**：核心层只维护「聊天窗口 → 项目会话」的逻辑绑定，会话的物理存储完全交由 `AgentRunner` 决定。

```mermaid
flowchart LR
    subgraph LEFT["左侧 · IM 适配器 (src/channels/)"]
        direction TB
        CHAT["IM 聊天窗口<br/>单聊 / 群聊 · chatId"]
        ADAPTER["ChannelAdapter<br/>wecom · dingtalk · feishu"]
        CM["ChannelManager<br/>+ ChannelRegistry"]
        WEB["本地 Web 管理台<br/>127.0.0.1:3456 · REST"]
        CHAT -- "长连接 / Stream" --> ADAPTER --> CM
    end

    subgraph CORE["中间 · 平台无关核心 (src/runtime/ · src/store/)"]
        direction TB
        ORCH["ChannelOrchestrator<br/>/bind · /unbind · /new · 队列"]
        SM["SessionManager<br/>单窗口 1:1 独占绑定"]
        STATE[("data/sessions-state.json<br/>逻辑绑定关系")]
        LOGS[("data/logs/<br/>JSONL 运行日志")]
        ORCH --> SM --> STATE
        ORCH --> LOGS
    end

    subgraph RIGHT["右侧 · Agent 执行器 (src/runners/)"]
        direction TB
        RUNNER["AgentRunner<br/>默认 PiCliRunner"]
        SANDBOX["pi CLI 隔离沙箱<br/>--no-mcp · -e guard · 禁用 bash"]
        STORE[("会话物理存储<br/>data/sessions/&lt;ws&gt;/<br/>或 DB / 远端 API")]
        RUNNER -- "spawn --mode json" --> SANDBOX
        SANDBOX -- "追加 JSONL" --> STORE
        RUNNER -- "listSessions / 摘要" --> STORE
    end

    CM -- "onMessage(msg, reply)" --> ORCH
    WEB -- "管理机器人 / 解绑" --> ORCH
    ORCH -- "run / listSessions" --> RUNNER
```

| 层 | 目录 | 职责 |
| --- | --- | --- |
| **左侧 IM 通道层** | `src/channels/<platform>/` | 内置企业微信、钉钉、飞书适配器；新平台只需实现 `ChannelAdapter` 并注册 |
| **中间核心** | `src/runtime/`、`src/store/`、`src/web/` | 多机器人生命周期、会话绑定、同会话串行 + 跨会话并发队列、JSONL 日志、零外部 CDN 的 Web 管理台 |
| **右侧 Agent 执行层** | `src/runners/` | 默认 `PiCliRunner` 调用本机 `pi --mode json` + 内置守卫扩展；自研引擎只需实现 `AgentRunner` |

> [!NOTE]
> 高清版架构图：[docs/diagrams/architecture-overview.html](./docs/diagrams/architecture-overview.html)

---

## 快速上手

**环境要求**

- Node.js >= 20（推荐 22 / 24）
- 本机已安装并完成认证的 `pi` CLI（默认 `PiCliRunner` 使用 `pi --mode json`）

**安装并启动**

```bash
npm install
npm run dev        # 打开 http://127.0.0.1:3456
```

然后在管理台点击 **「+ 绑定项目机器人」** → 选择平台 → 扫码或手动填写凭证 → 填写项目目录（可先用 `./examples/sample-qa-project` 并点击 **「检测目录」**）→ 启用长连接，即可在 IM 中 `@机器人` 提问。

**环境变量**

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `IM_CHANNEL_PORT` | `3456` | Web 管理台端口（固定监听 `127.0.0.1`） |
| `IM_CHANNEL_DATA_DIR` | `./data` | 运行数据目录（`bots.json`、`sessions/`、`logs/` 等，已被 Git 忽略） |
| `IM_CHANNEL_MAX_CONCURRENCY` | `3` | 跨会话全局最大并发数 |
| `IM_CHANNEL_RUN_TIMEOUT_MS` | `180000` | 单次 Agent 调用超时（毫秒） |

---

## 平台接入

### 平台能力对比

| | 企业微信 `wecom` | 钉钉 `dingtalk` | 飞书 `feishu` |
| --- | --- | --- | --- |
| **接入形态** | 智能机器人（API 长连接） | 企业内部应用机器人（Stream） | 企业自建应用机器人（WebSocket） |
| **扫码绑定** | ✅ | ✅ | ✅（支持 Lark 海外） |
| **流式回复** | ✅ 原生流式消息 | AI 卡片打字机，失败降级 Markdown | CardKit 卡片打字机，无权限降级 Markdown 卡片 |
| **主动推送** | ✅ 已互动过的单聊 / 群聊 | ✅ `staffId` / `openConversationId` | ✅ `chat_id` / `open_id` / `union_id` / 邮箱 / `user_id` |
| **需要公网 IP** | 否 | 否 | 否 |
| **外部群** | ❌ | ❌ | ✅ 需申请权限并发布 |

三个平台都支持单聊与群聊 `@机器人`，以及 [`/bind`、`/unbind`、`/new`](#会话与内置命令) 会话命令。主动推送可通过机器人卡片上的 **「主动推送」**、`POST /api/bots/:id/send` 或 `im.sendMessage(...)` 触发。

### 企业微信 (`wecom`)

- **扫码绑定**：点击「生成绑定二维码」，企业微信手机端扫码确认，自动获取 `Bot ID + Secret`。
- **手动填写**：切换到「手动填写」，填入企业微信后台创建的智能机器人 `Bot ID` 与 `Secret`。
- **主动推送**：可向已互动过的单聊或群聊推送 Markdown / 文本消息。

### 钉钉 (`dingtalk`)

- **扫码绑定（推荐）**：手机钉钉扫码确认创建/授权机器人（无组织内创建应用权限时，创建过程中会自动发起审批，审批人通过后即可创建成功），自动回填 `Client ID` / `Client Secret` 并启用 Stream 模式。
- **消息兼容**：纯文本、`richText` 富文本、语音转写文本。
- **主动推送**：单聊传用户 `staffId`（`oToMessages/batchSend`），群聊传 `openConversationId`（`cid...`，`groupMessages/send`）。

<details>
<summary><b>手动创建应用与凭证字段</b></summary>

在钉钉开放平台创建企业内部应用 → 添加「机器人」能力 → 消息接收模式设为 **Stream 模式**（无需公网 IP / 域名）→ 发布版本，然后在「手动填写」中录入：

| 字段 | 是否必填 | 说明 |
| --- | --- | --- |
| Client ID (AppKey) | 必填 | |
| Client Secret (AppSecret) | 必填 | |
| Robot Code | 可选 | 留空默认与 Client ID 相同 |
| AI 卡片模板 ID | 可选 | 填写卡片平台创建的 AI 卡片模板 ID，并开通 `Card.Instance.Write` / `Card.Streaming.Write` 后启用打字机流式卡片；留空或接口失败时降级为 `sessionWebhook` Markdown 回复 |
| AI 卡片内容变量名 | 可选 | 留空默认 `content` |

</details>

### 飞书 (`feishu`)

- **扫码绑定（推荐）**：手机飞书扫码确认创建/授权个人助手应用，自动回填 `App ID` / `App Secret`（海外 Lark 租户自动回填 `domain: lark`）。
- **消息兼容**：纯文本与 `post` 富文本。
- **流式输出**：使用飞书 CardKit v1 卡片打字机渲染；未开通 `cardkit:card:write` 时降级为 Markdown 互动卡片。
- **主动推送**：支持 `chat_id`（`oc_...`）、`open_id`（`ou_...`）、`union_id`（`on_...`）、邮箱或 `user_id`，自动识别 `receive_id_type`。

<details>
<summary><b>手动创建应用与凭证字段</b></summary>

在飞书开放平台创建企业自建应用 → 添加「机器人」能力 → 开通 `im:message`、`im:message:send_as_bot`（流式卡片需 `cardkit:card:write`）→ 在「事件与回调」中选择 **使用长连接接收事件** 并订阅 `im.message.receive_v1`（无需公网 IP / 域名）→ 发布版本，然后在「手动填写」中录入：

| 字段 | 是否必填 | 说明 |
| --- | --- | --- |
| App ID | 必填 | `cli_...` |
| App Secret | 必填 | |
| 服务区域 | 可选 | 留空默认 `feishu` 国内版；海外填 `lark`，或自定义 `https://` OpenAPI 域名 |

</details>

### 用户名与群名获取

管理台会自动解析并缓存用户姓名与群名（`<dataDir>/entity-names.json`），可在会话记录弹窗点击 **「同步昵称与群名」**（`POST /api/bots/:id/names/refresh`）强制刷新，也可为任意用户 / 群设置**手动备注名**（优先级最高）。

| 平台 | 用户名 | 群名 |
| --- | --- | --- |
| **企业微信** | 回调不含姓名。需在机器人高级配置补充 **企业 CorpID (`corpId`)** 与 **自建应用 Secret (`corpSecret`)**，通过 `GET /cgi-bin/user/get` 查询；自建应用需配置**可见范围**与**企业可信 IP 白名单**（本地动态 IP 建议直接用手动备注名） | 平台无普通群名查询 API，请手动设置备注名 |
| **钉钉** | ① 回调字段 `senderNick`（免权限）<br>② 兜底调用 `POST /topapi/v2/user/get`（需通讯录成员读取权限） | ① 回调字段 `conversationTitle`（免权限）<br>② 场景群调用 `POST /topapi/im/chat/scenegroup/get` |
| **飞书** | 事件仅含 `open_id` / `user_id`。优先调用 `POST /open-apis/contact/v3/users/basic_batch`（不受 `41050` 可见范围限制），失败降级 `GET /open-apis/contact/v3/users/:id`。**推荐开通 `contact:user.basic_profile:readonly`（或 `contact:user.base:readonly`）并发布版本**（扫码创建的应用默认未开通） | `GET /open-apis/im/v1/chats/:chat_id` 取 `data.name`。扫码应用默认可用；手动应用如报 `99991672`，开通 `im:chat:readonly`（或 `im:chat`）并发布 |

### 外部群支持差异

> [!WARNING]
> 如需把机器人拉入外部群 / 客户群 / 跨组织群，目前**只有飞书**原生支持。

| 平台 | 外部群 | 说明 |
| --- | --- | --- |
| **企业微信** | ❌ 不支持 | 智能机器人仅支持本企业内部单聊与内部群聊，不能加入含微信用户的客户群、外部群、互联群或上下游群（无添加入口，也不下发回调） |
| **钉钉** | ❌ 不支持 | 企业内部应用机器人限定同企业内部群；Stream 只是传输通道，无法绕过。外部群仅支持自定义 Webhook 机器人或第三方企业应用 / 酷应用 |
| **飞书** | ✅ 支持 | 需满足下方配置清单 |

<details>
<summary><b>飞书机器人接入外部群配置清单</b></summary>

1. **企业主体认证**：飞书组织需完成企业认证（未认证或部分个人版无法开启对外共享）。
2. **开启「对外共享」并发布版本**：
   - 开发者后台 → **应用发布 → 版本管理与发布 → 创建版本**；
   - 勾选 **对外共享能力 / 允许机器人被添加到外部群中使用**（如需外部用户私聊，同时勾选「允许外部用户与机器人单聊」）；
   - 提交审核并发布（确认应用可用范围覆盖操作成员）。
3. **申请接口权限**：
   - 消息收发：`im:message`、`im:message:send_as_bot`、`im:message.group_at_msg:readonly`（流式卡片需 `cardkit:card:write`）；
   - 群信息：`im:chat:readonly`（或 `im:chat`）；
   - 用户名：`contact:user.basic_profile:readonly`（跨租户外部成员受通讯录隔离影响可能仍取不到姓名，可手动设置备注名）。
4. **群管理设置**：若外部群开启「仅群主和群管理员可添加群成员」，需由群主或管理员拉机器人入群。

</details>

---

## 会话与内置命令

每个聊天窗口 `(botConfigId, chatId)` 同一时刻最多绑定一个项目会话，且**同一项目会话只能被一个窗口独占**；无空闲自动超时，绑定只通过命令或机器人变更/删除维护。

| 命令 | 作用 |
| --- | --- |
| （普通消息） | 未绑定时自动新建会话并绑定；已绑定时在原会话中追加 |
| `/bind` | 列出当前项目最近 10 条会话，标注 `[当前]` / `[已占用]` |
| `/bind <序号>` | 切换到指定会话并回显本地摘要（标题、轮数、最近活跃时间、最后一轮问答）；已被其他窗口占用时拒绝 |
| `/unbind` | 解除当前窗口的绑定并释放占用 |
| `/new` | 解绑并在下一条消息时开启全新对话 |

```mermaid
stateDiagram-v2
    [*] --> Unbound
    Unbound: 未绑定会话
    Snapshot: 已列举候选列表（top 10）
    Guard: 独占绑定校验
    Active: 已绑定项目会话（1:1 独占）
    Rejected: 拒绝绑定（原状态不变）

    Unbound --> Active: 普通消息 / 新建会话
    Unbound --> Snapshot: /bind
    Active --> Snapshot: /bind
    Snapshot --> Guard: /bind 序号
    Unbound --> Guard: /bind 序号（直接）
    Guard --> Active: 空闲 · 回显摘要
    Guard --> Rejected: 已被其他窗口占用
    Rejected --> Snapshot: /bind 重新列举
    Active --> Active: 普通消息（原地追加）
    Active --> Unbound: /unbind · /new
```

> [!NOTE]
> 高清版状态图：[docs/diagrams/command-state-machine.html](./docs/diagrams/command-state-machine.html)

---

## 默认 AgentRunner：PiCliRunner

独立服务默认使用内置的 `PiCliRunner`（`src/runners/pi-cli-runner.ts`）作为 Agent 执行器。以下行为均属于该默认实现；通过 `createImChannel({ runner })` 替换为[自定义 Runner](#作为-typescript-库使用) 后，执行、沙箱与会话存储方式由自定义 Runner 自行决定。

- **调用方式**：以子进程运行本机 `pi --mode json`，按 LF 逐行解析 JSON 事件并流式回传。
- **会话存储**：会话文件隔离存放在 `<dataDir>/sessions/<workspaceKey>/`，不读写 `~/.pi/agent/sessions/`；`/bind` 的会话列表与摘要直接本地解析这些 `.jsonl`，不消耗 Token。
- **环境隔离**：始终传入 `--no-mcp --no-skills --no-extensions --no-prompt-templates --no-themes`，不继承宿主机 `~/.pi/agent` 中的个人配置。
- **路径沙箱**：通过 `-e` 挂载仓库内置的 `guard-extension.ts`，对所有路径参数做 `realpath` 校验，锁定在 `workspaceDir` 内，防止 `../` 与软链接逃逸。

### 权限预设（`permissionProfile`）

每个机器人可选择一档预设，**三档均禁止 `bash`**：

| 预设 (`permissionProfile`) | 允许的工具 | 适用场景 |
| --- | --- | --- |
| `readonly`（默认） | `read` `grep` `find` `ls` | 知识库问答、文档检索、代码阅读 |
| `scripts` | 上述 + `run_workspace_script` | 只执行 `<workspaceDir>/scripts/` 下 `.py` / `.js` / `.mjs` / `.sh` 白名单脚本（`execFile` + `shell: false`，15s 超时，清洗环境变量） |
| `workspace_rw`（需手动勾选确认） | 上述只读工具 + `edit` `write` | 读写都严格限制在 `workspaceDir` 内 |

---

## 作为 TypeScript 库使用

| 入口 | 导出 |
| --- | --- |
| `pi-im-channel` | 无头核心：`createImChannel`、`ChannelAdapter`、`AgentRunner` 等全部接口与内置适配器 |
| `pi-im-channel/web` | 可选 Web 管理台：`createWebServer`、`WebServer` |

<details>
<summary><b>示例 1：新增自定义 IM 平台适配器</b></summary>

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

注册后，Web 管理台会根据 `/api/channels` 元数据自动渲染新平台的凭证表单。

</details>

<details>
<summary><b>示例 2：接入 <code>@earendil-works/pi-agent-core</code> 自定义 AgentRunner</b></summary>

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

会话的物理存储（本地文件、数据库、内存或远端服务）完全由自定义 Runner 决定。

</details>

---

## 构建与测试

```bash
npm run dev     # tsx 启动本地服务（http://127.0.0.1:3456）
npm run build   # 编译 TypeScript 到 dist/
npm start       # 运行编译产物 dist/index.js
npm test        # 运行全部单元测试
```
