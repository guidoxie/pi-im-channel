(function () {
  const ICONS = {
    chat: `<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2.5 3.8A1.3 1.3 0 0 1 3.8 2.5h8.4a1.3 1.3 0 0 1 1.3 1.3v6.4a1.3 1.3 0 0 1-1.3 1.3H6.5L3.3 13.8a.4.4 0 0 1-.65-.32V11.5h-.15a1.3 1.3 0 0 1-1.3-1.3Z" stroke-linejoin="round"/></svg>`,
    config: `<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="8" r="2.2"/><path d="M8 2.2v1.3M8 12.5v1.3M2.2 8h1.3M12.5 8h1.3M3.9 3.9l.95.95M11.15 11.15l.95.95M12.1 3.9l-.95.95M4.85 11.15l-.95.95" stroke-linecap="round"/></svg>`,
    play: `<svg class="icon" viewBox="0 0 16 16" fill="currentColor"><path d="M5 3.5v9l7.5-4.5L5 3.5Z"/></svg>`,
    stop: `<svg class="icon" viewBox="0 0 16 16" fill="currentColor"><rect x="4" y="4" width="8" height="8" rx="1.5"/></svg>`,
    more: `<svg class="icon" viewBox="0 0 16 16" fill="currentColor"><circle cx="3.5" cy="8" r="1.25"/><circle cx="8" cy="8" r="1.25"/><circle cx="12.5" cy="8" r="1.25"/></svg>`,
    group: `<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="6" cy="5.5" r="2.1"/><path d="M2.2 13c0-2 1.7-3.4 3.8-3.4s3.8 1.4 3.8 3.4" stroke-linecap="round"/><circle cx="11.2" cy="6.2" r="1.7"/><path d="M11 9.8c1.6.2 2.8 1.3 2.8 3.2" stroke-linecap="round"/></svg>`,
    person: `<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="5.5" r="2.4"/><path d="M3.2 13.2c0-2.2 2.1-3.6 4.8-3.6s4.8 1.4 4.8 3.6" stroke-linecap="round"/></svg>`,
    chevron: `<svg class="tree-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m6 4 4 4-4 4" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
    tool: `<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M10.4 3.2a2.7 2.7 0 0 0-3.3 3.6L3.3 10.6a1.3 1.3 0 0 0 1.9 1.9L9 8.7a2.7 2.7 0 0 0 3.6-3.3l-1.5 1.5-1.6-.4-.4-1.6 1.3-1.7Z" stroke-linejoin="round"/></svg>`,
    copy: `<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.5"/><path d="M3 10.5v-6A1.5 1.5 0 0 1 4.5 3h6" stroke-linecap="round"/></svg>`,
    edit: `<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M11.3 2.7a1.5 1.5 0 0 1 2.1 2.1l-7.2 7.2-2.7.6.6-2.7 7.2-7.2Z" stroke-linejoin="round"/></svg>`,
    send: `<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M14 2.5 7.3 9.2M14 2.5l-4.2 11-2.5-4.3L3 6.7 14 2.5Z" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
    trash: `<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 4.5h10M6 4.5V3.2c0-.4.3-.7.7-.7h2.6c.4 0 .7.3.7.7v1.3M4.5 4.5l.6 8.3c.05.65.58 1.2 1.24 1.2h3.32c.66 0 1.2-.55 1.24-1.2l.6-8.3" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  };

  const state = {
    health: null,
    channels: [],
    bots: [],
    botsFingerprint: "",
    hasInitialBotsRendered: false,
    openPopoverBotId: null,

    conv: {
      botId: null,
      chatType: "",
      keyword: "",
      tree: {
        counts: { all: 0, group: 0, single: 0 },
        conversations: [],
      },
      expandedPeerKeys: new Set(),
      selectedPeerKey: null,
      selectedSessionId: null,
      messages: [],
    },

    qrPollTimer: null,
    qrScode: null,

    send: {
      botId: null,
      peers: [],
      sending: false,
      historyByBot: new Map(),
    },

    rename: {
      botId: null,
      kind: "user",
      entityId: "",
      currentAlias: "",
      resolvedName: "",
      saving: false,
    },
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
    botCountBadge: document.getElementById("botCountBadge"),
    botsLiveSummary: document.getElementById("botsLiveSummary"),
    botGrid: document.getElementById("botGrid"),
    botEmptyState: document.getElementById("botEmptyState"),

    // Bot Conversation Chat Modal
    convModalBackdrop: document.getElementById("convModalBackdrop"),
    convBotEmblem: document.getElementById("convBotEmblem"),
    convModalTitle: document.getElementById("convModalTitle"),
    convBotPlatformBadge: document.getElementById("convBotPlatformBadge"),
    convModalMeta: document.getElementById("convModalMeta"),
    btnRefreshConvNames: document.getElementById("btnRefreshConvNames"),
    btnRefreshConv: document.getElementById("btnRefreshConv"),
    btnCloseConvModal: document.getElementById("btnCloseConvModal"),
    convSearchInput: document.getElementById("convSearchInput"),
    convTypeTabs: document.getElementById("convTypeTabs"),
    convCountAll: document.getElementById("convCountAll"),
    convCountGroup: document.getElementById("convCountGroup"),
    convCountSingle: document.getElementById("convCountSingle"),
    convTree: document.getElementById("convTree"),
    convChatHeader: document.getElementById("convChatHeader"),
    convChatMessages: document.getElementById("convChatMessages"),

    // Bot Config Modal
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
    botWelcome: document.getElementById("botWelcome"),
    botEnabled: document.getElementById("botEnabled"),
    botFormError: document.getElementById("botFormError"),
    btnSaveBot: document.getElementById("btnSaveBot"),

    // Proactive Send Test Modal
    sendModalBackdrop: document.getElementById("sendModalBackdrop"),
    sendModalTitle: document.getElementById("sendModalTitle"),
    sendBotPlatformBadge: document.getElementById("sendBotPlatformBadge"),
    sendBotStatusChip: document.getElementById("sendBotStatusChip"),
    sendBotStatusDot: document.getElementById("sendBotStatusDot"),
    sendBotStatusText: document.getElementById("sendBotStatusText"),
    btnCloseSendModal: document.getElementById("btnCloseSendModal"),
    btnCancelSendModal: document.getElementById("btnCancelSendModal"),
    sendForm: document.getElementById("sendForm"),
    sendConnWarn: document.getElementById("sendConnWarn"),
    btnRefreshSendPeers: document.getElementById("btnRefreshSendPeers"),
    sendPeerSelect: document.getElementById("sendPeerSelect"),
    sendChatId: document.getElementById("sendChatId"),
    sendChatType: document.getElementById("sendChatType"),
    sendMessageType: document.getElementById("sendMessageType"),
    sendByteCount: document.getElementById("sendByteCount"),
    sendContent: document.getElementById("sendContent"),
    sendFormError: document.getElementById("sendFormError"),
    sendHistorySection: document.getElementById("sendHistorySection"),
    sendHistoryList: document.getElementById("sendHistoryList"),
    btnSendSubmit: document.getElementById("btnSendSubmit"),

    // Rename Entity Alias Modal
    renameModalBackdrop: document.getElementById("renameModalBackdrop"),
    renameModalTitle: document.getElementById("renameModalTitle"),
    btnCloseRenameModal: document.getElementById("btnCloseRenameModal"),
    btnCancelRenameModal: document.getElementById("btnCancelRenameModal"),
    btnClearRenameAlias: document.getElementById("btnClearRenameAlias"),
    btnSaveRenameAlias: document.getElementById("btnSaveRenameAlias"),
    renameForm: document.getElementById("renameForm"),
    renameKindBadge: document.getElementById("renameKindBadge"),
    renameEntityIdText: document.getElementById("renameEntityIdText"),
    renameResolvedRow: document.getElementById("renameResolvedRow"),
    renameResolvedNameText: document.getElementById("renameResolvedNameText"),
    renameAliasInput: document.getElementById("renameAliasInput"),
    renameFormError: document.getElementById("renameFormError"),

    toast: document.getElementById("toast"),
  };

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // Safe, dependency-free Markdown renderer (escapes all raw HTML first)
  function renderMarkdown(raw) {
    const text = String(raw ?? "").replace(/\r\n?/g, "\n");
    if (!text.trim()) return "";

    const codeBlocks = [];
    const withCodeTokens = text.replace(/```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g, (_, lang, code) => {
      const idx = codeBlocks.length;
      const cls = lang ? ` class="lang-${escapeHtml(lang)}"` : "";
      codeBlocks.push(`<pre><code${cls}>${escapeHtml(code.replace(/\n$/, ""))}</code></pre>`);
      return `\n@@CODEBLOCK_${idx}@@\n`;
    });

    const formatInline = (line) => {
      const inlineCodes = [];
      let s = escapeHtml(line);
      s = s.replace(/`([^`]+)`/g, (_, code) => {
        const idx = inlineCodes.length;
        inlineCodes.push(`<code>${code}</code>`);
        return `@@INLINECODE_${idx}@@`;
      });
      // Safe http/https links only
      s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => {
        return `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
      });
      s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
      s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
      s = s.replace(/@@INLINECODE_(\d+)@@/g, (_, i) => inlineCodes[Number(i)] || "");
      return s;
    };

    const splitTableRow = (rowLine) => {
      let s = rowLine.trim();
      if (s.startsWith("|")) s = s.slice(1);
      if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
      const cells = [];
      let buf = "";
      let inCode = false;
      for (let k = 0; k < s.length; k += 1) {
        const ch = s[k];
        if (ch === "\\" && !inCode && k + 1 < s.length && s[k + 1] === "|") {
          buf += "|";
          k += 1;
          continue;
        }
        if (ch === "`") {
          inCode = !inCode;
          buf += ch;
          continue;
        }
        if (ch === "|" && !inCode) {
          cells.push(buf.trim());
          buf = "";
          continue;
        }
        buf += ch;
      }
      cells.push(buf.trim());
      return cells;
    };

    const parseTableAlignments = (sepLine) => {
      if (!sepLine || !sepLine.includes("|")) return null;
      const cells = splitTableRow(sepLine);
      if (cells.length === 0) return null;
      const aligns = [];
      for (const cell of cells) {
        if (!/^:?-{2,}:?$/.test(cell)) return null;
        if (cell.startsWith(":") && cell.endsWith(":")) aligns.push("center");
        else if (cell.endsWith(":")) aligns.push("right");
        else aligns.push("left");
      }
      return aligns;
    };

    const isTableStart = (idx) => {
      if (idx + 1 >= lines.length) return false;
      if (!lines[idx].includes("|")) return false;
      return parseTableAlignments(lines[idx + 1]) !== null;
    };

    const lines = withCodeTokens.split("\n");
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      if (!trimmed) {
        i += 1;
        continue;
      }

      const codeToken = /^@@CODEBLOCK_(\d+)@@$/.exec(trimmed);
      if (codeToken) {
        out.push(codeBlocks[Number(codeToken[1])] || "");
        i += 1;
        continue;
      }

      if (isTableStart(i)) {
        const headers = splitTableRow(lines[i]);
        const aligns = parseTableAlignments(lines[i + 1]) || [];
        const colCount = Math.max(headers.length, aligns.length);
        i += 2;

        const bodyRows = [];
        while (i < lines.length && lines[i].trim() !== "" && lines[i].includes("|")) {
          bodyRows.push(splitTableRow(lines[i]));
          i += 1;
        }

        const alignAttr = (colIdx) => {
          const al = aligns[colIdx];
          return al && al !== "left" ? ` style="text-align:${al}"` : "";
        };

        const thead = `<thead><tr>${Array.from({ length: colCount }, (_, c) =>
          `<th${alignAttr(c)}>${formatInline(headers[c] ?? "")}</th>`
        ).join("")}</tr></thead>`;

        const tbody = bodyRows.length
          ? `<tbody>${bodyRows
              .map(
                (row) =>
                  `<tr>${Array.from({ length: colCount }, (_, c) =>
                    `<td${alignAttr(c)}>${formatInline(row[c] ?? "")}</td>`
                  ).join("")}</tr>`
              )
              .join("")}</tbody>`
          : "";

        out.push(`<div class="md-table-wrap"><table>${thead}${tbody}</table></div>`);
        continue;
      }

      if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
        out.push("<hr />");
        i += 1;
        continue;
      }

      const heading = /^(#{1,4})\s+(.+)$/.exec(trimmed);
      if (heading) {
        const level = heading[1].length;
        out.push(`<h${level}>${formatInline(heading[2])}</h${level}>`);
        i += 1;
        continue;
      }

      if (trimmed.startsWith(">")) {
        const quoteLines = [];
        while (i < lines.length && lines[i].trim().startsWith(">")) {
          quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
          i += 1;
        }
        out.push(`<blockquote>${quoteLines.map(formatInline).join("<br />")}</blockquote>`);
        continue;
      }

      if (/^[-*+]\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
          items.push(`<li>${formatInline(lines[i].trim().replace(/^[-*+]\s+/, ""))}</li>`);
          i += 1;
        }
        out.push(`<ul>${items.join("")}</ul>`);
        continue;
      }

      if (/^\d+\.\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
          items.push(`<li>${formatInline(lines[i].trim().replace(/^\d+\.\s+/, ""))}</li>`);
          i += 1;
        }
        out.push(`<ol>${items.join("")}</ol>`);
        continue;
      }

      const paraLines = [];
      while (
        i < lines.length &&
        lines[i].trim() !== "" &&
        !isTableStart(i) &&
        !/^@@CODEBLOCK_\d+@@$/.test(lines[i].trim()) &&
        !/^(#{1,4})\s+/.test(lines[i].trim()) &&
        !lines[i].trim().startsWith(">") &&
        !/^[-*+]\s+/.test(lines[i].trim()) &&
        !/^\d+\.\s+/.test(lines[i].trim()) &&
        !/^(-{3,}|\*{3,}|_{3,})$/.test(lines[i].trim())
      ) {
        paraLines.push(formatInline(lines[i]));
        i += 1;
      }
      out.push(`<p>${paraLines.join("<br />")}</p>`);
    }

    return out.join("");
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

  async function copyToClipboard(text, successMsg) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      showToast(successMsg || "已复制到剪贴板");
    } catch {
      showToast("复制失败，请手动复制");
    }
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
        return { label: "在线", dot: "dot-ok dot-pulse", chipClass: "status-connected" };
      case "connecting":
        return { label: "连接中", dot: "dot-warn", chipClass: "" };
      case "reconnecting":
        return { label: "重连中", dot: "dot-warn", chipClass: "" };
      case "error":
        return { label: "异常", dot: "dot-error", chipClass: "status-error" };
      case "stopped":
      default:
        return { label: "已停止", dot: "dot-muted", chipClass: "" };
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
      const pad = (n) => String(n).padStart(2, "0");
      return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
        d.getMinutes()
      )}`;
    } catch {
      return iso;
    }
  }

  function formatTimeWithSeconds(iso) {
    if (!iso) return "-";
    try {
      const d = new Date(iso);
      const pad = (n) => String(n).padStart(2, "0");
      return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
        d.getMinutes()
      )}:${pad(d.getSeconds())}`;
    } catch {
      return iso;
    }
  }

  function formatRelativeTime(iso) {
    if (!iso) return "无记录";
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return "-";
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return "刚刚";
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m 前`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h 前`;
    if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)}d 前`;
    return formatTime(iso).slice(0, 5);
  }

  function formatDuration(ms) {
    const val = Number(ms);
    if (!Number.isFinite(val) || val <= 0) return "0ms";
    if (val < 1000) return `${Math.round(val)}ms`;
    if (val < 60000) return `${(val / 1000).toFixed(1)}s`;
    const mins = Math.floor(val / 60000);
    const secs = Math.round((val % 60000) / 1000);
    return `${mins}m ${secs}s`;
  }

  function initialsFor(label) {
    const clean = String(label || "?").trim();
    if (!clean) return "?";
    const caps = clean.match(/[A-Z]/g);
    if (caps && caps.length >= 2) {
      return `${caps[0]}${caps[1]}`;
    }
    const parts = clean.split(/[\s._-]+/).filter(Boolean);
    if (parts.length >= 2) {
      return (parts[0][0] + parts[1][0]).toUpperCase();
    }
    return clean.slice(0, 2).toUpperCase();
  }

  function summarizeTools(toolsUsed) {
    const counts = new Map();
    for (const t of toolsUsed || []) {
      counts.set(t, (counts.get(t) || 0) + 1);
    }
    return [...counts.entries()].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name));
  }

  // ---- Health & Channels ----

  async function loadHealthAndChannels() {
    const [health, channelsRes] = await Promise.all([
      apiJson("/api/health"),
      apiJson("/api/channels"),
    ]);
    state.health = health;
    state.channels = channelsRes.channels || [];

    const runner = health.runner || {};
    els.healthRunnerDot.className = `dot ${runner.ok ? "dot-ok dot-pulse" : "dot-error"}`;
    els.healthRunnerText.textContent = `${runner.name || "runner"} · ${
      runner.detail || (runner.ok ? "就绪" : "异常")
    }`;

    const chNames = state.channels.map((c) => c.displayName).join(" / ");
    const queue = health.queue || {};
    const queueInfo =
      typeof queue.maxConcurrency === "number"
        ? ` · 并发 ${queue.active ?? 0}/${queue.maxConcurrency}`
        : "";
    els.healthChannelsText.textContent = `${chNames || "无"}${queueInfo}`;

    els.healthDataDirText.textContent = health.dataDir || "-";
    els.healthDataDirPill.title = health.dataDir ? `点击复制：${health.dataDir}` : "";

    renderPlatformOptions();
  }

  function renderPlatformOptions() {
    const prev = els.botPlatform.value;
    els.botPlatform.innerHTML = state.channels
      .map(
        (c) =>
          `<option value="${escapeHtml(c.platform)}">${escapeHtml(c.displayName)} (${escapeHtml(
            c.platform
          )})</option>`
      )
      .join("");
    if (prev && state.channels.some((c) => c.platform === prev)) {
      els.botPlatform.value = prev;
    }
  }

  // ---- Bots Grid ----

  async function loadBots(forceRender = false) {
    const res = await apiJson("/api/bots");
    const bots = res.bots || [];
    const nextFp = JSON.stringify({
      bots,
      openConvBot: state.conv.botId,
      openPopover: state.openPopoverBotId,
    });

    state.bots = bots;
    if (forceRender || nextFp !== state.botsFingerprint) {
      state.botsFingerprint = nextFp;
      renderBots();
    }
    if (state.send.botId) {
      updateSendModalBotStatus();
    }
  }

  function renderBots() {
    els.botCountBadge.textContent = String(state.bots.length);

    const onlineCount = state.bots.filter((b) => b.runtimeStatus?.state === "connected").length;
    const activeTasksTotal = state.bots.reduce(
      (sum, b) => sum + (b.runtimeStatus?.activeTasks ?? 0),
      0
    );
    const totalLogs = state.bots.reduce((sum, b) => sum + (b.logSummary?.total ?? 0), 0);

    els.botsLiveSummary.innerHTML =
      state.bots.length > 0
        ? `
          <span class="live-summary-pill"><span class="dot ${
            onlineCount > 0 ? "dot-ok" : "dot-muted"
          }"></span>在线 ${onlineCount}/${state.bots.length}</span>
          <span class="live-summary-pill">执行中 ${activeTasksTotal}</span>
          <span class="live-summary-pill">累计对话 ${totalLogs}</span>
        `
        : "";

    if (state.bots.length === 0) {
      els.botGrid.innerHTML = "";
      els.botEmptyState.classList.remove("hidden");
      return;
    }
    els.botEmptyState.classList.add("hidden");

    const shouldAnimate = !state.hasInitialBotsRendered;
    state.hasInitialBotsRendered = true;

    els.botGrid.innerHTML = state.bots
      .map((bot, idx) => {
        const runtimeState = bot.runtimeStatus?.state || "stopped";
        const st = statusMeta(runtimeState);
        const isRunning = runtimeState !== "stopped";
        const isConvOpen = state.conv.botId === bot.id;
        const isPopoverOpen = state.openPopoverBotId === bot.id;

        const inspect = bot.workspaceInspect || {};
        const logSummary = bot.logSummary || {
          total: 0,
          groupCount: 0,
          singleCount: 0,
          distinctGroups: 0,
          distinctUsers: 0,
          errorCount: 0,
        };

        const flagsHtml = [];
        if (inspect.exists && inspect.isDirectory) {
          flagsHtml.push(
            inspect.hasAgentsMd
              ? `<span class="ws-flag ws-flag-ok">AGENTS.md</span>`
              : `<span class="ws-flag">无 AGENTS.md</span>`
          );
          if (inspect.hasClaudeMd) flagsHtml.push(`<span class="ws-flag ws-flag-ok">CLAUDE.md</span>`);
          if (inspect.isGitRepo) flagsHtml.push(`<span class="ws-flag">Git</span>`);
          flagsHtml.push(`<span class="ws-flag">${inspect.markdownFileCount ?? 0} .md</span>`);
          if (inspect.scripts?.length) {
            flagsHtml.push(`<span class="ws-flag">${inspect.scripts.length} scripts</span>`);
          }
        } else {
          flagsHtml.push(`<span class="ws-flag ws-flag-warn">目录不可访问</span>`);
        }

        const errorHtml = bot.runtimeStatus?.lastError
          ? `<div class="bot-error-banner">${escapeHtml(bot.runtimeStatus.lastError)}</div>`
          : "";

        const animStyle = shouldAnimate ? `style="animation-delay:${idx * 55}ms"` : "";

        return `
          <article
            class="bot-card state-${escapeHtml(runtimeState)} ${isConvOpen ? "is-log-active" : ""} ${
              shouldAnimate ? "animate-in" : ""
            }"
            data-bot-id="${escapeHtml(bot.id)}"
            ${animStyle}
          >
            <div class="bot-card-accent-bar"></div>
            <div class="bot-card-body">
              <div class="bot-card-top">
                <div class="bot-title-wrap">
                  <div class="bot-name-row">
                    <h3 class="bot-name" title="${escapeHtml(bot.name)}">${escapeHtml(bot.name)}</h3>
                  </div>
                  <div class="badge-row">
                    <span class="badge badge-platform">${escapeHtml(
                      bot.platformDisplayName || bot.platform
                    )} · ${escapeHtml(bot.platform)}</span>
                    <span class="badge badge-${escapeHtml(bot.permissionProfile)}">${escapeHtml(
                      profileLabel(bot.permissionProfile)
                    )}</span>
                  </div>
                </div>
                <div class="status-chip ${st.chipClass}">
                  <span class="dot ${st.dot}"></span>
                  <span>${st.label}</span>
                </div>
              </div>

              <div class="bot-workspace-box">
                <div class="bot-path-row">
                  <span class="bot-path" title="${escapeHtml(bot.workspaceDir)}">${escapeHtml(
                    bot.workspaceDir
                  )}</span>
                </div>
                <div class="bot-flags">${flagsHtml.join("")}</div>
              </div>

              <div class="bot-metrics-row">
                <button
                  type="button"
                  class="bot-metric-cell metric-group"
                  data-action="conv-group"
                  data-id="${escapeHtml(bot.id)}"
                  title="打开会话弹窗（筛选群聊）"
                >
                  <span class="metric-label">${ICONS.group} 群聊</span>
                  <span class="metric-value">${logSummary.distinctGroups} <span class="metric-sub">(${
                    logSummary.groupCount
                  }条)</span></span>
                </button>
                <button
                  type="button"
                  class="bot-metric-cell metric-person"
                  data-action="conv-single"
                  data-id="${escapeHtml(bot.id)}"
                  title="打开会话弹窗（筛选单聊）"
                >
                  <span class="metric-label">${ICONS.person} 单聊 / 人</span>
                  <span class="metric-value">${logSummary.distinctUsers} <span class="metric-sub">(${
                    logSummary.singleCount
                  }条)</span></span>
                </button>
                <div class="bot-metric-cell" title="当前运行中 / 排队任务数">
                  <span class="metric-label">任务 / 活跃</span>
                  <span class="metric-value">${bot.runtimeStatus?.activeTasks ?? 0}/${
                    bot.runtimeStatus?.queuedTasks ?? 0
                  } <span class="metric-sub">${escapeHtml(
                    formatRelativeTime(logSummary.lastActiveAt)
                  )}</span></span>
                </div>
              </div>

              ${errorHtml}
            </div>

            <!-- Bottom Card Menu Entry Bar -->
            <nav class="bot-card-menu" aria-label="${escapeHtml(bot.name)} 快捷菜单">
              <div class="card-menu-primary">
                <button
                  type="button"
                  class="card-menu-item ${isConvOpen ? "is-active" : ""}"
                  data-action="conv"
                  data-id="${escapeHtml(bot.id)}"
                  title="打开该机器人的聊天会话记录弹窗"
                >
                  ${ICONS.chat}
                  <span>会话记录</span>
                  <span class="menu-count">${logSummary.total}</span>
                </button>

                <button
                  type="button"
                  class="card-menu-item"
                  data-action="send"
                  data-id="${escapeHtml(bot.id)}"
                  title="测试通过 IM 主动推送消息"
                >
                  ${ICONS.send}
                  <span>主动推送</span>
                </button>

                <button
                  type="button"
                  class="card-menu-item"
                  data-action="edit"
                  data-id="${escapeHtml(bot.id)}"
                  title="编辑机器人与工作区配置"
                >
                  ${ICONS.config}
                  <span>配置</span>
                </button>
              </div>

              <div class="card-menu-secondary">
                ${
                  isRunning
                    ? `<button type="button" class="card-menu-item menu-power-stop" data-action="stop" data-id="${escapeHtml(
                        bot.id
                      )}" title="停止 IM 长连接">${ICONS.stop}<span>停止</span></button>`
                    : `<button type="button" class="card-menu-item menu-power-start" data-action="start" data-id="${escapeHtml(
                        bot.id
                      )}" title="启动 IM 长连接">${ICONS.play}<span>启动</span></button>`
                }

                <button
                  type="button"
                  class="card-menu-item ${isPopoverOpen ? "is-active" : ""}"
                  data-action="toggle-menu"
                  data-id="${escapeHtml(bot.id)}"
                  aria-expanded="${isPopoverOpen ? "true" : "false"}"
                  aria-label="更多菜单"
                  title="更多菜单入口"
                >
                  ${ICONS.more}
                </button>

                <div class="card-popover-menu ${isPopoverOpen ? "" : "hidden"}" data-popover-for="${escapeHtml(
                  bot.id
                )}">
                  <div class="popover-section-label">会话记录直达</div>
                  <button type="button" class="popover-item" data-action="conv-group" data-id="${escapeHtml(
                    bot.id
                  )}">
                    <span class="popover-item-left">${ICONS.group} 群聊会话</span>
                    <span class="menu-count">${logSummary.distinctGroups}</span>
                  </button>
                  <button type="button" class="popover-item" data-action="conv-single" data-id="${escapeHtml(
                    bot.id
                  )}">
                    <span class="popover-item-left">${ICONS.person} 单聊会话</span>
                    <span class="menu-count">${logSummary.distinctUsers}</span>
                  </button>
                  <div class="popover-divider"></div>
                  <div class="popover-section-label">工作区管理</div>
                  <button type="button" class="popover-item" data-action="send" data-id="${escapeHtml(
                    bot.id
                  )}">
                    <span class="popover-item-left">${ICONS.send} 主动发送测试</span>
                  </button>
                  <button type="button" class="popover-item" data-action="copy-path" data-id="${escapeHtml(
                    bot.id
                  )}">
                    <span class="popover-item-left">${ICONS.copy} 复制工作区路径</span>
                  </button>
                  <button type="button" class="popover-item" data-action="edit" data-id="${escapeHtml(
                    bot.id
                  )}">
                    <span class="popover-item-left">${ICONS.config} 编辑配置</span>
                  </button>
                  <div class="popover-divider"></div>
                  <button type="button" class="popover-item popover-item-danger" data-action="delete" data-id="${escapeHtml(
                    bot.id
                  )}">
                    <span class="popover-item-left">${ICONS.trash} 删除机器人</span>
                  </button>
                </div>
              </div>
            </nav>
          </article>
        `;
      })
      .join("");
  }

  // ---- Bot Conversations Chat Modal ----

  function getActiveConvBot() {
    return state.bots.find((b) => b.id === state.conv.botId) || null;
  }

  function openConversationModal(bot, initialChatType = "") {
    state.openPopoverBotId = null;
    state.conv.botId = bot.id;
    state.conv.chatType = initialChatType;
    state.conv.keyword = "";
    state.conv.expandedPeerKeys = new Set();
    state.conv.selectedPeerKey = null;
    state.conv.selectedSessionId = null;
    state.conv.messages = [];

    els.convBotEmblem.textContent = initialsFor(bot.name);
    els.convModalTitle.textContent = `${bot.name} · 会话记录`;
    els.convBotPlatformBadge.textContent = `${bot.platformDisplayName || bot.platform} · ${bot.platform}`;
    els.convModalMeta.textContent = `${profileLabel(bot.permissionProfile)} · ${bot.workspaceDir}`;
    els.convSearchInput.value = "";

    updateConvTypeTabsUI();
    els.convModalBackdrop.classList.remove("hidden");
    document.body.style.overflow = "hidden";
    state.botsFingerprint = "";
    renderBots();

    void loadConversationTree({ autoSelectLatest: true });
  }

  function closeConversationModal() {
    state.conv.botId = null;
    els.convModalBackdrop.classList.add("hidden");
    document.body.style.overflow = "";
    state.botsFingerprint = "";
    renderBots();
  }

  function updateConvTypeTabsUI() {
    els.convTypeTabs.querySelectorAll(".conv-type-tab").forEach((btn) => {
      btn.classList.toggle("active", (btn.dataset.chatType || "") === state.conv.chatType);
    });
  }

  async function loadConversationTree({ autoSelectLatest = false } = {}) {
    const botId = state.conv.botId;
    if (!botId) return;

    const qs = new URLSearchParams();
    if (state.conv.chatType) qs.set("chatType", state.conv.chatType);
    if (state.conv.keyword.trim()) qs.set("q", state.conv.keyword.trim());

    try {
      const tree = await apiJson(
        `/api/bots/${encodeURIComponent(botId)}/conversations${qs.toString() ? `?${qs.toString()}` : ""}`
      );
      if (state.conv.botId !== botId) return; // modal switched or closed

      state.conv.tree = tree || {
        counts: { all: 0, group: 0, single: 0 },
        conversations: [],
      };

      const counts = state.conv.tree.counts || { all: 0, group: 0, single: 0 };
      els.convCountAll.textContent = String(counts.all ?? 0);
      els.convCountGroup.textContent = String(counts.group ?? 0);
      els.convCountSingle.textContent = String(counts.single ?? 0);

      const peers = state.conv.tree.conversations || [];
      const currentPeer = peers.find((p) => p.key === state.conv.selectedPeerKey);
      const currentSessionExists =
        currentPeer &&
        currentPeer.sessions.some((s) => s.sessionId === state.conv.selectedSessionId);

      if (autoSelectLatest || !currentSessionExists) {
        if (peers.length > 0 && peers[0].sessions.length > 0) {
          const firstPeer = peers[0];
          const latestSession = firstPeer.sessions[0];
          state.conv.expandedPeerKeys.add(firstPeer.key);
          state.conv.selectedPeerKey = firstPeer.key;
          state.conv.selectedSessionId = latestSession.sessionId;
          renderConvTree();
          await loadSelectedSessionMessages(true);
        } else {
          state.conv.selectedPeerKey = null;
          state.conv.selectedSessionId = null;
          state.conv.messages = [];
          renderConvTree();
          renderConvChatPane();
        }
      } else {
        renderConvTree();
        await loadSelectedSessionMessages(false);
      }
    } catch (err) {
      showToast(`加载会话树失败：${err.message}`);
    }
  }

  async function loadSelectedSessionMessages(scrollToBottom = true) {
    const botId = state.conv.botId;
    const peer = (state.conv.tree.conversations || []).find(
      (p) => p.key === state.conv.selectedPeerKey
    );
    const sessionId = state.conv.selectedSessionId;

    if (!botId || !peer || !sessionId) {
      state.conv.messages = [];
      renderConvChatPane();
      return;
    }

    const qs = new URLSearchParams({
      chatType: peer.chatType,
      chatId: peer.chatId,
      sessionId,
    });

    try {
      const res = await apiJson(
        `/api/bots/${encodeURIComponent(botId)}/conversations/messages?${qs.toString()}`
      );
      if (state.conv.botId !== botId || state.conv.selectedSessionId !== sessionId) return;
      state.conv.messages = res.messages || [];
      renderConvChatPane(scrollToBottom);
    } catch (err) {
      showToast(`加载会话内容失败：${err.message}`);
    }
  }

  function renderPeerAvatar(peer) {
    if (peer.chatType === "group") {
      return `<div class="peer-avatar peer-avatar-group">${ICONS.group}</div>`;
    }
    return `<div class="peer-avatar peer-avatar-single">${escapeHtml(initialsFor(peer.displayName))}</div>`;
  }

  function renderPeerTypeLabel(chatType) {
    if (chatType === "group") return `<span class="peer-type-mini peer-type-group">群聊</span>`;
    return `<span class="peer-type-mini peer-type-single">单聊</span>`;
  }

  function renderConvTree() {
    const peers = state.conv.tree.conversations || [];
    if (peers.length === 0) {
      const emptyMsg = state.conv.keyword.trim()
        ? "没有匹配的人、群或聊天内容"
        : "该机器人暂无对应类型的聊天记录";
      els.convTree.innerHTML = `<div class="tree-empty">${escapeHtml(emptyMsg)}</div>`;
      return;
    }

    els.convTree.innerHTML = peers
      .map((peer) => {
        const isExpanded = state.conv.expandedPeerKeys.has(peer.key);
        const sessionCount = peer.sessions.length;
        const subMeta =
          peer.chatType === "group" && peer.participants.length > 0
            ? `${peer.participants.length} 人 · ${sessionCount} 个会话`
            : `${sessionCount} 个会话 · ${peer.turnCount} 轮`;

        const sessionsHtml = isExpanded
          ? `
            <div class="tree-session-list">
              ${peer.sessions
                .map((s, idx) => {
                  const isActive =
                    state.conv.selectedPeerKey === peer.key &&
                    state.conv.selectedSessionId === s.sessionId;
                  const sessionLabel = `会话 ${peer.sessions.length - idx}`;
                  return `
                    <button
                      type="button"
                      class="tree-session-item ${isActive ? "active" : ""}"
                      data-peer-key="${escapeHtml(peer.key)}"
                      data-session-id="${escapeHtml(s.sessionId)}"
                    >
                      <div class="session-item-top">
                        <span class="session-gen-tag">${escapeHtml(sessionLabel)}</span>
                        <span class="session-item-meta">${s.turnCount} 轮 · ${escapeHtml(
                          formatRelativeTime(s.lastAt)
                        )}</span>
                      </div>
                      <div class="session-item-title" title="${escapeHtml(s.title)}">${escapeHtml(
                        s.title
                      )}</div>
                    </button>
                  `;
                })
                .join("")}
            </div>
          `
          : "";

        return `
          <div class="tree-peer-group">
            <button
              type="button"
              class="tree-peer-row ${isExpanded ? "is-expanded" : ""}"
              data-toggle-peer="${escapeHtml(peer.key)}"
              aria-expanded="${isExpanded ? "true" : "false"}"
            >
              ${ICONS.chevron}
              ${renderPeerAvatar(peer)}
              <div class="tree-peer-info">
                <div class="tree-peer-top">
                  <span class="tree-peer-name" title="${escapeHtml(
                    peer.displayName !== peer.chatId
                      ? `${peer.displayName} (${peer.chatId})`
                      : peer.displayName
                  )}">${escapeHtml(peer.displayName)}</span>
                  <span class="tree-peer-time">${escapeHtml(formatRelativeTime(peer.lastAt))}</span>
                </div>
                <div class="tree-peer-sub">
                  ${renderPeerTypeLabel(peer.chatType)}
                  <span>${escapeHtml(subMeta)}</span>
                </div>
              </div>
            </button>
            ${sessionsHtml}
          </div>
        `;
      })
      .join("");
  }

  function renderConvChatPane(scrollToBottom = false) {
    const bot = getActiveConvBot();
    const peer = (state.conv.tree.conversations || []).find(
      (p) => p.key === state.conv.selectedPeerKey
    );
    const session = peer?.sessions.find((s) => s.sessionId === state.conv.selectedSessionId);

    if (!peer || !session) {
      els.convChatHeader.classList.add("hidden");
      els.convChatHeader.innerHTML = "";
      els.convChatMessages.innerHTML = `
        <div class="conv-chat-empty">
          <div class="conv-chat-empty-icon">${ICONS.chat}</div>
          <div>选择左侧的联系人或群聊会话，即可在此查看完整对话记录。</div>
        </div>
      `;
      return;
    }

    const messages = state.conv.messages || [];
    const qaTurns = messages.filter((m) => m.status !== "reset");
    const avgMs =
      qaTurns.length > 0
        ? Math.round(qaTurns.reduce((sum, m) => sum + (m.durationMs || 0), 0) / qaTurns.length)
        : 0;

    const entityKind = peer.entityKind || (peer.chatType === "group" ? "group" : "user");
    const entityId = peer.entityId || peer.chatId;
    const hasDistinctName = peer.displayName && peer.displayName !== entityId;

    els.convChatHeader.innerHTML = `
      <div class="chat-header-left">
        ${renderPeerAvatar(peer)}
        <div>
          <div class="chat-header-title-row">
            <div class="chat-header-title">${escapeHtml(peer.displayName)}</div>
            ${
              peer.alias
                ? `<span class="chat-name-tag" title="手动设置的备注名">备注</span>`
                : ""
            }
            <button
              type="button"
              class="btn-inline-rename"
              id="btnConvRenamePeer"
              data-entity-kind="${escapeHtml(entityKind)}"
              data-entity-id="${escapeHtml(entityId)}"
              data-current-alias="${escapeHtml(peer.alias || "")}"
              data-resolved-name="${escapeHtml(peer.resolvedName || "")}"
              title="设置或清空自定义备注名"
            >${ICONS.edit}<span>备注名</span></button>
          </div>
          <div class="chat-header-sub">
            ${renderPeerTypeLabel(peer.chatType)}
            ${
              hasDistinctName
                ? `<button type="button" class="chat-id-pill" data-copy-id="${escapeHtml(
                    peer.chatId
                  )}" title="点击复制原始 ID">${escapeHtml(peer.chatId)}</button>`
                : ""
            }
            <span>会话</span>
            <span>·</span>
            <span title="Session ID">${escapeHtml(session.sessionId)}</span>
          </div>
        </div>
      </div>
      <div class="chat-header-stats">
        <span class="chat-stat-pill">${qaTurns.length} 轮对话</span>
        ${qaTurns.length > 0 ? `<span class="chat-stat-pill">均耗时 ${formatDuration(avgMs)}</span>` : ""}
        ${
          peer.chatType === "single" || peer.chatType === "group"
            ? `<button type="button" class="btn btn-secondary btn-sm" id="btnConvSendToPeer" data-chat-id="${escapeHtml(
                peer.chatId
              )}" data-chat-type="${escapeHtml(peer.chatType)}">${ICONS.send}<span>主动发消息</span></button>`
            : ""
        }
      </div>
    `;
    els.convChatHeader.classList.remove("hidden");

    if (messages.length === 0) {
      els.convChatMessages.innerHTML = `
        <div class="conv-chat-empty">
          <div class="conv-chat-empty-icon">${ICONS.chat}</div>
          <div>该会话暂无对话消息。</div>
        </div>
      `;
      return;
    }

    const botName = bot?.name || "机器人";
    const threadHtml = messages
      .map((entry, idx) => {
        if (entry.status === "reset") {
          const resetName = entry.userName || entry.userId;
          const resetActor = resetName ? ` (${escapeHtml(resetName)})` : "";
          return `
            <div class="chat-sys-divider">
              <span class="chat-sys-pill">通过 /new 开启新会话${resetActor} · ${escapeHtml(
                formatTime(entry.createdAt)
              )}</span>
            </div>
          `;
        }

        const speaker = entry.userName || entry.userId || peer.displayName;
        const userAvatarClass =
          entry.chatType === "group" ? "im-avatar-group-user" : "im-avatar-user";
        const userAvatarContent = escapeHtml(initialsFor(speaker));
        const speakerLabel = entry.chatType === "group" ? `@${speaker}` : speaker;
        const speakerTitle =
          entry.userId && speaker !== entry.userId
            ? `${speaker} (${entry.userId}) — 点击可修改备注名`
            : `${entry.userId || speaker} — 点击可设置备注名`;
        const speakerHtml =
          entry.userId && entry.userId !== "unknown"
            ? `<button type="button" class="im-speaker-name im-speaker-btn" data-rename-user-id="${escapeHtml(
                entry.userId
              )}" data-rename-current="${escapeHtml(speaker)}" title="${escapeHtml(
                speakerTitle
              )}">${escapeHtml(speakerLabel)}</button>`
            : `<span class="im-speaker-name">${escapeHtml(speakerLabel)}</span>`;

        const tools = summarizeTools(entry.toolsUsed);
        const toolsHtml =
          tools.length > 0
            ? `<div class="im-bubble-tools">${tools
                .map((t) => `<span class="im-tool-pill">${ICONS.tool} ${escapeHtml(t)}</span>`)
                .join("")}</div>`
            : "";

        const isError = entry.status === "error";
        const botBubbleContent = isError
          ? `<div><strong>执行出错</strong></div><div style="margin-top:4px;white-space:pre-wrap;">${escapeHtml(
              entry.error || "处理失败"
            )}</div>`
          : `${toolsHtml}<div class="md-body">${renderMarkdown(entry.reply || "（无回复内容）")}</div>`;

        return `
          <div class="im-turn">
            <!-- Right: User Prompt -->
            <div class="im-row im-row-user">
              <div class="im-avatar ${userAvatarClass}">${userAvatarContent}</div>
              <div class="im-col">
                <div class="im-meta-line">
                  <span class="im-time">${escapeHtml(formatTimeWithSeconds(entry.createdAt))}</span>
                  ${speakerHtml}
                </div>
                <div class="im-bubble im-bubble-user">${escapeHtml(entry.prompt)}</div>
              </div>
            </div>

            <!-- Left: Bot Reply -->
            <div class="im-row im-row-bot">
              <div class="im-avatar im-avatar-bot">π</div>
              <div class="im-col">
                <div class="im-meta-line">
                  <span class="im-speaker-name">${escapeHtml(botName)}</span>
                  <span class="im-time">${escapeHtml(formatDuration(entry.durationMs))}</span>
                </div>
                <div class="im-bubble ${isError ? "im-bubble-error" : "im-bubble-bot"}">
                  ${botBubbleContent}
                  <div class="im-bubble-footer">
                    <span>${isError ? "error" : "ok"} · ${escapeHtml(
                      formatDuration(entry.durationMs)
                    )}</span>
                    <button
                      type="button"
                      class="im-copy-btn"
                      data-copy-msg-idx="${idx}"
                      data-copy-msg-kind="${isError ? "error" : "reply"}"
                    >复制${isError ? "报错" : "回复"}</button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        `;
      })
      .join("");

    els.convChatMessages.innerHTML = `<div class="conv-chat-thread">${threadHtml}</div>`;
    if (scrollToBottom) {
      els.convChatMessages.scrollTop = els.convChatMessages.scrollHeight;
    }
  }

  // ---- Bot Config Modal & Platform Form ----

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
    els.qrStatusText.textContent =
      "扫码成功后将自动填充下方凭证；如果网络受限，可随时切换「手动填写」。";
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

    const renderField = (field, { includeHint = true } = {}) => {
      const isPassword = field.type === "password";
      const savedVal = samePlatform ? existingBot.credentials?.[field.key] || "" : "";
      const initialVal = samePlatform && !isPassword ? savedVal : "";
      const placeholder =
        isEditing && isPassword && samePlatform && savedVal
          ? `已保存 (${savedVal})，留空保持不变`
          : field.placeholder || "";

      const hintHtml =
        includeHint && field.hint
          ? `<p class="hint-text">${escapeHtml(field.hint)}</p>`
          : "";

      return `
        <div class="form-group">
          <label for="cred_${escapeHtml(field.key)}">${escapeHtml(field.label)}${
            field.required ? ' <span class="req">*</span>' : ""
          }</label>
          <input
            type="${isPassword ? "password" : "text"}"
            id="cred_${escapeHtml(field.key)}"
            data-cred-key="${escapeHtml(field.key)}"
            value="${escapeHtml(initialVal)}"
            placeholder="${escapeHtml(placeholder)}"
            autocomplete="off"
          />
          ${hintHtml}
        </div>
      `;
    };

    const primaryFields = channel.credentialFields.filter((f) => !f.advanced);
    const advancedFields = channel.credentialFields.filter((f) => Boolean(f.advanced));

    let html = primaryFields.map((f) => renderField(f)).join("");
    if (advancedFields.length > 0) {
      const configuredCount = samePlatform
        ? advancedFields.filter((f) => Boolean(existingBot.credentials?.[f.key])).length
        : 0;
      const badgeHtml =
        configuredCount > 0
          ? `<span class="cred-advanced-badge">已配置 ${configuredCount} 项</span>`
          : `<span class="cred-advanced-muted">默认可留空</span>`;
      const sharedHints = [
        ...new Set(advancedFields.map((f) => (f.hint || "").trim()).filter(Boolean)),
      ];
      const sharedHintsHtml = sharedHints
        .map((h) => `<p class="hint-text cred-advanced-hint">${escapeHtml(h)}</p>`)
        .join("");
      const gridClass =
        advancedFields.length >= 2 ? "cred-advanced-grid" : "cred-advanced-stack";
      html += `
        <details class="cred-advanced-details" ${configuredCount > 0 ? "open" : ""}>
          <summary class="cred-advanced-summary">
            <span class="cred-advanced-left">
              ${ICONS.chevron}
              <span>高级选项（可选）</span>
            </span>
            ${badgeHtml}
          </summary>
          <div class="cred-advanced-body">
            <div class="${gridClass}">
              ${advancedFields.map((f) => renderField(f, { includeHint: false })).join("")}
            </div>
            ${sharedHintsHtml}
          </div>
        </details>
      `;
    }

    els.credManualPane.innerHTML = html;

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
    state.openPopoverBotId = null;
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
    els.botWelcome.value = isEditing
      ? bot.welcomeMessage || ""
      : "你好！我是本地项目助手，直接发消息即可提问；发送 /new 开启新对话，发送 /bind 切换项目会话。";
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
      const res = await apiJson(
        `/api/channels/${encodeURIComponent(channel.platform)}/qr/generate`,
        {
          method: "POST",
          body: "{}",
        }
      );
      if (getSelectedChannel()?.platform !== channel.platform) return;
      state.qrScode = res.scode;
      els.qrImage.src = res.qrDataUrl;
      els.qrAuthLink.href = res.authUrl;
      els.qrPlaceholder.classList.add("hidden");
      els.qrImageWrap.classList.remove("hidden");
      els.qrStatusText.textContent = `请使用${channel.displayName}手机端扫码确认...`;

      state.qrPollTimer = setInterval(async () => {
        if (!state.qrScode) return;
        try {
          const poll = await apiJson(
            `/api/channels/${encodeURIComponent(
              channel.platform
            )}/qr/status?scode=${encodeURIComponent(state.qrScode)}`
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
        els.workspaceInspectBox.innerHTML = `<div style="color: var(--danger);">路径不存在或不是目录：<code>${escapeHtml(
          res.resolvedPath || dirPath
        )}</code></div>`;
        return;
      }
      const tags = [
        res.hasAgentsMd ? "✓ AGENTS.md" : "无 AGENTS.md",
        res.hasClaudeMd ? "✓ CLAUDE.md" : "无 CLAUDE.md",
        res.isGitRepo ? "✓ Git 仓库" : "非 Git 仓库",
        `Markdown 文件：${res.markdownFileCount}`,
        res.scripts.length ? `scripts/：${res.scripts.join(", ")}` : "scripts/：无可用脚本",
      ];
      els.workspaceInspectBox.innerHTML = `
        <div><strong>解析路径：</strong><code>${escapeHtml(res.resolvedPath)}</code></div>
        <div>${tags.map((t) => escapeHtml(t)).join(" &nbsp;|&nbsp; ")}</div>
      `;
    } catch (err) {
      els.workspaceInspectBox.classList.remove("hidden");
      els.workspaceInspectBox.innerHTML = `<div style="color: var(--danger);">${escapeHtml(
        err.message
      )}</div>`;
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
      welcomeMessage: els.botWelcome.value,
      enabled: els.botEnabled.checked,
    };

    els.btnSaveBot.disabled = true;
    try {
      if (editId) {
        const res = await apiJson(`/api/bots/${encodeURIComponent(editId)}`, {
          method: "PUT",
          body: JSON.stringify(payload),
        });
        showToast(
          res.unboundSessions > 0
            ? `已更新配置（工作目录变更，已自动解绑 ${res.unboundSessions} 个原项目会话）`
            : "已更新机器人配置"
        );
      } else {
        await apiJson("/api/bots", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        showToast("已创建项目机器人");
      }
      closeBotModal();
      await loadBots(true);
    } catch (err) {
      els.botFormError.textContent = err.message;
      els.botFormError.classList.remove("hidden");
    } finally {
      els.btnSaveBot.disabled = false;
    }
  }

  // ---- Proactive Send Test Modal ----

  const utf8Encoder = new TextEncoder();

  function getActiveSendBot() {
    return state.bots.find((b) => b.id === state.send.botId) || null;
  }

  function getSendHistory(botId) {
    if (!state.send.historyByBot.has(botId)) {
      state.send.historyByBot.set(botId, []);
    }
    return state.send.historyByBot.get(botId);
  }

  function updateSendByteCounter() {
    const bytes = utf8Encoder.encode(els.sendContent.value || "").length;
    els.sendByteCount.textContent = `${bytes} / 20000 B`;
    els.sendByteCount.classList.toggle("is-over", bytes > 20000);
  }

  function updateSendModalBotStatus() {
    const bot = getActiveSendBot();
    if (!bot) return;

    const runtimeState = bot.runtimeStatus?.state || "stopped";
    const st = statusMeta(runtimeState);
    els.sendBotPlatformBadge.textContent = `${bot.platformDisplayName || bot.platform} · ${bot.platform}`;
    els.sendBotStatusChip.className = `status-chip ${st.chipClass}`;
    els.sendBotStatusDot.className = `dot ${st.dot}`;
    els.sendBotStatusText.textContent = st.label;

    if (bot.supportsProactiveSend === false) {
      els.sendConnWarn.textContent = `当前平台「${bot.platformDisplayName || bot.platform}」未声明支持主动发送消息。`;
      els.sendConnWarn.classList.remove("hidden");
    } else if (runtimeState !== "connected") {
      els.sendConnWarn.textContent = `该机器人当前状态为「${st.label}」，请先在卡片底部点击「启动」并等待长连接在线后再发送测试消息。`;
      els.sendConnWarn.classList.remove("hidden");
    } else {
      els.sendConnWarn.classList.add("hidden");
      els.sendConnWarn.textContent = "";
    }
  }

  function renderSendPeerOptions(preferredChatId = "", preferredChatType = "") {
    const peers = state.send.peers || [];
    if (peers.length === 0) {
      els.sendPeerSelect.innerHTML = `<option value="">暂无 IM 会话记录（请在下方手动填写 chatId）</option>`;
      return;
    }

    const groups = peers.filter((p) => p.chatType === "group");
    const singles = peers.filter((p) => p.chatType === "single");

    const buildOpt = (p) => {
      const typeTag = p.chatType === "group" ? "群聊" : "单聊";
      const extra =
        p.chatType === "group" && p.participants?.length
          ? `${p.participants.length}人 · ${p.turnCount}轮`
          : `${p.turnCount}轮`;
      const namePart =
        p.displayName && p.displayName !== p.chatId
          ? `${p.displayName} (${p.chatId})`
          : p.chatId;
      const label = `[${typeTag}] ${namePart} (${extra} · ${formatRelativeTime(p.lastAt)})`;
      return `<option value="${escapeHtml(p.key)}">${escapeHtml(label)}</option>`;
    };

    const parts = [`<option value="">-- 选择已有会话或下方手动填写 --</option>`];
    if (groups.length > 0) {
      parts.push(`<optgroup label="群聊 (${groups.length})">${groups.map(buildOpt).join("")}</optgroup>`);
    }
    if (singles.length > 0) {
      parts.push(`<optgroup label="单聊 (${singles.length})">${singles.map(buildOpt).join("")}</optgroup>`);
    }
    els.sendPeerSelect.innerHTML = parts.join("");

    if (preferredChatId) {
      const matched = peers.find(
        (p) =>
          p.chatId === preferredChatId &&
          (!preferredChatType || p.chatType === preferredChatType)
      );
      if (matched) {
        els.sendPeerSelect.value = matched.key;
      }
    }
  }

  function renderSendHistory(botId) {
    const history = getSendHistory(botId);
    if (history.length === 0) {
      els.sendHistorySection.classList.add("hidden");
      els.sendHistoryList.innerHTML = "";
      return;
    }

    els.sendHistorySection.classList.remove("hidden");
    els.sendHistoryList.innerHTML = history
      .slice(0, 10)
      .map((item) => {
        const typeLabel = item.chatType ? `${item.chatType} · ` : "";
        return `
          <div class="send-history-item ${item.ok ? "" : "is-error"}">
            <div class="send-history-meta">
              <span>${escapeHtml(typeLabel)}${escapeHtml(item.chatId)}</span>
              <span>
                <span class="send-history-badge">${item.ok ? "✓ 已发送" : "✕ 失败"}</span>
                · ${escapeHtml(formatTimeWithSeconds(item.at))}
              </span>
            </div>
            <div class="send-history-preview" title="${escapeHtml(item.detail)}">${escapeHtml(
              item.detail
            )}</div>
          </div>
        `;
      })
      .join("");
  }

  async function loadSendPeers({ preferredChatId = "", preferredChatType = "", autoFillFirst = false } = {}) {
    const botId = state.send.botId;
    if (!botId) return;

    els.sendPeerSelect.innerHTML = `<option value="">正在加载会话记录...</option>`;
    try {
      const tree = await apiJson(`/api/bots/${encodeURIComponent(botId)}/conversations`);
      if (state.send.botId !== botId) return;

      const imPeers = (tree?.conversations || []).filter(
        (p) => p.chatType === "single" || p.chatType === "group"
      );
      state.send.peers = imPeers;

      const currentChatId = preferredChatId || els.sendChatId.value.trim();
      const currentChatType = preferredChatType || els.sendChatType.value;
      renderSendPeerOptions(currentChatId, currentChatType);

      if (autoFillFirst && !currentChatId && imPeers.length > 0) {
        const first = imPeers[0];
        els.sendPeerSelect.value = first.key;
        els.sendChatId.value = first.chatId;
        els.sendChatType.value = first.chatType;
      }
    } catch (err) {
      if (state.send.botId !== botId) return;
      state.send.peers = [];
      els.sendPeerSelect.innerHTML = `<option value="">加载会话失败（可手动填写 chatId）</option>`;
      showToast(`加载会话列表失败：${err.message}`);
    }
  }

  function openSendModal(bot, preset = {}) {
    state.openPopoverBotId = null;
    state.send.botId = bot.id;
    state.send.peers = [];

    els.sendModalTitle.textContent = `主动发送测试 · ${bot.name}`;
    els.sendFormError.classList.add("hidden");
    els.sendFormError.textContent = "";
    els.sendChatId.value = preset.chatId || "";
    els.sendChatType.value = preset.chatType || "";
    els.sendMessageType.value = "markdown";
    if (!els.sendContent.value.trim()) {
      els.sendContent.value = "";
    }
    updateSendByteCounter();
    updateSendModalBotStatus();
    renderSendHistory(bot.id);

    els.sendModalBackdrop.classList.remove("hidden");
    state.botsFingerprint = "";
    renderBots();

    void loadSendPeers({
      preferredChatId: preset.chatId || "",
      preferredChatType: preset.chatType || "",
      autoFillFirst: !preset.chatId,
    });
    if (preset.chatId) {
      els.sendContent.focus();
    } else {
      els.sendChatId.focus();
    }
  }

  function closeSendModal() {
    state.send.botId = null;
    els.sendModalBackdrop.classList.add("hidden");
  }

  async function handleSendSubmit(e) {
    e.preventDefault();
    const botId = state.send.botId;
    if (!botId || state.send.sending) return;

    els.sendFormError.classList.add("hidden");
    const chatId = els.sendChatId.value.trim();
    const chatType = els.sendChatType.value;
    const type = els.sendMessageType.value || "markdown";
    const content = els.sendContent.value;

    if (!chatId) {
      els.sendFormError.textContent = "请选择或填写目标 chatId";
      els.sendFormError.classList.remove("hidden");
      return;
    }
    if (!content.trim()) {
      els.sendFormError.textContent = "请输入要发送的消息内容";
      els.sendFormError.classList.remove("hidden");
      return;
    }

    const payload = { chatId, type, content };
    if (chatType) {
      payload.chatType = chatType;
    }

    state.send.sending = true;
    els.btnSendSubmit.disabled = true;
    els.btnSendSubmit.textContent = "发送中...";

    const history = getSendHistory(botId);

    try {
      const res = await apiJson(`/api/bots/${encodeURIComponent(botId)}/send`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      history.unshift({
        ok: true,
        chatId,
        chatType,
        at: res.result?.sentAt || new Date().toISOString(),
        detail: content.replace(/\s+/g, " ").trim(),
      });
      renderSendHistory(botId);
      showToast(`已发送至 ${chatId}`);
    } catch (err) {
      const msg = err.message || "发送失败";
      els.sendFormError.textContent = msg;
      els.sendFormError.classList.remove("hidden");
      history.unshift({
        ok: false,
        chatId,
        chatType,
        at: new Date().toISOString(),
        detail: msg,
      });
      renderSendHistory(botId);
    } finally {
      state.send.sending = false;
      els.btnSendSubmit.disabled = false;
      els.btnSendSubmit.textContent = "立即发送";
    }
  }

  // ---- Event Wiring ----

  els.healthDataDirPill.addEventListener("click", () => {
    if (state.health?.dataDir) {
      void copyToClipboard(state.health.dataDir, "已复制数据目录路径");
    }
  });

  els.btnAddBot.addEventListener("click", () => openBotModal(null));
  els.btnEmptyAddBot.addEventListener("click", () => openBotModal(null));
  els.btnRefreshBots.addEventListener("click", () => {
    void loadHealthAndChannels();
    void loadBots(true);
    showToast("状态已刷新");
  });

  // Bot Cards Menu Events
  els.botGrid.addEventListener("click", async (e) => {
    const btn = e.target.closest("button[data-action]");
    if (!btn) return;
    e.stopPropagation();

    const action = btn.dataset.action;
    const id = btn.dataset.id;
    const bot = state.bots.find((b) => b.id === id);
    if (!bot) return;

    if (action === "toggle-menu") {
      state.openPopoverBotId = state.openPopoverBotId === id ? null : id;
      state.botsFingerprint = "";
      renderBots();
      return;
    }

    if (action === "conv") {
      openConversationModal(bot, "");
    } else if (action === "conv-group") {
      openConversationModal(bot, "group");
    } else if (action === "conv-single") {
      openConversationModal(bot, "single");
    } else if (action === "copy-path") {
      state.openPopoverBotId = null;
      state.botsFingerprint = "";
      renderBots();
      void copyToClipboard(bot.workspaceDir, "已复制工作区路径");
    } else if (action === "edit") {
      openBotModal(bot);
      state.botsFingerprint = "";
      renderBots();
    } else if (action === "send") {
      openSendModal(bot);
    } else if (action === "start") {
      btn.disabled = true;
      try {
        await apiJson(`/api/bots/${encodeURIComponent(id)}/start`, { method: "POST" });
        showToast(`已启动 ${bot.name}`);
      } catch (err) {
        showToast(`启动失败：${err.message}`);
      } finally {
        await loadBots(true);
      }
    } else if (action === "stop") {
      btn.disabled = true;
      try {
        await apiJson(`/api/bots/${encodeURIComponent(id)}/stop`, { method: "POST" });
        showToast(`已停止 ${bot.name}`);
      } catch (err) {
        showToast(`停止失败：${err.message}`);
      } finally {
        await loadBots(true);
      }
    } else if (action === "delete") {
      state.openPopoverBotId = null;
      state.botsFingerprint = "";
      renderBots();
      if (!confirm(`确定删除机器人「${bot.name}」吗？（不会删除本地项目目录）`)) {
        return;
      }
      try {
        await apiJson(`/api/bots/${encodeURIComponent(id)}`, { method: "DELETE" });
        if (state.conv.botId === id) {
          closeConversationModal();
        }
        showToast(`已删除 ${bot.name}`);
        await loadBots(true);
      } catch (err) {
        showToast(`删除失败：${err.message}`);
      }
    }
  });

  function openRenameModal(botId, kind, entityId, currentAlias, resolvedName) {
    const kindLabel = kind === "group" ? "群聊" : "用户";
    state.rename.botId = botId;
    state.rename.kind = kind;
    state.rename.entityId = entityId;
    state.rename.currentAlias = currentAlias || "";
    state.rename.resolvedName = resolvedName || "";
    state.rename.saving = false;

    els.renameModalTitle.textContent = `设置${kindLabel}备注名`;
    els.renameKindBadge.textContent = kindLabel;
    els.renameEntityIdText.textContent = entityId;
    if (resolvedName) {
      els.renameResolvedNameText.textContent = resolvedName;
      els.renameResolvedRow.classList.remove("hidden");
    } else {
      els.renameResolvedRow.classList.add("hidden");
      els.renameResolvedNameText.textContent = "";
    }

    els.renameAliasInput.value = currentAlias || "";
    els.renameFormError.classList.add("hidden");
    els.renameFormError.textContent = "";
    els.btnClearRenameAlias.classList.toggle("hidden", !currentAlias);
    els.btnSaveRenameAlias.disabled = false;
    els.btnClearRenameAlias.disabled = false;

    els.renameModalBackdrop.classList.remove("hidden");
    requestAnimationFrame(() => {
      els.renameAliasInput.focus();
      els.renameAliasInput.select();
    });
  }

  function closeRenameModal() {
    state.rename.botId = null;
    els.renameModalBackdrop.classList.add("hidden");
  }

  async function saveRenameAlias(nextAlias) {
    const { botId, kind, entityId, saving } = state.rename;
    if (!botId || !entityId || saving) return;

    const kindLabel = kind === "group" ? "群聊" : "用户";
    const trimmed = String(nextAlias ?? "").trim();

    state.rename.saving = true;
    els.btnSaveRenameAlias.disabled = true;
    els.btnClearRenameAlias.disabled = true;
    els.renameFormError.classList.add("hidden");

    try {
      const res = await apiJson(`/api/bots/${encodeURIComponent(botId)}/names`, {
        method: "PUT",
        body: JSON.stringify({
          kind,
          id: entityId,
          alias: trimmed,
        }),
      });
      closeRenameModal();
      showToast(
        trimmed
          ? `已将${kindLabel}备注设为「${res.displayName}」`
          : `已清空${kindLabel}备注，当前显示「${res.displayName}」`
      );
      await loadConversationTree({ autoSelectLatest: false });
    } catch (err) {
      els.renameFormError.textContent = `保存备注名失败：${err.message}`;
      els.renameFormError.classList.remove("hidden");
    } finally {
      state.rename.saving = false;
      els.btnSaveRenameAlias.disabled = false;
      els.btnClearRenameAlias.disabled = false;
    }
  }

  async function promptAndSaveEntityAlias(botId, kind, entityId, currentAlias, resolvedName) {
    openRenameModal(botId, kind, entityId, currentAlias, resolvedName);
    // Hydrate exact alias/resolvedName from server when opened from a group message speaker
    if (!currentAlias && !resolvedName) {
      try {
        const res = await apiJson(`/api/bots/${encodeURIComponent(botId)}/names`);
        const rec = (res.names || []).find((n) => n.kind === kind && n.id === entityId);
        if (
          rec &&
          state.rename.botId === botId &&
          state.rename.kind === kind &&
          state.rename.entityId === entityId
        ) {
          if (rec.resolvedName) {
            state.rename.resolvedName = rec.resolvedName;
            els.renameResolvedNameText.textContent = rec.resolvedName;
            els.renameResolvedRow.classList.remove("hidden");
          }
          if (rec.alias && !els.renameAliasInput.value) {
            state.rename.currentAlias = rec.alias;
            els.renameAliasInput.value = rec.alias;
            els.btnClearRenameAlias.classList.remove("hidden");
          }
        }
      } catch {
        // non-fatal hydration
      }
    }
  }

  async function refreshConvBotNames() {
    const botId = state.conv.botId;
    if (!botId) return;
    els.btnRefreshConvNames.disabled = true;
    const labelSpan = els.btnRefreshConvNames.querySelector("span");
    const prevText = labelSpan ? labelSpan.textContent : "";
    if (labelSpan) labelSpan.textContent = "同步中...";

    try {
      const res = await apiJson(`/api/bots/${encodeURIComponent(botId)}/names/refresh`, {
        method: "POST",
        body: "{}",
      });
      const s = res.summary || {};
      if (!s.total) {
        showToast("当前暂无可同步的用户或群聊记录");
      } else {
        const parts = [];
        if (s.updated > 0) parts.push(`更新 ${s.updated} 项`);
        if (s.unchanged > 0) parts.push(`无变化 ${s.unchanged} 项`);
        if (s.permissionDenied > 0) parts.push(`权限不足 ${s.permissionDenied} 项`);
        if (s.unsupported > 0) parts.push(`暂不支持 API 查询 ${s.unsupported} 项`);
        if (s.failed > 0) parts.push(`失败 ${s.failed} 项`);
        showToast(`昵称与群名同步完成：${parts.join("，") || "已完成"}`);
      }
      await loadConversationTree({ autoSelectLatest: false });
    } catch (err) {
      showToast(`同步昵称与群名失败：${err.message}`);
    } finally {
      els.btnRefreshConvNames.disabled = false;
      if (labelSpan) labelSpan.textContent = prevText || "同步昵称与群名";
    }
  }

  // Conversation Modal Events
  els.btnCloseConvModal.addEventListener("click", closeConversationModal);
  els.convModalBackdrop.addEventListener("click", (e) => {
    if (e.target === els.convModalBackdrop) closeConversationModal();
  });
  els.btnRefreshConvNames.addEventListener("click", () => {
    void refreshConvBotNames();
  });
  els.btnRefreshConv.addEventListener("click", () => {
    void loadConversationTree({ autoSelectLatest: false });
    void loadBots(false);
    showToast("会话记录已刷新");
  });

  els.convTypeTabs.addEventListener("click", (e) => {
    const tab = e.target.closest(".conv-type-tab");
    if (!tab) return;
    state.conv.chatType = tab.dataset.chatType || "";
    updateConvTypeTabsUI();
    void loadConversationTree({ autoSelectLatest: true });
  });

  let convSearchTimer = null;
  els.convSearchInput.addEventListener("input", () => {
    clearTimeout(convSearchTimer);
    convSearchTimer = setTimeout(() => {
      state.conv.keyword = els.convSearchInput.value;
      void loadConversationTree({ autoSelectLatest: true });
    }, 220);
  });

  els.convTree.addEventListener("click", (e) => {
    const sessionBtn = e.target.closest(".tree-session-item");
    if (sessionBtn) {
      const peerKey = sessionBtn.dataset.peerKey;
      const sessionId = sessionBtn.dataset.sessionId;
      if (
        state.conv.selectedPeerKey === peerKey &&
        state.conv.selectedSessionId === sessionId
      ) {
        return;
      }
      state.conv.selectedPeerKey = peerKey;
      state.conv.selectedSessionId = sessionId;
      renderConvTree();
      void loadSelectedSessionMessages(true);
      return;
    }

    const peerBtn = e.target.closest("[data-toggle-peer]");
    if (!peerBtn) return;
    const peerKey = peerBtn.dataset.togglePeer;
    const isExpanded = state.conv.expandedPeerKeys.has(peerKey);

    if (isExpanded) {
      state.conv.expandedPeerKeys.delete(peerKey);
      renderConvTree();
    } else {
      state.conv.expandedPeerKeys.add(peerKey);
      const peer = (state.conv.tree.conversations || []).find((p) => p.key === peerKey);
      if (peer && peer.sessions.length > 0 && state.conv.selectedPeerKey !== peerKey) {
        state.conv.selectedPeerKey = peerKey;
        state.conv.selectedSessionId = peer.sessions[0].sessionId;
        renderConvTree();
        void loadSelectedSessionMessages(true);
      } else {
        renderConvTree();
      }
    }
  });

  els.convChatHeader.addEventListener("click", (e) => {
    const copyIdBtn = e.target.closest("[data-copy-id]");
    if (copyIdBtn) {
      void copyToClipboard(copyIdBtn.dataset.copyId || "", "已复制原始 ID");
      return;
    }

    const renameBtn = e.target.closest("#btnConvRenamePeer");
    if (renameBtn) {
      const botId = state.conv.botId;
      if (!botId) return;
      void promptAndSaveEntityAlias(
        botId,
        renameBtn.dataset.entityKind || "user",
        renameBtn.dataset.entityId || "",
        renameBtn.dataset.currentAlias || "",
        renameBtn.dataset.resolvedName || ""
      );
      return;
    }

    const btn = e.target.closest("#btnConvSendToPeer");
    if (!btn) return;
    const bot = getActiveConvBot();
    if (!bot) return;
    openSendModal(bot, {
      chatId: btn.dataset.chatId || "",
      chatType: btn.dataset.chatType || "",
    });
  });

  els.convChatMessages.addEventListener("click", (e) => {
    const speakerBtn = e.target.closest("[data-rename-user-id]");
    if (speakerBtn) {
      const botId = state.conv.botId;
      if (!botId) return;
      const userId = speakerBtn.dataset.renameUserId || "";
      void promptAndSaveEntityAlias(botId, "user", userId, "", "");
      return;
    }

    const copyBtn = e.target.closest("[data-copy-msg-idx]");
    if (!copyBtn) return;
    const idx = Number(copyBtn.dataset.copyMsgIdx);
    const kind = copyBtn.dataset.copyMsgKind;
    const entry = state.conv.messages[idx];
    if (!entry) return;
    const text = kind === "error" ? entry.error || "" : entry.reply || "";
    void copyToClipboard(text, kind === "error" ? "已复制错误信息" : "已复制回复内容");
  });

  // Close open card popover when clicking outside
  document.addEventListener("click", (e) => {
    if (state.openPopoverBotId && !e.target.closest(".card-menu-secondary")) {
      state.openPopoverBotId = null;
      state.botsFingerprint = "";
      renderBots();
    }
  });

  // Escape closes top-most overlay
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (!els.renameModalBackdrop.classList.contains("hidden")) {
      closeRenameModal();
    } else if (!els.sendModalBackdrop.classList.contains("hidden")) {
      closeSendModal();
    } else if (!els.botModalBackdrop.classList.contains("hidden")) {
      closeBotModal();
    } else if (!els.convModalBackdrop.classList.contains("hidden")) {
      closeConversationModal();
    } else if (state.openPopoverBotId) {
      state.openPopoverBotId = null;
      state.botsFingerprint = "";
      renderBots();
    }
  });

  // Rename Alias Modal Events
  els.btnCloseRenameModal.addEventListener("click", closeRenameModal);
  els.btnCancelRenameModal.addEventListener("click", closeRenameModal);
  els.renameModalBackdrop.addEventListener("click", (e) => {
    if (e.target === els.renameModalBackdrop) closeRenameModal();
  });
  els.btnClearRenameAlias.addEventListener("click", () => {
    void saveRenameAlias("");
  });
  els.renameForm.addEventListener("submit", (e) => {
    e.preventDefault();
    void saveRenameAlias(els.renameAliasInput.value);
  });

  // Bot Config Modal Events
  els.btnCloseBotModal.addEventListener("click", closeBotModal);
  els.btnCancelBotModal.addEventListener("click", closeBotModal);
  els.botModalBackdrop.addEventListener("click", (e) => {
    if (e.target === els.botModalBackdrop) closeBotModal();
  });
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

  // Proactive Send Modal Events
  els.btnCloseSendModal.addEventListener("click", closeSendModal);
  els.btnCancelSendModal.addEventListener("click", closeSendModal);
  els.sendModalBackdrop.addEventListener("click", (e) => {
    if (e.target === els.sendModalBackdrop) closeSendModal();
  });
  els.btnRefreshSendPeers.addEventListener("click", () => {
    void loadSendPeers({ autoFillFirst: false });
    showToast("已刷新会话列表");
  });
  els.sendPeerSelect.addEventListener("change", () => {
    const key = els.sendPeerSelect.value;
    if (!key) return;
    const peer = state.send.peers.find((p) => p.key === key);
    if (!peer) return;
    els.sendChatId.value = peer.chatId;
    els.sendChatType.value = peer.chatType === "group" ? "group" : "single";
  });
  els.sendChatId.addEventListener("input", () => {
    const val = els.sendChatId.value.trim();
    const matched = state.send.peers.find((p) => p.chatId === val);
    els.sendPeerSelect.value = matched ? matched.key : "";
  });
  els.sendContent.addEventListener("input", updateSendByteCounter);
  els.sendContent.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      els.sendForm.requestSubmit();
    }
  });
  els.sendForm.addEventListener("submit", (e) => void handleSendSubmit(e));

  // Initial load + periodic status refresh
  async function init() {
    try {
      await loadHealthAndChannels();
      await loadBots(true);
    } catch (err) {
      showToast(`初始化失败：${err.message}`);
    }

    setInterval(() => {
      if (!document.hidden) {
        void loadBots(false).catch(() => {});
      }
    }, 5000);
  }

  void init();
})();
