# pi-im-channel

> 把企业微信、钉钉、飞书机器人连接到本机项目上的 AI Agent，在聊天窗口里就能直接与项目 Agent 对话。既可作为**本地服务**开箱运行，也可作为 **TypeScript 库**嵌入自己的项目。

- **多平台接入，无需公网 IP**：支持企业微信、钉钉、飞书，均采用长连接，支持扫码快速绑定、流式回复与主动推送。
- **一个机器人绑定一个项目**：每个机器人对应本机一个项目目录，通过目录内的 `AGENTS.md` / `CLAUDE.md` 定义项目上下文与规则。
- **独立会话管理**：每个聊天窗口独立维护会话，支持通过 `/bind`、`/unbind`、`/new` 查看和切换历史对话。
- **开箱即用，按需扩展**：内置可选的本地 Web 管理台与基于 `pi` CLI 的[默认执行器](#默认执行器piclirunner)；作为库使用时，IM 平台与 Agent 引擎均可替换为自定义实现。

## 目录

- [架构概览](#架构概览)
- [快速上手](#快速上手)
- [平台接入](#平台接入)
  - [平台能力对比](#平台能力对比)
  - [企业微信](#企业微信-wecom)
  - [钉钉](#钉钉-dingtalk)
  - [飞书](#飞书-feishu)
  - [用户名与群名](#用户名与群名)
  - [外部群支持差异](#外部群支持差异)
- [会话与内置命令](#会话与内置命令)
- [默认执行器：PiCliRunner](#默认执行器piclirunner)
- [作为 TypeScript 库使用](#作为-typescript-库使用)
- [常用命令](#常用命令)

---

## 架构概览

项目采用**左、中、右三层解耦**设计：左侧对接各 IM 平台，中间负责消息调度、会话绑定与用户名/群名解析，右侧调用 Agent 引擎。会话内容具体存在哪里（本地文件、数据库或远端服务），由右侧执行器自行决定。

```mermaid
flowchart LR
    subgraph LEFT["左侧 · IM 通道层"]
        direction TB
        CHAT["IM 单聊 / 群聊"]
        ADAPTER["IM 适配器<br/>企业微信 · 钉钉 · 飞书"]
        CHAT -- "长连接收发" --> ADAPTER
    end

    subgraph CORE["中间 · 核心编排层"]
        direction TB
        ORCH["消息编排与并发队列<br/>/bind · /unbind · /new"]
        SM["会话绑定管理<br/>单窗口 1:1 独占绑定"]
        NAME["用户名 / 群名解析"]
        ORCH --> SM
        ORCH --> NAME
    end

    subgraph RIGHT["右侧 · Agent 执行层"]
        direction TB
        RUNNER["AgentRunner<br/>默认 PiCliRunner / 自定义引擎"]
        STORE[("会话存储<br/>由执行器自行管理")]
        RUNNER <--> STORE
    end

    WEB["可选 · 本地 Web 管理台<br/>127.0.0.1:3456"]

    ADAPTER -- "统一消息事件" --> ORCH
    WEB -. "机器人配置 / 主动推送" .-> CORE
    ORCH -- "执行对话 / 列举会话" --> RUNNER
```

| 层 | 目录 | 说明 |
| --- | --- | --- |
| **IM 通道层** | `src/channels/` | 内置企业微信、钉钉、飞书适配器；扩展新平台只需实现 `ChannelAdapter` |
| **核心层** | `src/runtime/`、`src/store/` | 机器人管理、会话绑定、串行/并发调度、用户名与群名解析、运行日志 |
| **可选管理台** | `src/web/` | 本地 Web 界面与 REST API，作为库引入时可不启用 |
| **Agent 执行层** | `src/runners/` | 默认内置 `PiCliRunner`；对接其他 Agent 引擎只需实现 `AgentRunner` |

---

## 快速上手

### 环境要求

- Node.js >= 20（推荐 22 / 24）
- 本机已安装并登录的 `pi` CLI（使用默认执行器时需要；若替换为自定义引擎则不依赖）

### 安装与启动

```bash
npm install
npm run dev
```

启动后打开本地管理台 `http://127.0.0.1:3456`，按以下步骤完成接入：

1. 点击 **「+ 绑定项目机器人」**，选择平台（企业微信 / 钉钉 / 飞书）。
2. 扫码授权或手动填写机器人凭证。
3. 填写本地项目目录（可先用示例目录 `./examples/sample-qa-project` 测试），点击 **「检测目录」**。
4. 启用连接，随后即可在单聊或群聊中 `@机器人` 提问。

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `IM_CHANNEL_PORT` | `3456` | 本地 Web 管理台端口（仅监听 `127.0.0.1`） |
| `IM_CHANNEL_DATA_DIR` | `./data` | 运行数据目录（存放配置、会话与日志） |
| `IM_CHANNEL_MAX_CONCURRENCY` | `3` | 跨会话最大并发任务数 |
| `IM_CHANNEL_RUN_TIMEOUT_MS` | `180000` | 单次对话超时时间（毫秒） |

---

## 平台接入

### 平台能力对比

| | 企业微信 `wecom` | 钉钉 `dingtalk` | 飞书 `feishu` |
| --- | --- | --- | --- |
| **连接方式** | 长连接（无需公网 IP） | 长连接（无需公网 IP） | 长连接（无需公网 IP） |
| **扫码绑定** | ✅ | ✅ | ✅（支持海外版 Lark） |
| **流式回复** | ✅ 原生流式输出 | ✅ AI 卡片流式（需配置钉钉 AI 卡片 ID，未配置时用 Markdown） | ✅ 流式卡片（无权限时降级为普通卡片） |
| **主动推送** | ✅ 已互动过的单聊 / 群聊 | ✅ 单聊 / 群聊 | ✅ 单聊 / 群聊 |
| **外部群** | ❌ | ❌ | ✅ 需申请权限并发布 |

三个平台均支持单聊、群聊 `@机器人` 以及 [`/bind`、`/unbind`、`/new`](#会话与内置命令) 会话命令。主动推送可通过管理台按钮、`POST /api/bots/:id/send` 或库方法 `channel.sendMessage(...)` 触发。

### 企业微信 (`wecom`)

- **扫码绑定**：点击「生成绑定二维码」，用企业微信手机端扫码确认即可自动获取凭证。
- **手动填写**：在企业微信后台创建智能机器人，填入 `Bot ID` 与 `Secret`。
- **主动推送**：支持向已互动过的单聊或群聊发送文本 / Markdown 消息。

### 钉钉 (`dingtalk`)

- **扫码绑定（推荐）**：手机钉钉扫码确认创建/授权机器人（若没有组织内创建应用权限，流程中会自动发起审批，审批通过后即可创建成功），自动完成配置。
- **消息类型**：支持纯文本、富文本与语音转写文本。
- **主动推送**：单聊传入员工 `staffId`，群聊传入群 ID（`openConversationId`）。

<details>
<summary><b>手动创建应用与配置项</b></summary>

在钉钉开放平台创建企业内部应用 → 添加「机器人」能力 → 消息接收模式设为 **Stream 模式** → 发布版本，再录入以下字段：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| Client ID (AppKey) | 是 | 应用凭证 |
| Client Secret (AppSecret) | 是 | 应用密钥 |
| Robot Code | 否 | 留空默认与 Client ID 相同 |
| AI 卡片模板 ID | 否 | 填写卡片模板 ID 并开通 `Card.Instance.Write` / `Card.Streaming.Write` 权限后启用流式卡片；不填则以普通 Markdown 回复 |
| AI 卡片内容变量名 | 否 | 留空默认 `content` |

</details>

### 飞书 (`feishu`)

- **扫码绑定（推荐）**：手机飞书扫码确认创建/授权机器人，自动获取凭证（海外 Lark 租户会自动识别）。
- **消息类型**：支持纯文本与富文本。
- **流式回复**：开通 `cardkit:card:write` 权限后启用流式打字机卡片；未开通时自动使用普通 Markdown 卡片。
- **主动推送**：传入群 ID（`chat_id`）、用户 ID（`open_id` / `union_id` / `user_id`）或邮箱均可，适配器自动识别目标类型。

<details>
<summary><b>手动创建应用与配置项</b></summary>

在飞书开放平台创建企业自建应用 → 添加「机器人」能力 → 开通 `im:message`、`im:message:send_as_bot`（流式卡片需 `cardkit:card:write`）→ 在「事件与回调」中选择 **使用长连接接收事件** 并订阅 `im.message.receive_v1` → 发布版本，再录入以下字段：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| App ID | 是 | 形如 `cli_...` |
| App Secret | 是 | 应用密钥 |
| 服务区域 | 否 | 默认国内版 `feishu`；海外版填 `lark`，或填写自定义 OpenAPI 域名 |

</details>

### 用户名与群名

核心层内置名称解析（`channel.nameResolver`），用于把用户 ID 和群 ID 显示为可读名称，按以下优先级取值：

1. **手动备注名**（最高优先级）
2. **自动获取的名称**（从消息中提取或通过平台接口补全）
3. 都无法获取时，直接显示原始 ID

- **缓存与刷新**：自动获取的名称会缓存（默认 6 小时，可通过 `createImChannel({ nameCacheTtlMs })` 调整），过期后在下次收到消息时自动于后台更新；也可调用 `refreshEntity` / `refreshBotEntities` 立即刷新。
- **手动备注名**：当平台无法自动获取时（如企业微信群名、跨组织外部成员或未开通讯录权限），可手动指定名称。备注名按机器人隔离，不受缓存过期或刷新影响：

```ts
const { nameResolver } = channel;

nameResolver.setAlias(botId, "group", chatId, "产品需求群"); // 设置群备注
nameResolver.setAlias(botId, "user", userId, "张三");        // 设置用户备注
nameResolver.setAlias(botId, "user", userId, "");            // 传空字符串清除备注

nameResolver.getDisplayName(botId, "user", userId);          // => "张三"
```

#### 各平台获取方式与权限

| 平台 | 用户名 | 群名 |
| --- | --- | --- |
| **企业微信** | 消息不含姓名，需补充企业 `corpId` 与自建应用 `corpSecret`，并在企业微信后台配置该应用的可见范围与可信 IP（无固定公网 IP 时可直接用手动备注名） | 平台不支持查询普通群名，请手动设置备注名 |
| **钉钉** | 收到消息时自动获取（免额外权限） | 收到群消息时自动获取（免额外权限） |
| **飞书** | 消息事件只带用户 ID，需在飞书开放平台开通**应用身份权限** `contact:user.basic_profile:readonly`（推荐，无需额外配置通讯录可见范围）或 `contact:user.base:readonly`，并发布版本（扫码创建的应用默认未开通） | 扫码创建的应用默认可获取；手动自建应用如提示权限不足，开通**应用身份权限** `im:chat:readonly`（或 `im:chat`）并发布版本即可 |

### 外部群支持差异

> [!WARNING]
> 如需将机器人拉入外部群 / 客户群 / 跨组织群，目前**只有飞书**原生支持。

| 平台 | 外部群 | 说明 |
| --- | --- | --- |
| **企业微信** | ❌ 不支持 | 智能机器人仅限本企业内部单聊与内部群，不能加入外部群 / 客户群 |
| **钉钉** | ❌ 不支持 | 企业内部应用机器人仅限同企业内部群，无法拉入跨企业外部群 |
| **飞书** | ✅ 支持 | 需完成企业认证并开启对外共享，详见下方清单 |

<details>
<summary><b>飞书机器人接入外部群配置清单</b></summary>

1. **企业认证**：飞书组织需已完成企业认证。
2. **开启「对外共享」并发布版本**：
   - 在飞书开发者后台进入 **应用发布 → 版本管理与发布 → 创建版本**；
   - 勾选 **对外共享能力 / 允许机器人被添加到外部群中使用**（如需外部用户私聊，同时勾选对应选项）；
   - 提交审核并发布（确保可用范围覆盖操作人）。
3. **申请应用身份权限**：
   - 消息收发：`im:message`、`im:message:send_as_bot`、`im:message.group_at_msg:readonly`（流式卡片需 `cardkit:card:write`）；
   - 群信息：`im:chat:readonly`（或 `im:chat`）；
   - 用户名：`contact:user.basic_profile:readonly`（跨组织外部成员可能仍取不到姓名，可手动设置备注名）。
4. **群权限**：若目标外部群开启了「仅群主和管理员可拉人」，需由群主或管理员邀请机器人入群。

</details>

---

## 会话与内置命令

同一个项目下可以有多条历史对话（会话）。IM 聊天窗口（单聊或群聊）与项目会话是 **一对一** 对应的：

- **一个窗口同时只对应一条会话**：在某个单聊或群聊里发消息，都会延续该窗口当前所连会话的上下文；
- **同一条会话不能被两个窗口同时使用**：避免不同群聊或单聊把同一段上下文写乱；如果想换个窗口接着聊，先在原窗口发送 `/unbind` 释放即可；
- **不会自动过期**：除非手动切换、解绑或开新对话，否则会一直保持当前对应关系。

| 命令 | 作用 |
| --- | --- |
| *直接发消息* | 尚未关联会话时自动新建；已关联时继续当前对话 |
| `/bind` | 查看当前项目最近 10 条历史会话，标出 `[当前]` 与 `[已占用]` |
| `/bind <序号>` | 切换到指定历史会话并展示摘要（标题、轮数、最近一轮问答）；已被其他窗口占用时拒绝切换 |
| `/unbind` | 解除当前窗口的关联，释放该会话给其他窗口使用 |
| `/new` | 结束当前对话，下一条消息开启全新会话 |

```mermaid
stateDiagram-v2
    state "未绑定" as Unbound
    state "候选列表" as List
    state "占用检查" as Check
    state "已绑定" as Bound
    state "拒绝切换" as Rejected

    [*] --> Unbound
    Unbound --> Bound: 发消息（自动新建）
    Unbound --> List: /bind
    Bound --> List: /bind
    List --> Check: /bind 序号
    Unbound --> Check: /bind 序号
    Check --> Bound: 空闲 · 切换成功
    Check --> Rejected: 已被其他窗口占用
    Rejected --> List: /bind 重新查看
    Bound --> Bound: 发消息（继续对话）
    Bound --> Unbound: /unbind 或 /new
```

---

## 默认执行器：PiCliRunner

未指定自定义引擎时，默认使用内置的 `PiCliRunner`。以下特性与安全限制均属于该默认实现；若[替换为自定义 `AgentRunner`](#作为-typescript-库使用)，运行方式、权限控制与会话存储由自定义引擎自行决定。

- **运行方式**：调用本机 `pi` CLI 子进程执行对话并流式返回结果。
- **环境隔离**：不读取宿主机 `~/.pi/agent` 中的个人插件、技能和配置，避免把个人环境暴露给群聊机器人。
- **会话隔离**：会话记录独立保存在本项目数据目录中，不与本机其他 `pi` 会话混用；`/bind` 展示会话摘要时不消耗模型 Token。
- **目录沙箱**：所有文件读写均严格限制在绑定的项目目录内，防止通过相对路径或软链接越界访问。

### 权限预设（`permissionProfile`）

每个机器人可在以下三档中选择权限，**三档均禁止执行任意 shell / `bash` 命令**：

| 预设 | 开放能力 | 适用场景 |
| --- | --- | --- |
| `readonly`（默认） | 只读文件与检索（`read` `grep` `find` `ls`） | 知识库问答、文档检索、代码阅读 |
| `scripts` | 只读 + 运行项目 `scripts/` 下的白名单脚本（`.py` / `.js` / `.mjs` / `.sh`，带超时与环境隔离） | 需要调用固定脚本查数据或跑工具 |
| `workspace_rw`（需手动确认） | 只读 + 编辑和写入项目目录内文件（`edit` `write`） | 允许机器人直接修改项目文件 |

---

## 作为 TypeScript 库使用

包提供两个入口，可按需组合：

| 入口 | 说明 |
| --- | --- |
| `pi-im-channel` | 核心库（不含界面）：导出 `createImChannel`、内置 IM 适配器、`ChannelAdapter` / `AgentRunner` 等接口；实例提供 `sendMessage`、`nameResolver`、`sessionManager` 等能力 |
| `pi-im-channel/web` | 可选 Web 管理台：导出 `createWebServer`、`WebServer`，不引入则不会启动 HTTP 服务 |

<details>
<summary><b>示例 1：接入自定义 IM 平台（实现 <code>ChannelAdapter</code>）</b></summary>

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
        // 收到消息后构造 InboundMessage 与 ReplyStreamHandle，调用 callbacks.onMessage(...)
      },
      stop() {
        callbacks.onStatusChange({ state: "stopped" });
      },
    };
  }
}

const channel = createImChannel({
  adapters: [new WeComAdapter(), new CustomImAdapter()],
});
await channel.start();
```

若挂载了 Web 管理台，新平台表单会根据 `credentialFields` 自动渲染。

</details>

<details>
<summary><b>示例 2：替换自定义 Agent 引擎（实现 <code>AgentRunner</code>）</b></summary>

```ts
import {
  createImChannel,
  type AgentRunner,
  type AgentRunRequest,
  type AgentRunResult,
} from "pi-im-channel";

class CustomAgentRunner implements AgentRunner {
  readonly name = "custom-agent";

  async checkHealth() {
    return { ok: true, detail: "ready" };
  }

  // 可选：实现 listSessions(workspaceDir) 即可支持 /bind 列举与切换历史会话
  // async listSessions(workspaceDir: string) { ... }

  async run(req: AgentRunRequest): Promise<AgentRunResult> {
    const startedAt = Date.now();
    // 在此调用你的 Agent 逻辑（如 @earendil-works/pi-agent-core 或任意模型 SDK）
    // 流式输出：req.onTextDelta?.(delta, accumulated)
    // 工具状态：req.onToolStart?.(name, args) / req.onToolEnd?.(name, isError)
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
  runner: new CustomAgentRunner(),
});
await channel.start();

// 如需同时启用本地 Web 管理台，可按需引入子入口：
// import { createWebServer } from "pi-im-channel/web";
// const web = createWebServer(channel, { port: 3456 });
// await web.start();
```

</details>

---

## 常用命令

```bash
npm run dev     # 开发模式启动本地服务（http://127.0.0.1:3456）
npm run build   # 编译 TypeScript 到 dist/
npm start       # 运行编译后的 dist/index.js
npm test        # 运行全部单元测试
```
