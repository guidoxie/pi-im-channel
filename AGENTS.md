# AGENTS.md — pi-im-channel 开发与架构规范

## 项目定位

`pi-im-channel` 是一套**双侧可插拔的 IM ↔ 本地项目/工作区 Agent 通道**，同时提供：

1. **独立本地服务**：通过 `src/index.ts` 启动，组合核心通道与本地 Web 管理台（默认 `127.0.0.1:3456`），内置企业微信长连接适配器与 `pi` CLI 执行器。
2. **可复用 TypeScript 库**：
   - 主入口 `pi-im-channel`（`src/lib.ts`）：纯无头核心库，导出 `createImChannel` 及全部双侧接口，不绑定 Web 管理台；
   - 可选子入口 `pi-im-channel/web`（`src/web/index.ts`）：按需导出 `createWebServer` 与 `WebServer`。

每个机器人绑定一个本地项目/工作区目录（`workspaceDir`），项目行为由目录内的 `AGENTS.md` / `CLAUDE.md` 定义，并按机器人配置三档安全权限预设（`readonly` / `scripts` / `workspace_rw`）。

---

## 分层架构与依赖红线

采用端口与适配器架构（Ports & Adapters）：

```text
[左侧 IM 平台适配器]       [中间平台/引擎无关核心]        [右侧 Agent 执行器]
src/channels/<platform>/  -->  src/runtime/          -->  src/runners/
  (WeComAdapter 等)             src/store/                  (PiCliRunner 等)
                                src/web/
```

**严格依赖规则**：

- `src/runtime/`、`src/store/`、`src/web/` **严禁**直接 `import` 任何具体 IM 平台 SDK（如 `@wecom/aibot-node-sdk`）或具体 `pi` CLI 细节；只能面向 `ChannelAdapter`（`src/channels/types.ts`）与 `AgentRunner`（`src/runners/types.ts`）编程。
- `src/channels/channel-manager.ts` 与 `src/channels/registry.ts` 必须保持平台无关，具体 IM 逻辑必须收口在 `src/channels/<platform>/` 下。
- `src/runners/pi-cli-runner.ts` 是 `AgentRunner` 的默认实现，其他模块不得绕过 `AgentRunner` 接口直接 `spawn("pi", ...)`。

---

## 安全红线

1. **隔离个人全局环境**：`PiCliRunner` 调用 `pi` 时必须传入 `--mode json --no-mcp --no-skills --no-extensions --no-prompt-templates --no-themes --no-approve`，禁止隐式继承宿主机 `~/.pi/agent` 中的个人 MCP、技能、扩展或主题；会话物理存储由 `AgentRunner` 自行决定，默认 `PiCliRunner` 将会话文件隔离存放在 `<sessionsRootDir>/<workspaceKey>/`（默认 `./data/sessions/`），不读写宿主机 `~/.pi/agent/sessions/`。
2. **强制路径沙箱**：必须通过 `-e <guard-extension>` 加载仓库内置守卫扩展（不依赖任何宿主机全局扩展），并传入 `PI_IM_WORKSPACE_DIR` 与 `PI_IM_PERMISSION_PROFILE`。所有带 `path` 参数的工具调用必须做 `realpath` 校验，严格锁定在 `workspaceDir` 内，防止 `../` 与软链接逃逸。
3. **禁止开放任意 `bash`**：三档预设（`readonly` / `scripts` / `workspace_rw`）均**严禁**放行 `bash`、`powershell` 或未授权工具。`scripts` 档仅允许通过 `run_workspace_script` 以 `execFile(..., { shell: false })`、受限超时与清洗环境变量执行 `<workspaceDir>/scripts/` 下白名单后缀（`.py`/`.js`/`.mjs`/`.sh`）脚本。
4. **本地管理台隔离**：Web 管理台默认仅监听 `127.0.0.1`（可通过环境变量调整端口，不默认暴露到 `0.0.0.0`）。API 返回机器人配置时，所有 `type === "password"` 的凭证字段必须自动脱敏。
5. **运行数据不入库**：运行数据默认存放于 `./data/`（可通过 `IM_CHANNEL_DATA_DIR` 覆盖），`/data/` 必须在 `.gitignore` 中保持忽略，永不提交到 Git。

---

## 协议与运行时约束

1. **`pi --mode json` 严格 LF 分帧**：解析 `pi --mode json` 标准输出时**严禁使用 `node:readline`**（因为 `readline` 会按 Unicode 行分隔符 `\u2028`/`\u2029` 错误切分 JSON 字符串）。必须使用 UTF-8 流解码并严格仅按 LF（`\n`）切分（去除可选前导 `\r`）。
2. **`session-id` 合法性**：传给 `pi --session-id` 的会话 ID 只能包含字母、数字、`.`、`_`、`-`，且必须以字母或数字开头和结尾。
3. **流式回复节流与收尾**：向 IM 通道推送流式增量时应做节流（约 300ms），且无论 Agent 正常结束还是异常失败，必须保证调用 `reply.finish(...)` 或 `reply.fail(...)` 完成收尾，避免客户端永久停留在“思考中”。
4. **并发与单窗口独占会话绑定**：核心层（`SessionManager`）仅维护对话窗口 `(botConfigId, chatId)` 到 `(workspaceDir, sessionId)` 的逻辑绑定关系并持久化在 `./data/sessions-state.json`，不感知会话的物理存储位置；同一项目会话同一时刻仅允许被单个窗口独占绑定（已占用时拒绝 `/bind` 并提示）；取消空闲自动超时，仅通过 `/bind`、`/unbind`、`/new` 及机器人变更/删除维护绑定。同一 `(botConfigId, chatId)` 串行执行，跨会话受全局并发上限控制（默认 3，支持 `IM_CHANNEL_MAX_CONCURRENCY` 覆盖）。

---

## 扩展指南

### 新增一个 IM 平台适配器

1. 在 `src/channels/<platform>/` 下实现 `ChannelAdapter` 接口（声明 `platform`、`displayName`、`credentialFields`、可选 `qrOnboarding`、`validateCredentials` 与 `createConnection`）。
2. 将连接事件映射为标准 `InboundMessage` 与 `ReplyStreamHandle`，通过 `callbacks.onMessage(msg, reply)` 交给核心编排器。
3. 在 `createImChannel({ adapters: [new WeComAdapter(), new YourAdapter()] })` 或 `registry.register(new YourAdapter())` 中注册即可；Web 管理台会根据 `/api/channels` 元数据自动渲染新平台表单。

### 接入自定义 Agent 引擎（如 `@earendil-works/pi-agent-core`）

1. 实现 `src/runners/types.ts` 中的 `AgentRunner` 接口（`name`、`run(req)` 及可选 `checkHealth()`、`listSessions(workspaceDir)`）；会话的物理存储（本地文件、数据库、内存或远端服务）完全由自定义 Runner 自行决定。
2. 在 `run(req)` 中调用自定义 Agent 循环，通过 `req.onTextDelta`、`req.onToolStart`、`req.onToolEnd` 回调流式状态，并返回 `AgentRunResult`。
3. 调用 `createImChannel({ runner: new MyCustomRunner() })` 即可零改动复用全部多 IM 通道、会话隔离、队列、日志与 Web 管理台。

---

## 常用开发命令

```bash
npm install      # 安装依赖
npm run dev      # 使用 tsx 启动本地服务（默认 http://127.0.0.1:3456）
npm run build    # 编译 TypeScript 到 dist/
npm start        # 运行编译后的 dist/index.js
npm test         # 运行全部单元测试（tsx --test tests/**/*.test.ts）
```
