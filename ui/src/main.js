import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";

const PRESETS = {
  openai: { label: "OpenAI", baseUrl: "https://api.openai.com/v1", apiKey: "env:OPENAI_API_KEY", apiMode: "auto" },
  deepseek: { label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", apiKey: "env:DEEPSEEK_API_KEY", apiMode: "chat" },
  openrouter: { label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", apiKey: "env:OPENROUTER_API_KEY", apiMode: "chat" },
  siliconflow: { label: "硅基流动", baseUrl: "https://api.siliconflow.cn/v1", apiKey: "env:SILICONFLOW_API_KEY", apiMode: "chat" },
  ollama: { label: "Ollama", baseUrl: "http://127.0.0.1:11434/v1", apiKey: "", apiMode: "chat" },
  lmstudio: { label: "LM Studio", baseUrl: "http://127.0.0.1:1234/v1", apiKey: "", apiMode: "chat" },
};

const app = new App({ name: "AGY Lab", version: "0.3.0" }, {});

const state = {
  tab: "models",
  filter: "all",
  version: { version: "0.3.0", repoSlug: "", repositoryUrl: "" },
  status: { crypto: { label: "-" }, dataDir: "-", connectionCount: 0, pickerCount: 0, sessionCount: 0, siwc: {} },
  connections: [],
  sessions: [],
  diagnostics: [],
  codex: { available: false, daemonRunning: false, cli: null, models: [], threads: [], pendingApprovals: [] },
  activeCodexThreadId: "",
  activeCodexThread: null,
  codexCwd: "",
  codexModel: "",
  codexEffort: "",
  codexSandbox: "",
  codexApproval: "",
  activeSession: null,
  playMode: "chat",
  playModelId: "",
  playEffort: "",
  compareIds: new Set(),
  compareResult: null,
  discoveredModels: [],
  discoveredSource: "custom", // 'custom' | 'siwc' | 'connection'
  discoveredConnectionId: "",
  selectedModels: new Set(),
  modelFilterText: "",
  baseUrl: "",
  apiKey: "",
  apiMode: "auto",
  manualModelId: "",
  updateInfo: null,
  toast: null,
  busy: false,
  signingIn: false,
};

let toastTimer = null;
let codexPollTimer = null;

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatTokens(n) {
  if (!Number.isFinite(n)) return "-";
  if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}

function formatTime(iso) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleTimeString("zh-CN", { hour12: false });
  } catch {
    return String(iso);
  }
}

function providerLabel(type) {
  if (type === "codex-cli") return "Codex CLI · 免登录";
  if (type === "siwc") return "ChatGPT 订阅 · SIWC";
  return "兼容 API / 本机";
}

function showToast(msg, isError = false) {
  clearTimeout(toastTimer);
  state.toast = { msg: String(msg || ""), isError: Boolean(isError) };
  renderToast();
  toastTimer = setTimeout(() => {
    state.toast = null;
    renderToast();
  }, 5500);
}

function parseToolResult(res) {
  if (res?.isError) {
    const errText = res.content?.map((c) => c.text).filter(Boolean).join("\n") || "操作失败";
    throw new Error(errText);
  }
  if (res?.structuredContent !== undefined) return res.structuredContent;
  const text = res?.content?.map((c) => c.text).filter(Boolean).join("\n") || "";
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}

async function callServer(name, args = {}) {
  const res = await app.callServerTool({ name, arguments: args });
  return parseToolResult(res);
}

function applySnapshot(snap) {
  if (!snap || typeof snap !== "object") return;
  if (snap.initialTab && ["models", "codex", "playground", "updates"].includes(snap.initialTab)) {
    state.tab = snap.initialTab;
  }
  if (snap.version) state.version = snap.version;
  if (snap.status) state.status = snap.status;
  if (Array.isArray(snap.connections)) state.connections = snap.connections;
  if (Array.isArray(snap.sessions)) state.sessions = snap.sessions;
  if (Array.isArray(snap.diagnostics)) state.diagnostics = snap.diagnostics;
  if (snap.codex) state.codex = snap.codex;
  if (snap.activeCodexThread !== undefined) state.activeCodexThread = snap.activeCodexThread;

  const pickerModels = state.connections.filter((c) => c.enabledInPicker);
  const pool = pickerModels.length ? pickerModels : state.connections;
  if (!pool.some((c) => c.id === state.playModelId)) {
    state.playModelId = (pool.find((c) => c.isDefault) || pool[0])?.id || "";
  }
  const validIds = new Set(state.connections.map((c) => c.id));
  for (const id of [...state.compareIds]) {
    if (!validIds.has(id)) state.compareIds.delete(id);
  }
  if (state.compareIds.size === 0 && pool.length >= 2) {
    state.compareIds.add(pool[0].id);
    state.compareIds.add(pool[1].id);
  }
  if (!state.activeCodexThreadId && state.codex.threads?.length) {
    state.activeCodexThreadId = state.codex.threads[0].id;
  }
}

async function refreshSnapshot(opts = {}) {
  const snap = await callServer("agylab_ui_snapshot", {
    startCodexDaemon: Boolean(opts.startCodexDaemon),
    activeCodexThreadId: state.activeCodexThreadId || undefined,
  });
  applySnapshot(snap);
  render();
}

function renderToast() {
  const el = document.getElementById("toast-slot");
  if (!el) return;
  if (!state.toast) {
    el.innerHTML = "";
    return;
  }
  el.innerHTML = `<div class="toast ${state.toast.isError ? "err" : ""}"><span>${esc(state.toast.msg)}</span></div>`;
}

function renderModelsTab() {
  const siwc = state.status?.siwc || {};
  const siwcConnected = siwc.status === "connected" && siwc.sharing;
  const codexAvail = state.codex?.available;
  const codexCount = state.connections.filter((c) => c.providerType === "codex-cli").length;

  const filtered = state.connections.filter((c) => {
    if (state.filter === "picker") return c.enabledInPicker;
    if (state.filter === "codex-cli") return c.providerType === "codex-cli";
    if (state.filter === "siwc") return c.providerType === "siwc";
    if (state.filter === "openai-compat") return c.providerType === "openai-compat";
    return true;
  });

  const connRows = filtered.length
    ? filtered
        .map(
          (c) => `
      <div class="row">
        <div class="row-info">
          <div class="row-title">
            <span>${esc(c.displayName || c.model)}</span>
            <span class="pill ${c.providerType === "codex-cli" ? "ok" : c.providerType === "siwc" ? "accent" : ""}">${esc(providerLabel(c.providerType))}</span>
            ${c.isDefault ? '<span class="pill accent">默认</span>' : ""}
            ${c.lastTest ? `<span class="pill ${c.lastTest.ok ? "ok" : "err"}" title="${esc(c.lastTest.message || "")}">${c.lastTest.mode === "tools" ? "工具" : "对话"}${c.lastTest.ok ? "通过" : "失败"} ${c.lastTest.durationMs}ms</span>` : ""}
          </div>
          <div class="row-desc">${esc(c.model)} · ${esc(c.baseUrl)} · ${esc(c.apiKeyHint)}</div>
        </div>
        <div class="row-actions">
          <label class="switch" title="开启后将出现在 AGY Lab 模型选择列表与默认池中">
            <input type="checkbox" data-action="toggle-picker" data-id="${esc(c.id)}" ${c.enabledInPicker ? "checked" : ""}>
            <span>加入模型选择</span>
          </label>
          <button type="button" class="btn btn-sm" data-action="test-chat" data-id="${esc(c.id)}" ${state.busy ? "disabled" : ""}>测试</button>
          ${c.providerType !== "codex-cli" ? `<button type="button" class="btn btn-sm" data-action="test-tools" data-id="${esc(c.id)}" ${state.busy ? "disabled" : ""}>测工具</button>` : ""}
          ${!c.isDefault ? `<button type="button" class="btn btn-sm btn-ghost" data-action="set-default" data-id="${esc(c.id)}" ${state.busy ? "disabled" : ""}>设默认</button>` : ""}
          <label class="ctx-box" title="上下文窗口 (K)">
            <input type="number" min="8" max="10000" value="${Math.round((c.contextTokens || 512000) / 1000)}" data-action="set-ctx" data-id="${esc(c.id)}">
            <span>K</span>
          </label>
          <button type="button" class="btn btn-sm btn-ghost btn-danger" data-action="remove-conn" data-id="${esc(c.id)}" ${state.busy ? "disabled" : ""}>删除</button>
        </div>
      </div>`
        )
        .join("")
    : `<div class="row"><div class="row-desc">当前筛选下暂无模型。你可以在上方一键同步 Codex CLI、登录 ChatGPT 或添加兼容端点。</div></div>`;

  const visibleDiscovered = state.discoveredModels.filter((m) =>
    `${m.id} ${m.displayName || ""}`.toLowerCase().includes(state.modelFilterText.trim().toLowerCase())
  );

  const pickerHtml = state.discoveredModels.length
    ? `
      <div class="picker-box">
        <div class="picker-head">
          <label class="check-row" style="padding:0"><input type="checkbox" id="disc-select-all" ${visibleDiscovered.length && visibleDiscovered.every((m) => state.selectedModels.has(m.id)) ? "checked" : ""}>全选</label>
          <input type="search" id="disc-filter" value="${esc(state.modelFilterText)}" placeholder="搜索模型 ID…" style="flex:1;max-width:260px">
        </div>
        <div class="picker-list">
          ${visibleDiscovered
            .map(
              (m) => `
            <label class="check-row">
              <input type="checkbox" data-action="toggle-disc" data-model="${esc(m.id)}" ${state.selectedModels.has(m.id) ? "checked" : ""}>
              <span>${esc(m.displayName || m.id)}</span>
              ${m.contextTokens ? `<span class="muted" style="margin-left:auto">${formatTokens(m.contextTokens)}</span>` : ""}
            </label>`
            )
            .join("")}
        </div>
        <div class="picker-foot">
          <span class="muted">已选 ${state.selectedModels.size} / ${state.discoveredModels.length}</span>
          <button type="button" class="btn btn-primary btn-sm" data-action="save-discovered" ${state.busy || !state.selectedModels.size ? "disabled" : ""}>添加并加入模型选择</button>
        </div>
      </div>`
    : "";

  return `
    <section class="section">
      <div class="section-head">
        <h2>官方双路径接入（Codex CLI 免登录 · ChatGPT 登录）</h2>
      </div>
      <div class="card">
        <div class="row">
          <div class="row-info">
            <div class="row-title">
              <span>路径 1 · Codex CLI（免登录直连本机）</span>
              <span class="pill ${codexAvail ? "ok" : "warn"}">${codexAvail ? esc(state.codex.cli?.version || "已检测到 CLI") : "未检测到 codex"}</span>
              ${codexCount ? `<span class="pill">已导入 ${codexCount} 个模型</span>` : ""}
            </div>
            <div class="row-desc">直接复用本机 <code>codex</code> CLI 与 <code>~/.codex/config.toml</code>，无需在 AGY 单独登录即可作为模型对话、对比或启动完整 Codex 工程线程。</div>
          </div>
          <div class="row-actions">
            <button type="button" class="btn btn-primary btn-sm" data-action="sync-codex" ${state.busy || !codexAvail ? "disabled" : ""}>同步 Codex 模型</button>
            <button type="button" class="btn btn-sm" data-action="goto-codex">打开工程线程</button>
          </div>
        </div>

        <div class="row">
          <div class="row-info">
            <div class="row-title">
              <span>路径 2 · Sign in with ChatGPT（官方 OAuth 直连 API）</span>
              <span class="pill ${siwcConnected ? "ok" : siwc.status === "reauth_required" ? "err" : ""}">${siwcConnected ? "已授权" : siwc.status === "reauth_required" ? "需重新登录" : "未登录"}</span>
            </div>
            <div class="row-desc">${siwcConnected ? `当前账号：${esc(siwc.account || "ChatGPT 订阅")}（已启用 chatgpt.tokens.use.direct 订阅共享，直接调用 OpenAI Responses API）` : "通过 OpenAI 官方 Sign in with ChatGPT 授权，免 API Key 直接用个人 ChatGPT Plus/Pro 订阅额度调用模型（达上限不会自动扣 API 费）。"}</div>
          </div>
          <div class="row-actions">
            <button type="button" class="btn btn-primary btn-sm" data-action="siwc-signin" ${state.busy ? "disabled" : ""}>${siwcConnected ? "重新授权" : "Sign in with ChatGPT"}</button>
            ${state.signingIn ? `<button type="button" class="btn btn-sm" data-action="siwc-cancel">取消</button>` : ""}
            <button type="button" class="btn btn-sm" data-action="siwc-models" ${state.busy || !siwcConnected ? "disabled" : ""}>拉取订阅模型</button>
            ${["connected", "reauth_required"].includes(siwc.status) ? `<button type="button" class="btn btn-sm btn-ghost btn-danger" data-action="siwc-signout" ${state.busy ? "disabled" : ""}>退出</button>` : ""}
          </div>
        </div>
      </div>
    </section>

    <details class="fold-card" ${state.discoveredModels.length ? "open" : ""}>
      <summary>
        <div class="row-title">
          <span>自定义接入 · OpenAI 兼容 API / 本机模型</span>
          <span class="pill">DeepSeek · OpenRouter · 硅基流动 · Ollama · LM Studio</span>
        </div>
        <span class="muted">展开配置 ▾</span>
      </summary>
      <div class="fold-body">
        <div class="presets">
          ${Object.entries(PRESETS)
            .map(([k, p]) => `<button type="button" class="chip" data-action="preset" data-preset="${k}">${esc(p.label)}</button>`)
            .join("")}
        </div>
        <div class="field-grid">
          <label class="field">
            <span>接口根地址 (Base URL)</span>
            <input type="url" id="inp-baseurl" value="${esc(state.baseUrl)}" placeholder="https://api.openai.com/v1 或 http://127.0.0.1:11434/v1">
          </label>
          <label class="field">
            <span>API Key（支持 <code>env:变量名</code>，本机可留空）</span>
            <input type="password" id="inp-apikey" value="${esc(state.apiKey)}" autocomplete="off" placeholder="sk-... 或 env:DEEPSEEK_API_KEY">
          </label>
          <label class="field">
            <span>协议模式</span>
            <select id="inp-apimode">
              <option value="auto" ${state.apiMode === "auto" ? "selected" : ""}>自动（OpenAI 推理走 Responses，其余走 Chat）</option>
              <option value="chat" ${state.apiMode === "chat" ? "selected" : ""}>Chat Completions (/chat/completions)</option>
              <option value="responses" ${state.apiMode === "responses" ? "selected" : ""}>Responses API (/responses)</option>
            </select>
          </label>
        </div>
        <div class="row-actions">
          <button type="button" class="btn btn-primary btn-sm" data-action="discover-custom" ${state.busy ? "disabled" : ""}>获取模型列表</button>
          <input type="text" id="inp-manual-model" value="${esc(state.manualModelId)}" placeholder="或直接填模型 ID（如 deepseek-chat）" style="flex:1;min-width:190px">
          <button type="button" class="btn btn-sm" data-action="add-manual" ${state.busy ? "disabled" : ""}>直接添加</button>
        </div>
        ${pickerHtml}
      </div>
    </details>

    <section class="section">
      <div class="section-head">
        <h2>已接入模型与模型选择开关（${state.status.pickerCount || 0} / ${state.connections.length} 已加入）</h2>
        <div class="presets">
          ${[
            ["all", "全部"],
            ["picker", "已加入选择"],
            ["codex-cli", "Codex CLI"],
            ["siwc", "ChatGPT"],
            ["openai-compat", "兼容 API"],
          ]
            .map(([k, label]) => `<button type="button" class="chip ${state.filter === k ? "active" : ""}" data-action="set-filter" data-filter="${k}">${label}</button>`)
            .join("")}
        </div>
      </div>
      <div class="card">${connRows}</div>
      <div class="note-bar">
        提示：打开「加入模型选择」开关的模型会实时同步到 AGY Lab 的对话/多模型对比选择器与 <code>@agy-lab</code> 默认路由池。由于 Antigravity 官方插件规范不开放向顶栏原生 Gemini 模型下拉框注入外部模型，调用第三方或 Codex 模型请直接使用本工作台或 <code>@agy-lab</code> / <code>@codex</code>。
      </div>
    </section>
  `;
}

function renderCodexTab() {
  const cx = state.codex || {};
  const threads = cx.threads || [];
  const models = cx.models || [];
  const active = state.activeCodexThread;
  const items = active?.items || [];
  const pending = (cx.pendingApprovals || []).filter((a) => !state.activeCodexThreadId || a.threadId === state.activeCodexThreadId);

  const approvalHtml = pending.length
    ? pending
        .map(
          (ap) => `
      <div class="approval-banner">
        <strong>Codex 待确认操作：${esc(ap.method || "approval")}</strong>
        <div class="muted">${esc(ap.params?.command ? (Array.isArray(ap.params.command) ? ap.params.command.join(" ") : ap.params.command) : ap.params?.reason || JSON.stringify(ap.params || {}).slice(0, 220))}</div>
        <div class="row-actions">
          <button type="button" class="btn btn-primary btn-sm" data-action="cx-approve" data-req="${esc(ap.requestId)}" data-dec="accept">批准一次</button>
          <button type="button" class="btn btn-sm" data-action="cx-approve" data-req="${esc(ap.requestId)}" data-dec="acceptForSession">本会话允许</button>
          <button type="button" class="btn btn-sm btn-danger" data-action="cx-approve" data-req="${esc(ap.requestId)}" data-dec="decline">拒绝</button>
        </div>
      </div>`
        )
        .join("")
    : "";

  const feedHtml = items.length
    ? items
        .slice(-24)
        .map((it) => {
          if (it.type === "userMessage") {
            return `<div class="msg user"><div class="msg-head"><strong>指令</strong><span>${esc(it.turnId || "")}</span></div><div class="msg-body">${esc(it.text || "")}</div></div>`;
          }
          if (it.type === "agentMessage") {
            return `<div class="msg"><div class="msg-head"><strong>Codex</strong><span>${esc(it.turnId || "")}</span></div><div class="msg-body">${esc(it.text || "")}</div></div>`;
          }
          if (it.type === "reasoning" && it.text) {
            return `<details class="thought-box"><summary>思考过程</summary><pre>${esc(it.text)}</pre></details>`;
          }
          if (it.type === "commandExecution") {
            return `<details class="thought-box"><summary>命令：<code>${esc(it.command || "")}</code> (${esc(it.status || "")})</summary><pre>${esc(it.output || "")}</pre></details>`;
          }
          if (it.type === "fileChange") {
            const files = (it.changes || []).map((c) => `${c.kind || "edit"}: ${c.path}`).join("\n");
            return `<details class="thought-box"><summary>文件变更 (${(it.changes || []).length})</summary><pre>${esc(files)}</pre></details>`;
          }
          return "";
        })
        .join("")
    : `<div class="muted" style="padding:24px;text-align:center">${cx.daemonRunning ? "选择已有线程，或在下方输入任务启动新的 Codex CLI 工程线程。" : "点击「连接 Codex 引擎」启动本机 codex app-server（空闲时零占用）。"}</div>`;

  return `
    <section class="section">
      <div class="section-head">
        <h2>Codex CLI 工程控制台（含 Git 审计、代码审查与审批）</h2>
        <div class="row-actions">
          <span class="pill ${cx.daemonRunning ? "ok" : "warn"}">${cx.daemonRunning ? "引擎在线" : cx.available ? "待唤醒" : "未安装 CLI"}</span>
          <button type="button" class="btn btn-sm" data-action="cx-connect" ${state.busy || !cx.available ? "disabled" : ""}>${cx.daemonRunning ? "刷新线程" : "连接 Codex 引擎"}</button>
        </div>
      </div>

      <div class="card">
        <div class="row">
          <div class="row-actions" style="flex:1">
            <select id="cx-thread" style="flex:1;min-width:180px">
              <option value="">新建线程…</option>
              ${threads.map((t) => `<option value="${esc(t.id)}" ${t.id === state.activeCodexThreadId ? "selected" : ""}>${esc(t.title || t.id)} [${esc(t.status || "idle")}]</option>`).join("")}
            </select>
            <button type="button" class="btn btn-sm" data-action="cx-review" ${state.busy || !cx.available ? "disabled" : ""}>审查未提交改动</button>
            <button type="button" class="btn btn-sm" data-action="cx-fork" ${state.busy || !state.activeCodexThreadId ? "disabled" : ""}>分支</button>
            <button type="button" class="btn btn-sm" data-action="cx-compact" ${state.busy || !state.activeCodexThreadId ? "disabled" : ""}>压缩上下文</button>
          </div>
        </div>

        <div class="row">
          <div class="field-grid" style="width:100%">
            <label class="field">
              <span>工作目录 (cwd)</span>
              <input type="text" id="cx-cwd" value="${esc(state.codexCwd)}" placeholder="留空使用当前工作区">
            </label>
            <label class="field">
              <span>Codex 模型</span>
              <select id="cx-model">
                <option value="">继承 ~/.codex/config.toml</option>
                ${models.map((m) => `<option value="${esc(m.id)}" ${m.id === state.codexModel ? "selected" : ""}>${esc(m.displayName || m.id)}</option>`).join("")}
              </select>
            </label>
            <label class="field">
              <span>推理强度</span>
              <select id="cx-effort">
                <option value="">默认</option>
                ${["low", "medium", "high", "xhigh", "max"].map((e) => `<option value="${e}" ${e === state.codexEffort ? "selected" : ""}>${e}</option>`).join("")}
              </select>
            </label>
            <label class="field">
              <span>沙箱策略</span>
              <select id="cx-sandbox">
                <option value="">默认</option>
                <option value="read-only" ${state.codexSandbox === "read-only" ? "selected" : ""}>read-only</option>
                <option value="workspace-write" ${state.codexSandbox === "workspace-write" ? "selected" : ""}>workspace-write</option>
                <option value="danger-full-access" ${state.codexSandbox === "danger-full-access" ? "selected" : ""}>danger-full-access</option>
              </select>
            </label>
          </div>
        </div>

        ${approvalHtml}
        <div class="feed">${feedHtml}</div>

        ${active?.diff ? `<details class="thought-box" style="margin:0 14px 10px"><summary>查看 Unified Diff (${active.diff.split("\n").length} 行)</summary><pre>${esc(active.diff.slice(0, 16000))}</pre></details>` : ""}

        <div class="composer">
          <textarea id="cx-prompt" placeholder="输入 Codex 工程任务或跟进指示…（Ctrl+Enter 发送）"></textarea>
          <div class="composer-bar">
            <span class="muted">${active?.lastGitAudit?.touchedPaths?.length ? `Git 变更：${active.lastGitAudit.touchedPaths.slice(0, 5).join(", ")}` : "支持 @codex 完整工程执行与自动 Git 审计"}</span>
            <div class="row-actions">
              ${active?.status === "running" ? `<button type="button" class="btn btn-sm btn-danger" data-action="cx-interrupt">中断</button>` : ""}
              <button type="button" class="btn btn-primary btn-sm" data-action="cx-send" ${state.busy || !cx.available ? "disabled" : ""}>${state.activeCodexThreadId ? "继续/引导发送" : "启动任务"}</button>
            </div>
          </div>
        </div>
      </div>
    </section>
  `;
}

function renderPlaygroundTab() {
  const pickerPool = state.connections.filter((c) => c.enabledInPicker);
  const pool = pickerPool.length ? pickerPool : state.connections;
  const activeConn = pool.find((c) => c.id === state.playModelId) || pool[0];
  const efforts = activeConn?.reasoningEfforts || [];

  let feedBody = "";
  if (state.playMode === "compare") {
    if (state.compareResult) {
      feedBody = `
        <div class="msg user"><div class="msg-head"><strong>对比问题</strong><span>${state.compareResult.comparedCount} 个模型并行</span></div><div class="msg-body">${esc(state.compareResult.prompt)}</div></div>
        <div class="compare-grid">
          ${state.compareResult.results
            .map(
              (r) => `
            <div class="compare-card ${r.ok ? "" : "fail"}">
              <div class="msg-head">
                <strong>${esc(r.displayName || r.model)}</strong>
                <span>${r.durationMs}ms${r.usage?.totalTokens ? ` · ${r.usage.totalTokens} tok` : ""}</span>
              </div>
              ${r.reasoning ? `<details class="thought-box"><summary>思考过程</summary><pre>${esc(r.reasoning)}</pre></details>` : ""}
              <div class="msg-body">${esc(r.ok ? r.text : `失败：${r.error}`)}</div>
            </div>`
            )
            .join("")}
        </div>`;
    } else {
      feedBody = `<div class="muted" style="padding:24px;text-align:center">勾选 2–4 个已启用的模型（可混搭 Codex CLI + ChatGPT SIWC + DeepSeek / Ollama），同台并行对比结果。</div>`;
    }
  } else {
    const msgs = state.activeSession?.messages || [];
    feedBody = msgs.length
      ? msgs
          .map(
            (m) => `
          <div class="msg ${m.role === "user" ? "user" : ""}">
            <div class="msg-head">
              <strong>${m.role === "user" ? "你" : esc(m.model || "模型")}</strong>
              <span>${[m.durationMs ? `${m.durationMs}ms` : "", m.usage?.totalTokens ? `${m.usage.totalTokens} tok` : "", formatTime(m.at)].filter(Boolean).join(" · ")}</span>
            </div>
            ${m.reasoning ? `<details class="thought-box"><summary>思考过程</summary><pre>${esc(m.reasoning)}</pre></details>` : ""}
            <div class="msg-body">${esc(m.content || "")}</div>
          </div>`
          )
          .join("")
      : `<div class="muted" style="padding:24px;text-align:center">从已加入模型选择列表的引擎中任选模型发起多轮对话，会话与 MCP 工具共享。</div>`;
  }

  return `
    <section class="section">
      <div class="card">
        <div class="row">
          <div class="segmented">
            <button type="button" class="seg-btn ${state.playMode === "chat" ? "active" : ""}" data-action="play-mode" data-mode="chat">单模型对话</button>
            <button type="button" class="seg-btn ${state.playMode === "compare" ? "active" : ""}" data-action="play-mode" data-mode="compare">多模型并行对比</button>
          </div>
          ${
            state.playMode === "chat"
              ? `<div class="row-actions" style="flex:1;justify-content:flex-end">
                  <select id="play-session" style="max-width:220px">
                    <option value="">新对话</option>
                    ${state.sessions.map((s) => `<option value="${esc(s.id)}" ${s.id === state.activeSession?.id ? "selected" : ""}>${esc(s.title)} (${esc(s.model)})</option>`).join("")}
                  </select>
                  <button type="button" class="btn btn-sm btn-ghost" data-action="new-session">新建</button>
                  ${state.activeSession?.id ? `<button type="button" class="btn btn-sm btn-ghost btn-danger" data-action="del-session">删</button>` : ""}
                </div>`
              : ""
          }
        </div>

        ${
          state.playMode === "chat"
            ? `<div class="row">
                <label class="field" style="flex:2;min-width:200px">
                  <span>选择模型（来自“加入模型选择”列表）</span>
                  <select id="play-model">
                    ${pool.length ? pool.map((c) => `<option value="${esc(c.id)}" ${c.id === state.playModelId ? "selected" : ""}>${esc(c.displayName || c.model)} · ${esc(providerLabel(c.providerType))}</option>`).join("") : '<option value="">请先在「模型配置」中添加并启用模型</option>'}
                  </select>
                </label>
                <label class="field" style="flex:1;min-width:120px">
                  <span>推理强度</span>
                  <select id="play-effort">
                    <option value="">默认</option>
                    ${efforts.map((e) => `<option value="${esc(e)}" ${e === state.playEffort ? "selected" : ""}>${esc(e)}</option>`).join("")}
                  </select>
                </label>
              </div>`
            : `<div class="row">
                <div class="presets" style="width:100%">
                  ${pool
                    .map(
                      (c) => `
                    <label class="chip ${state.compareIds.has(c.id) ? "active" : ""}" style="display:inline-flex;align-items:center;gap:5px;cursor:pointer">
                      <input type="checkbox" data-action="toggle-cmp" data-id="${esc(c.id)}" ${state.compareIds.has(c.id) ? "checked" : ""} style="margin:0">
                      <span>${esc(c.displayName || c.model)}</span>
                    </label>`
                    )
                    .join("")}
                </div>
              </div>`
        }

        <div class="feed">${feedBody}</div>

        <div class="composer">
          <textarea id="play-prompt" placeholder="输入提示词…（Ctrl+Enter 发送）"></textarea>
          <div class="composer-bar">
            <span class="muted">${state.playMode === "compare" ? `已选 ${state.compareIds.size} 个模型并行对比` : "Ctrl+Enter 发送"}</span>
            <button type="button" class="btn btn-primary btn-sm" data-action="play-send" ${state.busy || !pool.length ? "disabled" : ""}>发送</button>
          </div>
        </div>
      </div>
    </section>
  `;
}

function renderUpdatesTab() {
  const upd = state.updateInfo;
  const repoSlug = state.version.repoSlug || "";
  const updateCmd = repoSlug
    ? `irm https://raw.githubusercontent.com/${repoSlug}/main/install.ps1 | iex`
    : `.\\install.ps1 update`;

  const diagRows = state.diagnostics.length
    ? state.diagnostics
        .map(
          (d) => `
      <div class="row">
        <div class="row-info">
          <div class="row-title">
            <span>[${esc(d.action)}] ${esc(d.model || "-")}</span>
            <span class="pill ${d.ok ? "ok" : "err"}">${d.ok ? "成功" : "失败"} · ${d.durationMs}ms</span>
            <span class="pill">${esc(d.providerType || "")}</span>
          </div>
          <div class="row-desc">${[formatTime(d.at), d.host, d.usage?.totalTokens ? `tokens=${d.usage.totalTokens}` : "", d.error ? `错误：${d.error}` : ""].filter(Boolean).join(" · ")}</div>
        </div>
      </div>`
        )
        .join("")
    : `<div class="row"><div class="row-desc">暂无脱敏调用记录。</div></div>`;

  return `
    <section class="section">
      <div class="section-head">
        <h2>版本管理与 GitHub 更新</h2>
      </div>
      <div class="card">
        <div class="row">
          <div class="row-info">
            <div class="row-title">
              <span>AGY Lab</span>
              <span class="pill accent">v${esc(state.version.version)}</span>
              ${upd?.ok ? (upd.updateAvailable ? `<span class="pill warn">发现新版本 v${esc(upd.latestVersion)}</span>` : '<span class="pill ok">已是最新版本</span>') : ""}
            </div>
            <div class="row-desc">仓库：<code>${esc(repoSlug || "未配置")}</code>${upd?.error ? ` · ${esc(upd.error)}` : upd?.checkedAt ? ` · 上次检查 ${formatTime(upd.checkedAt)}` : ""}</div>
          </div>
          <div class="row-actions">
            <button type="button" class="btn btn-primary btn-sm" data-action="check-update" ${state.busy ? "disabled" : ""}>检查新版本</button>
            ${upd?.releaseUrl ? `<button type="button" class="btn btn-sm" data-action="open-release">查看 Release</button>` : ""}
          </div>
        </div>
        ${
          upd?.updateAvailable
            ? `<div class="row">
                <div class="row-info">
                  <div class="row-title">升级命令（Windows PowerShell）</div>
                  <div class="row-desc"><code>${esc(updateCmd)}</code></div>
                  ${upd.releaseNotes ? `<pre style="margin:6px 0 0;white-space:pre-wrap;color:var(--fg-2)">${esc(upd.releaseNotes)}</pre>` : ""}
                </div>
              </div>`
            : ""
        }
      </div>
    </section>

    <section class="section">
      <div class="section-head">
        <h2>本机运行与安全存储</h2>
      </div>
      <div class="card">
        <div class="row"><span class="muted">凭据加密后端</span><code>${esc(state.status.crypto?.label || "-")}</code></div>
        <div class="row"><span class="muted">持久化数据目录</span><code>${esc(state.status.dataDir || "-")}</code></div>
        <div class="row"><span class="muted">Codex CLI</span><code>${esc(state.codex?.cli?.command || "未检测到")} ${esc(state.codex?.cli?.version || "")}</code></div>
      </div>
    </section>

    <section class="section">
      <div class="section-head">
        <h2>开源致谢与来源声明</h2>
      </div>
      <div class="card">
        <div class="row">
          <div class="row-info">
            <div class="row-title"><span>Fanch-hui/agy-lab</span><span class="pill accent">直接上游源码 · MIT</span></div>
            <div class="row-desc">核心 OpenAI Chat/Responses 协议层、模型发现、工具探测与 Sign in with ChatGPT (SIWC) OAuth 均来自上游源码。</div>
          </div>
          <button type="button" class="btn btn-sm" data-action="open-ext" data-url="https://github.com/Fanch-hui/agy-lab">访问仓库</button>
        </div>
        <div class="row">
          <div class="row-info">
            <div class="row-title"><span>INK-Q/agy-fast</span><span class="pill">工程与安装体验借鉴 · MIT</span></div>
            <div class="row-desc">借鉴其 Antigravity 原生插件结构、一键安装与 doctor 自检流程。</div>
          </div>
          <button type="button" class="btn btn-sm" data-action="open-ext" data-url="https://github.com/INK-Q/agy-fast">访问仓库</button>
        </div>
        <div class="row">
          <div class="row-info">
            <div class="row-title"><span>RMvdesi/obsidian-prism</span><span class="pill">仅界面风格参考 · 无源码复用</span></div>
            <div class="row-desc">仅参考其设置中心卡片分组视觉体验；本插件完全采用官方 MCP Apps 独立实现，不涉及 CDP 注入。</div>
          </div>
          <button type="button" class="btn btn-sm" data-action="open-ext" data-url="https://github.com/RMvdesi/obsidian-prism">访问仓库</button>
        </div>
      </div>
    </section>

    <section class="section">
      <div class="section-head">
        <h2>脱敏调用日志（不含密钥与正文）</h2>
        <button type="button" class="btn btn-sm btn-ghost" data-action="clear-diag">清空日志</button>
      </div>
      <div class="card">${diagRows}</div>
    </section>
  `;
}

function render() {
  const root = document.getElementById("root");
  if (!root) return;
  const tabContent =
    state.tab === "models"
      ? renderModelsTab()
      : state.tab === "codex"
        ? renderCodexTab()
        : state.tab === "playground"
          ? renderPlaygroundTab()
          : renderUpdatesTab();

  root.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <div class="brand">
          <div class="brand-icon" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 128 128" fill="none">
              <path d="M51 30H77M56 30V50.5L36.5 84.5C33.8 89.2 37.2 95 42.6 95H85.4C90.8 95 94.2 89.2 91.5 84.5L72 50.5V30" stroke="#38BDF8" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/>
              <path d="M44.5 76.5H83.5L88.2 84.8C89.4 86.9 87.9 89.5 85.4 89.5H42.6C40.1 89.5 38.6 86.9 39.8 84.8L44.5 76.5Z" fill="#818CF8"/>
            </svg>
          </div>
          <div class="brand-title">
            <strong>AGY Lab</strong>
            <span class="pill">v${esc(state.version.version)}</span>
            ${state.updateInfo?.updateAvailable ? `<span class="pill warn">新版本 v${esc(state.updateInfo.latestVersion)}</span>` : ""}
          </div>
        </div>

        <nav class="segmented" role="tablist">
          <button type="button" class="seg-btn ${state.tab === "models" ? "active" : ""}" data-action="tab" data-tab="models">模型配置 <span class="pill">${state.connections.length}</span></button>
          <button type="button" class="seg-btn ${state.tab === "codex" ? "active" : ""}" data-action="tab" data-tab="codex">Codex 线程</button>
          <button type="button" class="seg-btn ${state.tab === "playground" ? "active" : ""}" data-action="tab" data-tab="playground">对话与对比</button>
          <button type="button" class="seg-btn ${state.tab === "updates" ? "active" : ""}" data-action="tab" data-tab="updates">更新与诊断</button>
        </nav>
      </header>

      <div id="toast-slot"></div>
      ${tabContent}
    </div>
  `;
  renderToast();
}

async function runAction(fn) {
  state.busy = true;
  render();
  try {
    await fn();
  } catch (err) {
    showToast(err?.message || String(err), true);
  } finally {
    state.busy = false;
    render();
  }
}

document.addEventListener("input", (e) => {
  const t = e.target;
  if (t.id === "inp-baseurl") state.baseUrl = t.value;
  else if (t.id === "inp-apikey") state.apiKey = t.value;
  else if (t.id === "inp-manual-model") state.manualModelId = t.value;
  else if (t.id === "cx-cwd") state.codexCwd = t.value;
  else if (t.id === "disc-filter") {
    state.modelFilterText = t.value;
    render();
  }
});

document.addEventListener("change", async (e) => {
  const t = e.target;
  if (t.id === "inp-apimode") {
    state.apiMode = t.value;
    return;
  }
  if (t.id === "play-model") {
    state.playModelId = t.value;
    state.playEffort = "";
    render();
    return;
  }
  if (t.id === "play-effort") {
    state.playEffort = t.value;
    return;
  }
  if (t.id === "cx-model") {
    state.codexModel = t.value;
    return;
  }
  if (t.id === "cx-effort") {
    state.codexEffort = t.value;
    return;
  }
  if (t.id === "cx-sandbox") {
    state.codexSandbox = t.value;
    return;
  }
  if (t.id === "cx-thread") {
    state.activeCodexThreadId = t.value;
    await runAction(async () => {
      await refreshSnapshot({ startCodexDaemon: true });
    });
    return;
  }
  if (t.id === "play-session") {
    const sid = t.value;
    if (!sid) {
      state.activeSession = null;
      render();
      return;
    }
    await runAction(async () => {
      state.activeSession = await callServer("agylab_sessions", { action: "get", sessionId: sid });
    });
    return;
  }
  if (t.id === "disc-select-all") {
    const visible = state.discoveredModels.filter((m) =>
      `${m.id} ${m.displayName || ""}`.toLowerCase().includes(state.modelFilterText.trim().toLowerCase())
    );
    for (const m of visible) {
      if (t.checked) state.selectedModels.add(m.id);
      else state.selectedModels.delete(m.id);
    }
    render();
    return;
  }

  const action = t.dataset?.action;
  if (action === "toggle-picker") {
    await runAction(async () => {
      const res = await callServer("agylab_update_connection", {
        connectionId: t.dataset.id,
        enabledInPicker: t.checked,
      });
      state.connections = res.connections || state.connections;
      state.status.pickerCount = state.connections.filter((c) => c.enabledInPicker).length;
      showToast(t.checked ? "已加入模型选择列表。" : "已从模型选择列表移除。");
    });
  } else if (action === "set-ctx") {
    const tokens = Number(t.value) * 1000;
    await runAction(async () => {
      const res = await callServer("agylab_update_connection", {
        connectionId: t.dataset.id,
        contextTokens: tokens,
      });
      state.connections = res.connections || state.connections;
      showToast(`上下文大小已更新为 ${formatTokens(tokens)}。`);
    });
  } else if (action === "toggle-disc") {
    if (t.checked) state.selectedModels.add(t.dataset.model);
    else state.selectedModels.delete(t.dataset.model);
    render();
  } else if (action === "toggle-cmp") {
    if (t.checked) {
      if (state.compareIds.size >= 4) {
        t.checked = false;
        showToast("单次最多并行对比 4 个模型。", true);
        return;
      }
      state.compareIds.add(t.dataset.id);
    } else {
      state.compareIds.delete(t.dataset.id);
    }
    render();
  }
});

document.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.key !== "Enter" || state.busy) return;
  if (e.target.id === "play-prompt") {
    e.preventDefault();
    document.querySelector('[data-action="play-send"]')?.click();
  } else if (e.target.id === "cx-prompt") {
    e.preventDefault();
    document.querySelector('[data-action="cx-send"]')?.click();
  }
});

document.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-action]");
  if (!btn) return;
  const action = btn.dataset.action;

  if (action === "tab") {
    state.tab = btn.dataset.tab;
    render();
    if (state.tab === "codex" && state.codex.available && !state.codex.daemonRunning) {
      runAction(() => refreshSnapshot({ startCodexDaemon: true }));
    }
    return;
  }
  if (action === "goto-codex") {
    state.tab = "codex";
    render();
    if (state.codex.available && !state.codex.daemonRunning) {
      runAction(() => refreshSnapshot({ startCodexDaemon: true }));
    }
    return;
  }
  if (action === "set-filter") {
    state.filter = btn.dataset.filter;
    render();
    return;
  }
  if (action === "preset") {
    const p = PRESETS[btn.dataset.preset];
    if (!p) return;
    state.baseUrl = p.baseUrl;
    state.apiKey = p.apiKey;
    state.apiMode = p.apiMode;
    render();
    showToast(`已填入 ${p.label} 预设。`);
    return;
  }
  if (action === "play-mode") {
    state.playMode = btn.dataset.mode;
    render();
    return;
  }
  if (action === "new-session") {
    state.activeSession = null;
    render();
    return;
  }
  if (action === "open-release" && state.updateInfo?.releaseUrl) {
    app.openLink({ url: state.updateInfo.releaseUrl }).catch(() => {});
    return;
  }
  if (action === "open-ext" && btn.dataset.url) {
    app.openLink({ url: btn.dataset.url }).catch(() => {});
    return;
  }

  await runAction(async () => {
    switch (action) {
      case "sync-codex": {
        const res = await callServer("agylab_codex_sync", { enabledInPicker: true });
        await refreshSnapshot({ startCodexDaemon: true });
        showToast(`已同步 ${res.savedCount} 个 Codex CLI 模型并加入模型选择。`);
        break;
      }
      case "siwc-signin": {
        state.signingIn = true;
        render();
        showToast("已拉起浏览器，请完成 OpenAI Sign in with ChatGPT 授权…");
        try {
          await callServer("agylab_siwc_auth", { action: "signin" });
          await refreshSnapshot();
          showToast("ChatGPT 订阅授权成功，点击「拉取订阅模型」即可添加模型。");
        } finally {
          state.signingIn = false;
        }
        break;
      }
      case "siwc-cancel": {
        await callServer("agylab_siwc_auth", { action: "cancel" });
        state.signingIn = false;
        showToast("已取消 ChatGPT 登录。");
        break;
      }
      case "siwc-signout": {
        const res = await callServer("agylab_siwc_auth", { action: "signout" });
        await refreshSnapshot();
        showToast(res.siwc?.warning || "已退出 ChatGPT 订阅登录。");
        break;
      }
      case "siwc-models": {
        const res = await callServer("agylab_discover_models", { authType: "siwc" });
        state.discoveredModels = res.models || [];
        state.discoveredSource = "siwc";
        state.selectedModels = new Set(state.discoveredModels.map((m) => m.id));
        showToast(`已获取到 ${state.discoveredModels.length} 个 ChatGPT 订阅模型，请勾选添加。`);
        break;
      }
      case "discover-custom": {
        const res = await callServer("agylab_discover_models", {
          baseUrl: state.baseUrl.trim(),
          apiKey: state.apiKey.trim(),
        });
        state.discoveredModels = res.models || [];
        state.discoveredSource = "custom";
        state.selectedModels.clear();
        showToast(`已获取到 ${state.discoveredModels.length} 个兼容模型。`);
        break;
      }
      case "save-discovered": {
        const chosen = state.discoveredModels.filter((m) => state.selectedModels.has(m.id));
        const payload = {
          models: chosen,
          enabledInPicker: true,
          ...(state.discoveredSource === "siwc"
            ? { providerType: "siwc", authType: "siwc" }
            : { providerType: "openai-compat", baseUrl: state.baseUrl.trim(), apiKey: state.apiKey.trim(), apiMode: state.apiMode }),
        };
        const res = await callServer("agylab_save_connections", payload);
        state.discoveredModels = [];
        state.selectedModels.clear();
        state.apiKey = "";
        await refreshSnapshot();
        showToast(`已添加 ${res.savedCount} 个模型并加入选择列表。`);
        break;
      }
      case "add-manual": {
        if (!state.manualModelId.trim()) throw new Error("请先输入模型 ID。");
        await callServer("agylab_save_connections", {
          providerType: "openai-compat",
          baseUrl: state.baseUrl.trim(),
          apiKey: state.apiKey.trim(),
          apiMode: state.apiMode,
          enabledInPicker: true,
          models: [{ id: state.manualModelId.trim() }],
        });
        state.manualModelId = "";
        state.apiKey = "";
        await refreshSnapshot();
        showToast("模型已添加并加入选择列表。");
        break;
      }
      case "test-chat":
      case "test-tools": {
        const mode = action === "test-tools" ? "tools" : "chat";
        const res = await callServer("agylab_test_connection", { connectionId: btn.dataset.id, mode });
        await refreshSnapshot();
        showToast(res.message || "测试完成", !res.ok);
        break;
      }
      case "set-default": {
        await callServer("agylab_update_connection", { connectionId: btn.dataset.id, isDefault: true });
        await refreshSnapshot();
        showToast("已设为默认模型。");
        break;
      }
      case "remove-conn": {
        await callServer("agylab_remove_connection", { connectionId: btn.dataset.id });
        await refreshSnapshot();
        showToast("已移除该模型连接。");
        break;
      }
      case "cx-connect": {
        await refreshSnapshot({ startCodexDaemon: true });
        showToast("已连接本机 Codex CLI 引擎。");
        break;
      }
      case "cx-send": {
        const promptEl = document.getElementById("cx-prompt");
        const prompt = (promptEl?.value || "").trim();
        if (!prompt) throw new Error("请输入 Codex 任务指令。");
        const res = await callServer("agylab_codex_run", {
          prompt,
          threadId: state.activeCodexThreadId || undefined,
          cwd: state.codexCwd.trim() || undefined,
          model: state.codexModel || undefined,
          effort: state.codexEffort || undefined,
          sandbox: state.codexSandbox || undefined,
          wait: true,
        });
        state.activeCodexThreadId = res.threadId || state.activeCodexThreadId;
        if (promptEl) promptEl.value = "";
        await refreshSnapshot({ startCodexDaemon: true });
        showToast("Codex 回合已完成。");
        break;
      }
      case "cx-review": {
        const res = await callServer("agylab_codex_review", {
          target: "uncommitted",
          cwd: state.codexCwd.trim() || undefined,
          model: state.codexModel || undefined,
          effort: state.codexEffort || undefined,
          wait: true,
        });
        state.activeCodexThreadId = res.threadId || state.activeCodexThreadId;
        await refreshSnapshot({ startCodexDaemon: true });
        showToast("Codex 代码审查已完成。");
        break;
      }
      case "cx-fork":
      case "cx-compact": {
        const act = action === "cx-fork" ? "fork" : "compact";
        const res = await callServer("agylab_codex_manage", { threadId: state.activeCodexThreadId, action: act });
        if (res.threadId) state.activeCodexThreadId = res.threadId;
        await refreshSnapshot({ startCodexDaemon: true });
        showToast(act === "fork" ? "已创建分支线程。" : "已压缩线程上下文。");
        break;
      }
      case "cx-interrupt": {
        await callServer("agylab_codex_interrupt", { threadId: state.activeCodexThreadId });
        await refreshSnapshot({ startCodexDaemon: true });
        showToast("已发送中断信号。");
        break;
      }
      case "cx-approve": {
        await callServer("agylab_codex_approve", { requestId: btn.dataset.req, decision: btn.dataset.dec });
        await refreshSnapshot({ startCodexDaemon: true });
        showToast("已提交审批决定。");
        break;
      }
      case "play-send": {
        const promptEl = document.getElementById("play-prompt");
        const prompt = (promptEl?.value || "").trim();
        if (!prompt) throw new Error("请输入提示词。");
        if (state.playMode === "compare") {
          const ids = [...state.compareIds];
          if (ids.length < 2) throw new Error("请至少勾选 2 个模型。");
          state.compareResult = await callServer("agylab_compare", { prompt, connectionIds: ids });
          if (promptEl) promptEl.value = "";
          await refreshSnapshot();
        } else {
          const res = await callServer("agylab_chat", {
            prompt,
            connectionId: state.playModelId || undefined,
            sessionId: state.activeSession?.id || undefined,
            reasoningEffort: state.playEffort || undefined,
          });
          if (promptEl) promptEl.value = "";
          if (res.sessionId) {
            state.activeSession = await callServer("agylab_sessions", { action: "get", sessionId: res.sessionId });
          }
          await refreshSnapshot();
        }
        break;
      }
      case "del-session": {
        if (!state.activeSession?.id) return;
        await callServer("agylab_sessions", { action: "delete", sessionId: state.activeSession.id });
        state.activeSession = null;
        await refreshSnapshot();
        showToast("已删除会话。");
        break;
      }
      case "check-update": {
        state.updateInfo = await callServer("agylab_check_update", {});
        showToast(
          state.updateInfo.ok
            ? state.updateInfo.updateAvailable
              ? `发现新版本 v${state.updateInfo.latestVersion}！`
              : `当前 v${state.version.version} 已是最新。`
            : state.updateInfo.error || "检查更新失败",
          !state.updateInfo.ok
        );
        break;
      }
      case "clear-diag": {
        await callServer("agylab_sessions", { action: "clear_diagnostics" });
        await refreshSnapshot();
        showToast("已清空脱敏日志。");
        break;
      }
    }
  });
});

// Register MCP App handlers BEFORE connect()
app.ontoolinput = ({ arguments: args }) => {
  if (args?.tab && ["models", "codex", "playground", "updates"].includes(args.tab)) {
    state.tab = args.tab;
    render();
  }
};

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    applySnapshot(result.structuredContent);
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

render();

(async () => {
  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

    if (!state.connections.length && !state.codex.available) {
      refreshSnapshot().catch((err) => showToast(err.message, true));
    }
  } catch (err) {
    showToast(`连接宿主失败：${err?.message || err}`, true);
  }
})();

// Passive Codex live poll only when user is viewing Codex tab and daemon is running
codexPollTimer = setInterval(() => {
  if (state.tab !== "codex" || !state.codex?.daemonRunning || !state.activeCodexThreadId || state.busy) return;
  callServer("agylab_ui_codex_poll", { threadId: state.activeCodexThreadId, cursor: 0, waitMs: 0 })
    .then((res) => {
      if (res?.thread) {
        state.activeCodexThread = res.thread;
        if (Array.isArray(res.poll?.pendingApprovals)) {
          state.codex.pendingApprovals = res.poll.pendingApprovals;
        }
        render();
      }
    })
    .catch(() => {});
}, 3500);
