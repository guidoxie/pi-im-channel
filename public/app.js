(function () {
  const state = {
    health: null,
    channels: [],
    bots: [],
    logs: [],
    qrPollTimer: null,
    qrScode: null,
    activeDebugBotId: null,
    debugStreaming: false,
    debugAbortController: null,
    debugHistoryByBot: new Map(),
  };

  const els = {
    healthRunnerDot: document.getElementById("healthRunnerDot"),
    healthRunnerText: document.getElementById("healthRunnerText"),
    healthChannelsText: document.getElementById("healthChannelsText"),
    healthDataDirText: document.getElementById("healthDataDirText"),
    healthDataDirPill: document.getElementById("healthDataDirPill"),
    btnAddBot: document.getElementById("btnAddBot"),
    btnEmptyAddBot: document.getElementById("btnEmptyAddBot"),
    btnRefreshBots: document.getElementById("btnRefreshBots"),
    botGrid: document.getElementById("botGrid"),
    botEmptyState: document.getElementById("botEmptyState"),
    logBotFilter: document.getElementById("logBotFilter"),
    btnRefreshLogs: document.getElementById("btnRefreshLogs"),
    logsContainer: document.getElementById("logsContainer"),

    // Modal
    botModalBackdrop: document.getElementById("botModalBackdrop"),
    botModalTitle: document.getElementById("botModalTitle"),
    btnCloseBotModal: document.getElementById("btnCloseBotModal"),
    btnCancelBotModal: document.getElementById("btnCancelBotModal"),
    botForm: document.getElementById("botForm"),
    botEditId: document.getElementById("botEditId"),
    botName: document.getElementById("botName"),
    botPlatform: document.getElementById("botPlatform"),
    credTabs: document.getElementById("credTabs"),
    tabBtnQr: document.getElementById("tabBtnQr"),
    tabBtnManual: document.getElementById("tabBtnManual"),
    credQrPane: document.getElementById("credQrPane"),
    qrPlaceholder: document.getElementById("qrPlaceholder"),
    qrImageWrap: document.getElementById("qrImageWrap"),
    qrImage: document.getElementById("qrImage"),
    qrAuthLink: document.getElementById("qrAuthLink"),
    qrStatusText: document.getElementById("qrStatusText"),
    btnGenerateQr: document.getElementById("btnGenerateQr"),
    btnRefreshQr: document.getElementById("btnRefreshQr"),
    credManualPane: document.getElementById("credManualPane"),
    botWorkspaceDir: document.getElementById("botWorkspaceDir"),
    btnInspectWorkspace: document.getElementById("btnInspectWorkspace"),
    workspaceInspectBox: document.getElementById("workspaceInspectBox"),
    confirmRwBox: document.getElementById("confirmRwBox"),
    confirmRwCheckbox: document.getElementById("confirmRwCheckbox"),
    botModel: document.getElementById("botModel"),
    botThinking: document.getElementById("botThinking"),
    botIdleMinutes: document.getElementById("botIdleMinutes"),
    botWelcome: document.getElementById("botWelcome"),
    botEnabled: document.getElementById("botEnabled"),
    botFormError: document.getElementById("botFormError"),
    btnSaveBot: document.getElementById("btnSaveBot"),

    // Debug Drawer
    debugDrawerBackdrop: document.getElementById("debugDrawerBackdrop"),
    debugBotTitle: document.getElementById("debugBotTitle"),
    debugBotMeta: document.getElementById("debugBotMeta"),
    btnDebugReset: document.getElementById("btnDebugReset"),
    btnCloseDebugDrawer: document.getElementById("btnCloseDebugDrawer"),
    debugMessages: document.getElementById("debugMessages"),
    debugForm: document.getElementById("debugForm"),
    debugInput: document.getElementById("debugInput"),
    btnDebugSend: document.getElementById("btnDebugSend"),

    toast: document.getElementById("toast"),
  };

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  let toastTimer = null;
  function showToast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      els.toast.classList.add("hidden");
    }, 2800);
  }

  async function apiJson(url, options = {}) {
    const res = await fetch(url, {
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
      ...options,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `请求失败 (${res.status})`);
    }
    return data;
  }

  function statusMeta(runtimeState) {
    switch (runtimeState) {
      case "connected":
        return { label: "在线", dot: "dot-ok" };
      case "connecting":
        return { label: "连接中", dot: "dot-warn" };
      case "reconnecting":
        return { label: "重连中", dot: "dot-warn" };
      case "error":
        return { label: "异常", dot: "dot-error" };
      case "stopped":
      default:
        return { label: "已停止", dot: "dot-muted" };
    }
  }

  function profileLabel(profile) {
    if (profile === "scripts") return "scripts · 受限脚本";
    if (profile === "workspace_rw") return "workspace_rw · 工作区读写";
    return "readonly · 只读";
  }

  function formatTime(iso) {
    if (!iso) return "-";
    try {
      const d = new Date(iso);
      return d.toLocaleString("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
    } catch {
      return iso;
    }
  }

  async function loadHealthAndChannels() {
    const [health, channelsRes] = await Promise.all([
      apiJson("/api/health"),
      apiJson("/api/channels"),
    ]);
    state.health = health;
    state.channels = channelsRes.channels || [];

    const runner = health.runner || {};
    els.healthRunnerDot.className = `dot ${runner.ok ? "dot-ok" : "dot-error"}`;
    els.healthRunnerText.textContent = `${runner.name || "runner"} · ${runner.detail || (runner.ok ? "就绪" : "异常")}`;

    const chNames = state.channels.map((c) => `${c.displayName}(${c.platform})`).join(" / ");
    els.healthChannelsText.textContent = `${state.channels.length} 个 · ${chNames || "无"}`;

    els.healthDataDirText.textContent = health.dataDir || "-";
    els.healthDataDirPill.title = health.dataDir || "";

    renderPlatformOptions();
  }

  function renderPlatformOptions() {
    const prev = els.botPlatform.value;
    els.botPlatform.innerHTML = state.channels
      .map(
        (c) =>
          `<option value="${escapeHtml(c.platform)}">${escapeHtml(c.displayName)} (${escapeHtml(c.platform)})</option>`
      )
      .join("");
    if (prev && state.channels.some((c) => c.platform === prev)) {
      els.botPlatform.value = prev;
    }
  }

  async function loadBots() {
    const res = await apiJson("/api/bots");
    state.bots = res.bots || [];
    renderBots();
    renderLogBotFilter();
  }

  function renderBots() {
    if (state.bots.length === 0) {
      els.botGrid.innerHTML = "";
      els.botEmptyState.classList.remove("hidden");
      return;
    }
    els.botEmptyState.classList.add("hidden");

    els.botGrid.innerHTML = state.bots
      .map((bot) => {
        const st = statusMeta(bot.runtimeStatus?.state);
        const isRunning =
          bot.runtimeStatus?.state && bot.runtimeStatus.state !== "stopped";
        const inspect = bot.workspaceInspect || {};
        const docFlags = [];
        if (inspect.hasAgentsMd) docFlags.push("AGENTS.md");
        if (inspect.hasClaudeMd) docFlags.push("CLAUDE.md");
        if (inspect.isGitRepo) docFlags.push("Git");

        const workspaceSummary = inspect.exists && inspect.isDirectory
          ? `${docFlags.length ? docFlags.join(" · ") : "未检测到 AGENTS.md"} · ${inspect.markdownFileCount ?? 0} 个 .md${
              inspect.scripts?.length ? ` · ${inspect.scripts.length} 个脚本` : ""
            }`
          : "目录不存在或不可访问";

        const errorHtml = bot.runtimeStatus?.lastError
          ? `<div class="bot-error-banner">${escapeHtml(bot.runtimeStatus.lastError)}</div>`
          : "";

        return `
          <article class="bot-card" data-bot-id="${escapeHtml(bot.id)}">
            <div class="bot-card-top">
              <div class="bot-title-wrap">
                <h3 class="bot-name">${escapeHtml(bot.name)}</h3>
                <div class="badge-row">
                  <span class="badge badge-platform">${escapeHtml(bot.platformDisplayName || bot.platform)} (${escapeHtml(bot.platform)})</span>
                  <span class="badge badge-${escapeHtml(bot.permissionProfile)}">${escapeHtml(profileLabel(bot.permissionProfile))}</span>
                </div>
              </div>
              <div class="status-chip">
                <span class="dot ${st.dot}"></span>
                <span>${st.label}</span>
              </div>
            </div>

            <div class="bot-info-block">
              <div class="bot-path" title="${escapeHtml(bot.workspaceDir)}">${escapeHtml(bot.workspaceDir)}</div>
              <div class="bot-stats">
                <span>${escapeHtml(workspaceSummary)}</span>
              </div>
              <div class="bot-stats">
                <span>运行中: <strong>${bot.runtimeStatus?.activeTasks ?? 0}</strong></span>
                <span>排队: <strong>${bot.runtimeStatus?.queuedTasks ?? 0}</strong></span>
                <span>空闲超时: ${bot.sessionIdleMinutes}m</span>
              </div>
            </div>

            ${errorHtml}

            <div class="bot-card-actions">
              <div class="bot-card-actions-left">
                ${
                  isRunning
                    ? `<button class="btn btn-secondary btn-sm" data-action="stop" data-id="${escapeHtml(bot.id)}">停止</button>`
                    : `<button class="btn btn-primary btn-sm" data-action="start" data-id="${escapeHtml(bot.id)}">启动 IM</button>`
                }
                <button class="btn btn-ghost btn-sm" data-action="debug" data-id="${escapeHtml(bot.id)}">本地调试</button>
              </div>
              <div class="bot-card-actions-right">
                <button class="btn btn-ghost btn-sm" data-action="edit" data-id="${escapeHtml(bot.id)}">编辑</button>
                <button class="btn btn-danger-ghost btn-sm" data-action="delete" data-id="${escapeHtml(bot.id)}">删除</button>
              </div>
            </div>
          </article>
        `;
      })
      .join("");
  }

  function renderLogBotFilter() {
    const prev = els.logBotFilter.value;
    els.logBotFilter.innerHTML =
      `<option value="">全部机器人</option>` +
      state.bots
        .map(
          (b) => `<option value="${escapeHtml(b.id)}">${escapeHtml(b.name)} (${escapeHtml(b.platform)})</option>`
        )
        .join("");
    if (prev && state.bots.some((b) => b.id === prev)) {
      els.logBotFilter.value = prev;
    }
  }

  async function loadLogs() {
    const botId = els.logBotFilter.value;
    const qs = new URLSearchParams({ limit: "60" });
    if (botId) qs.set("botConfigId", botId);
    const res = await apiJson(`/api/logs?${qs.toString()}`);
    state.logs = res.logs || [];
    renderLogs();
  }

  function renderLogs() {
    if (state.logs.length === 0) {
      els.logsContainer.innerHTML = `<p class="hint-text">暂无运行日志。</p>`;
      return;
    }

    const botNameMap = new Map(state.bots.map((b) => [b.id, b.name]));

    els.logsContainer.innerHTML = state.logs
      .map((log, idx) => {
        const botName = botNameMap.get(log.botConfigId) || log.botConfigId;
        const statusBadge =
          log.status === "ok"
            ? `<span class="badge badge-ok">ok</span>`
            : log.status === "reset"
            ? `<span class="badge badge-readonly">reset</span>`
            : `<span class="badge badge-workspace_rw">error</span>`;
        const sourceLabel = log.source === "debug" ? "调试" : "IM";
        const tools = (log.toolsUsed || []).join(", ") || "无";

        return `
          <div class="log-item" data-log-idx="${idx}">
            <div class="log-summary" data-toggle-log="${idx}">
              <span>${escapeHtml(formatTime(log.createdAt))}</span>
              <span>${sourceLabel} · ${escapeHtml(log.platform)}</span>
              <span>${escapeHtml(botName)}</span>
              <span class="log-prompt-preview">${escapeHtml(log.prompt)}</span>
              <span>${log.durationMs ?? 0}ms</span>
              <span>${statusBadge}</span>
            </div>
            <div class="log-detail hidden" id="logDetail_${idx}">
              <div><strong>Session:</strong> <code>${escapeHtml(log.sessionId)}</code> · <strong>Chat:</strong> <code>${escapeHtml(log.chatId)}</code> (${escapeHtml(log.chatType)}) · <strong>工具:</strong> <code>${escapeHtml(tools)}</code></div>
              <div><strong>Prompt:</strong><pre>${escapeHtml(log.prompt)}</pre></div>
              ${
                log.error
                  ? `<div><strong>Error:</strong><pre>${escapeHtml(log.error)}</pre></div>`
                  : `<div><strong>Reply:</strong><pre>${escapeHtml(log.reply)}</pre></div>`
              }
            </div>
          </div>
        `;
      })
      .join("");
  }

  // ---- Modal & Platform Form ----

  function getSelectedChannel() {
    const platform = els.botPlatform.value;
    return state.channels.find((c) => c.platform === platform) || state.channels[0];
  }

  function stopQrPolling() {
    if (state.qrPollTimer) {
      clearInterval(state.qrPollTimer);
      state.qrPollTimer = null;
    }
    state.qrScode = null;
  }

  function resetQrUi() {
    stopQrPolling();
    els.qrPlaceholder.classList.remove("hidden");
    els.qrImageWrap.classList.add("hidden");
    els.qrImage.src = "";
    els.qrStatusText.textContent = "扫码成功后将自动填充下方凭证；如果网络受限，可随时切换「手动填写」。";
  }

  function setCredTab(tab) {
    const isQr = tab === "qr";
    els.tabBtnQr.classList.toggle("active", isQr);
    els.tabBtnManual.classList.toggle("active", !isQr);
    els.credQrPane.classList.toggle("hidden", !isQr);
    els.credManualPane.classList.toggle("hidden", isQr);
    if (!isQr) {
      stopQrPolling();
    }
  }

  function renderCredentialFields(existingBot) {
    const channel = getSelectedChannel();
    if (!channel) return;

    const isEditing = Boolean(existingBot);
    const samePlatform = isEditing && existingBot.platform === channel.platform;

    els.credManualPane.innerHTML = channel.credentialFields
      .map((field) => {
        const isPassword = field.type === "password";
        const initialVal =
          samePlatform && !isPassword ? existingBot.credentials?.[field.key] || "" : "";
        const placeholder =
          isEditing && isPassword && samePlatform
            ? `已保存 (${existingBot.credentials?.[field.key] || "******"})，留空保持不变`
            : field.placeholder || "";

        return `
          <div class="form-group">
            <label for="cred_${escapeHtml(field.key)}">${escapeHtml(field.label)}</label>
            <input
              type="${isPassword ? "password" : "text"}"
              id="cred_${escapeHtml(field.key)}"
              data-cred-key="${escapeHtml(field.key)}"
              value="${escapeHtml(initialVal)}"
              placeholder="${escapeHtml(placeholder)}"
              autocomplete="off"
            />
          </div>
        `;
      })
      .join("");

    if (channel.supportsQrOnboarding) {
      els.credTabs.classList.remove("hidden");
      setCredTab(isEditing ? "manual" : "qr");
    } else {
      els.credTabs.classList.add("hidden");
      els.credQrPane.classList.add("hidden");
      els.credManualPane.classList.remove("hidden");
    }
  }

  function updateRwConfirmVisibility() {
    const selected = els.botForm.querySelector('input[name="permissionProfile"]:checked')?.value;
    const isRw = selected === "workspace_rw";
    els.confirmRwBox.classList.toggle("hidden", !isRw);
    if (!isRw) {
      els.confirmRwCheckbox.checked = false;
    }
  }

  function openBotModal(bot) {
    resetQrUi();
    els.botFormError.classList.add("hidden");
    els.workspaceInspectBox.classList.add("hidden");
    els.workspaceInspectBox.innerHTML = "";

    const isEditing = Boolean(bot);
    els.botModalTitle.textContent = isEditing ? `编辑机器人：${bot.name}` : "绑定项目机器人";
    els.botEditId.value = isEditing ? bot.id : "";
    els.botName.value = isEditing ? bot.name : "";

    if (isEditing && state.channels.some((c) => c.platform === bot.platform)) {
      els.botPlatform.value = bot.platform;
    } else if (state.channels[0]) {
      els.botPlatform.value = state.channels[0].platform;
    }

    renderCredentialFields(bot || null);

    els.botWorkspaceDir.value = isEditing ? bot.workspaceDir : "";
    const profile = isEditing ? bot.permissionProfile : "readonly";
    const radio = els.botForm.querySelector(`input[name="permissionProfile"][value="${profile}"]`);
    if (radio) radio.checked = true;
    els.confirmRwCheckbox.checked = isEditing && profile === "workspace_rw";
    updateRwConfirmVisibility();

    els.botModel.value = isEditing && bot.model ? bot.model : "";
    els.botThinking.value = isEditing && bot.thinking ? bot.thinking : "";
    els.botIdleMinutes.value = isEditing ? String(bot.sessionIdleMinutes || 30) : "30";
    els.botWelcome.value = isEditing
      ? bot.welcomeMessage || ""
      : "你好！我是本地项目助手，直接发消息即可提问；发送 /new 可开启新对话。";
    els.botEnabled.checked = isEditing ? Boolean(bot.enabled) : false;

    els.botModalBackdrop.classList.remove("hidden");
    if (isEditing && bot.workspaceDir) {
      void runWorkspaceInspect();
    }
  }

  function closeBotModal() {
    stopQrPolling();
    els.botModalBackdrop.classList.add("hidden");
  }

  async function generateQrCode() {
    const channel = getSelectedChannel();
    if (!channel || !channel.supportsQrOnboarding) return;
    stopQrPolling();

    els.qrStatusText.textContent = "正在生成二维码...";
    try {
      const res = await apiJson(`/api/channels/${encodeURIComponent(channel.platform)}/qr/generate`, {
        method: "POST",
        body: "{}",
      });
      state.qrScode = res.scode;
      els.qrImage.src = res.qrDataUrl;
      els.qrAuthLink.href = res.authUrl;
      els.qrPlaceholder.classList.add("hidden");
      els.qrImageWrap.classList.remove("hidden");
      els.qrStatusText.textContent = "请使用企业微信手机端扫码确认...";

      state.qrPollTimer = setInterval(async () => {
        if (!state.qrScode) return;
        try {
          const poll = await apiJson(
            `/api/channels/${encodeURIComponent(channel.platform)}/qr/status?scode=${encodeURIComponent(state.qrScode)}`
          );
          if (poll.message) {
            els.qrStatusText.textContent = poll.message;
          }
          if (poll.status === "confirmed" && poll.credentials) {
            stopQrPolling();
            for (const [k, v] of Object.entries(poll.credentials)) {
              const input = els.credManualPane.querySelector(`[data-cred-key="${k}"]`);
              if (input) input.value = v;
            }
            if (poll.suggestedName && !els.botName.value.trim()) {
              els.botName.value = poll.suggestedName;
            }
            els.botEnabled.checked = true;
            setCredTab("manual");
            showToast("扫码绑定成功，已自动填充凭证！");
          } else if (poll.status === "expired" || poll.status === "error") {
            stopQrPolling();
          }
        } catch (err) {
          els.qrStatusText.textContent = `轮询异常：${err.message}`;
        }
      }, 2000);
    } catch (err) {
      els.qrStatusText.textContent = `${err.message}（可切换「手动填写」录入凭证）`;
    }
  }

  async function runWorkspaceInspect() {
    const dirPath = els.botWorkspaceDir.value.trim();
    if (!dirPath) {
      els.workspaceInspectBox.classList.add("hidden");
      return;
    }
    try {
      const res = await apiJson("/api/workspace/inspect", {
        method: "POST",
        body: JSON.stringify({ path: dirPath }),
      });
      els.workspaceInspectBox.classList.remove("hidden");
      if (!res.exists || !res.isDirectory) {
        els.workspaceInspectBox.innerHTML = `<div style="color: var(--danger);">路径不存在或不是目录：<code>${escapeHtml(res.resolvedPath || dirPath)}</code></div>`;
        return;
      }
      const tags = [
        res.hasAgentsMd ? "✅ AGENTS.md" : "⚠️ 无 AGENTS.md",
        res.hasClaudeMd ? "✅ CLAUDE.md" : "无 CLAUDE.md",
        res.isGitRepo ? "✅ Git 仓库" : "非 Git 仓库",
        `Markdown 文件：${res.markdownFileCount}`,
        res.scripts.length ? `scripts/：${res.scripts.join(", ")}` : "scripts/：无可用脚本",
      ];
      els.workspaceInspectBox.innerHTML = `
        <div><strong>解析路径：</strong><code>${escapeHtml(res.resolvedPath)}</code></div>
        <div>${tags.map((t) => escapeHtml(t)).join(" &nbsp;|&nbsp; ")}</div>
      `;
    } catch (err) {
      els.workspaceInspectBox.classList.remove("hidden");
      els.workspaceInspectBox.innerHTML = `<div style="color: var(--danger);">${escapeHtml(err.message)}</div>`;
    }
  }

  async function handleSaveBot(e) {
    e.preventDefault();
    els.botFormError.classList.add("hidden");

    const editId = els.botEditId.value.trim();
    const profile =
      els.botForm.querySelector('input[name="permissionProfile"]:checked')?.value || "readonly";

    if (profile === "workspace_rw" && !els.confirmRwCheckbox.checked) {
      els.botFormError.textContent = "选择 workspace_rw 权限档位前，请先勾选风险确认复选框。";
      els.botFormError.classList.remove("hidden");
      return;
    }

    const credentials = {};
    els.credManualPane.querySelectorAll("[data-cred-key]").forEach((input) => {
      credentials[input.dataset.credKey] = input.value.trim();
    });

    const payload = {
      name: els.botName.value.trim(),
      platform: els.botPlatform.value,
      credentials,
      workspaceDir: els.botWorkspaceDir.value.trim(),
      permissionProfile: profile,
      model: els.botModel.value.trim(),
      thinking: els.botThinking.value,
      sessionIdleMinutes: Number(els.botIdleMinutes.value) || 30,
      welcomeMessage: els.botWelcome.value,
      enabled: els.botEnabled.checked,
    };

    els.btnSaveBot.disabled = true;
    try {
      if (editId) {
        await apiJson(`/api/bots/${encodeURIComponent(editId)}`, {
          method: "PUT",
          body: JSON.stringify(payload),
        });
        showToast("已更新机器人配置");
      } else {
        await apiJson("/api/bots", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        showToast("已创建项目机器人");
      }
      closeBotModal();
      await loadBots();
    } catch (err) {
      els.botFormError.textContent = err.message;
      els.botFormError.classList.remove("hidden");
    } finally {
      els.btnSaveBot.disabled = false;
    }
  }

  // ---- Debug Drawer ----

  function getDebugHistory(botId) {
    if (!state.debugHistoryByBot.has(botId)) {
      state.debugHistoryByBot.set(botId, []);
    }
    return state.debugHistoryByBot.get(botId);
  }

  function renderDebugMessages(botId) {
    const history = getDebugHistory(botId);
    if (history.length === 0) {
      els.debugMessages.innerHTML = `<div class="chat-msg chat-msg-system">发送一条消息开始本地调试（不会触发真实 IM，直接测试绑定工作区与权限守卫）</div>`;
      return;
    }

    els.debugMessages.innerHTML = history
      .map((item) => {
        if (item.role === "user") {
          return `<div class="chat-msg chat-msg-user">${escapeHtml(item.text)}</div>`;
        }
        if (item.role === "system") {
          return `<div class="chat-msg chat-msg-system">${escapeHtml(item.text)}</div>`;
        }
        if (item.role === "error") {
          return `<div class="chat-msg chat-msg-error">${escapeHtml(item.text)}</div>`;
        }
        const toolsHtml =
          item.tools && item.tools.length
            ? `<div class="chat-tools">${item.tools
                .map(
                  (t) =>
                    `<span class="tool-chip ${t.isError ? "tool-error" : ""}">${
                      t.done ? (t.isError ? "✕" : "✓") : "⏳"
                    } ${escapeHtml(t.name)}</span>`
                )
                .join("")}</div>`
            : "";
        const metaHtml = item.meta
          ? `<div class="chat-meta">${escapeHtml(item.meta)}</div>`
          : "";
        const contentText = item.text || item.status || "思考中...";
        return `<div class="chat-msg chat-msg-assistant">${toolsHtml}<div>${escapeHtml(contentText)}</div>${metaHtml}</div>`;
      })
      .join("");

    els.debugMessages.scrollTop = els.debugMessages.scrollHeight;
  }

  function openDebugDrawer(bot) {
    state.activeDebugBotId = bot.id;
    els.debugBotTitle.textContent = `本地调试 · ${bot.name}`;
    els.debugBotMeta.textContent = `${bot.permissionProfile} · ${bot.workspaceDir}`;
    renderDebugMessages(bot.id);
    els.debugDrawerBackdrop.classList.remove("hidden");
    els.debugInput.focus();
  }

  function closeDebugDrawer() {
    if (state.debugAbortController) {
      state.debugAbortController.abort();
      state.debugAbortController = null;
    }
    state.debugStreaming = false;
    state.activeDebugBotId = null;
    els.debugDrawerBackdrop.classList.add("hidden");
  }

  async function handleDebugReset() {
    const botId = state.activeDebugBotId;
    if (!botId) return;
    try {
      const res = await apiJson(`/api/bots/${encodeURIComponent(botId)}/debug-reset`, {
        method: "POST",
        body: JSON.stringify({ chatId: "web-debug" }),
      });
      const history = getDebugHistory(botId);
      history.push({
        role: "system",
        text: `已开启新会话（${res.sessionId}）`,
      });
      renderDebugMessages(botId);
      void loadLogs();
      showToast("已重置调试会话");
    } catch (err) {
      showToast(`重置失败：${err.message}`);
    }
  }

  async function handleDebugSubmit(e) {
    e.preventDefault();
    const botId = state.activeDebugBotId;
    if (!botId || state.debugStreaming) return;

    const prompt = els.debugInput.value.trim();
    if (!prompt) return;

    els.debugInput.value = "";
    const history = getDebugHistory(botId);
    history.push({ role: "user", text: prompt });

    const assistantMsg = {
      role: "assistant",
      text: "",
      status: "正在连接...",
      tools: [],
      meta: "",
    };
    history.push(assistantMsg);
    renderDebugMessages(botId);

    state.debugStreaming = true;
    els.btnDebugSend.disabled = true;
    const controller = new AbortController();
    state.debugAbortController = controller;

    try {
      const res = await fetch(`/api/bots/${encodeURIComponent(botId)}/debug-chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt, chatId: "web-debug" }),
        signal: controller.signal,
      });

      if (!res.ok || !res.body) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `请求失败 (${res.status})`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";

      const processBlock = (block) => {
        const lines = block.split("\n");
        let eventType = "message";
        const dataLines = [];
        for (const line of lines) {
          if (line.startsWith("event:")) {
            eventType = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trim());
          }
        }
        if (dataLines.length === 0) return;
        let payload;
        try {
          payload = JSON.parse(dataLines.join("\n"));
        } catch {
          return;
        }

        if (eventType === "status") {
          assistantMsg.status = payload.message || "处理中...";
        } else if (eventType === "tool_start") {
          assistantMsg.tools.push({ name: payload.toolName, done: false, isError: false });
        } else if (eventType === "tool_end") {
          const pending = [...assistantMsg.tools]
            .reverse()
            .find((t) => t.name === payload.toolName && !t.done);
          if (pending) {
            pending.done = true;
            pending.isError = Boolean(payload.isError);
          }
        } else if (eventType === "delta") {
          assistantMsg.text = payload.accumulated ?? assistantMsg.text + (payload.delta || "");
        } else if (eventType === "done") {
          assistantMsg.text = payload.reply || assistantMsg.text || "(无文本输出)";
          const parts = [];
          if (payload.sessionId) parts.push(`session: ${payload.sessionId}`);
          if (typeof payload.durationMs === "number") parts.push(`${payload.durationMs}ms`);
          assistantMsg.meta = parts.join(" · ");
        } else if (eventType === "error") {
          assistantMsg.role = "error";
          assistantMsg.text = payload.message || "执行失败";
        }
        renderDebugMessages(botId);
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sep = buffer.indexOf("\n\n");
        while (sep !== -1) {
          const block = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          if (block.trim()) processBlock(block);
          sep = buffer.indexOf("\n\n");
        }
      }
      if (buffer.trim()) {
        processBlock(buffer);
      }
    } catch (err) {
      if (err.name !== "AbortError") {
        assistantMsg.role = "error";
        assistantMsg.text = `调用失败：${err.message}`;
        renderDebugMessages(botId);
      }
    } finally {
      state.debugStreaming = false;
      state.debugAbortController = null;
      els.btnDebugSend.disabled = false;
      void loadLogs();
      void loadBots();
    }
  }

  // ---- Event Wiring ----

  els.btnAddBot.addEventListener("click", () => openBotModal(null));
  els.btnEmptyAddBot.addEventListener("click", () => openBotModal(null));
  els.btnRefreshBots.addEventListener("click", () => {
    void loadHealthAndChannels();
    void loadBots();
  });
  els.btnRefreshLogs.addEventListener("click", () => void loadLogs());
  els.logBotFilter.addEventListener("change", () => void loadLogs());

  els.btnCloseBotModal.addEventListener("click", closeBotModal);
  els.btnCancelBotModal.addEventListener("click", closeBotModal);
  els.botPlatform.addEventListener("change", () => {
    resetQrUi();
    const editBot = state.bots.find((b) => b.id === els.botEditId.value);
    renderCredentialFields(editBot || null);
  });
  els.tabBtnQr.addEventListener("click", () => setCredTab("qr"));
  els.tabBtnManual.addEventListener("click", () => setCredTab("manual"));
  els.btnGenerateQr.addEventListener("click", () => void generateQrCode());
  els.btnRefreshQr.addEventListener("click", () => void generateQrCode());
  els.btnInspectWorkspace.addEventListener("click", () => void runWorkspaceInspect());
  els.botForm.querySelectorAll('input[name="permissionProfile"]').forEach((el) => {
    el.addEventListener("change", updateRwConfirmVisibility);
  });
  els.botForm.addEventListener("submit", (e) => void handleSaveBot(e));

  els.botGrid.addEventListener("click", async (e) => {
    const btn = e.target.closest("button[data-action]");
    if (!btn) return;
    const action = btn.dataset.action;
    const id = btn.dataset.id;
    const bot = state.bots.find((b) => b.id === id);
    if (!bot) return;

    if (action === "edit") {
      openBotModal(bot);
    } else if (action === "debug") {
      openDebugDrawer(bot);
    } else if (action === "start") {
      btn.disabled = true;
      try {
        await apiJson(`/api/bots/${encodeURIComponent(id)}/start`, { method: "POST" });
        showToast(`已启动 ${bot.name}`);
      } catch (err) {
        showToast(`启动失败：${err.message}`);
      } finally {
        await loadBots();
      }
    } else if (action === "stop") {
      btn.disabled = true;
      try {
        await apiJson(`/api/bots/${encodeURIComponent(id)}/stop`, { method: "POST" });
        showToast(`已停止 ${bot.name}`);
      } catch (err) {
        showToast(`停止失败：${err.message}`);
      } finally {
        await loadBots();
      }
    } else if (action === "delete") {
      if (!confirm(`确定删除机器人「${bot.name}」吗？（不会删除本地项目目录）`)) {
        return;
      }
      try {
        await apiJson(`/api/bots/${encodeURIComponent(id)}`, { method: "DELETE" });
        showToast(`已删除 ${bot.name}`);
        await loadBots();
        await loadLogs();
      } catch (err) {
        showToast(`删除失败：${err.message}`);
      }
    }
  });

  els.logsContainer.addEventListener("click", (e) => {
    const row = e.target.closest("[data-toggle-log]");
    if (!row) return;
    const detail = document.getElementById(`logDetail_${row.dataset.toggleLog}`);
    if (detail) {
      detail.classList.toggle("hidden");
    }
  });

  els.btnCloseDebugDrawer.addEventListener("click", closeDebugDrawer);
  els.btnDebugReset.addEventListener("click", () => void handleDebugReset());
  els.debugForm.addEventListener("submit", (e) => void handleDebugSubmit(e));
  els.debugInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      els.debugForm.requestSubmit();
    }
  });

  // Initial load + periodic status refresh
  async function init() {
    try {
      await loadHealthAndChannels();
      await loadBots();
      await loadLogs();
    } catch (err) {
      showToast(`初始化失败：${err.message}`);
    }

    setInterval(() => {
      if (!document.hidden) {
        void loadBots().catch(() => {});
      }
    }, 5000);
  }

  void init();
})();
