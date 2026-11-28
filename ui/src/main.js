import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";

const PRESETS = {
  openai: { label: "OpenAI", baseUrl: "https://api.openai.com/v1", apiKey: "env:OPENAI_API_KEY", apiMode: "auto" },
  deepseek: { label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", apiKey: "env:DEEPSEEK_API_KEY", apiMode: "chat" },
  openrouter: { label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", apiKey: "env:OPENROUTER_API_KEY", apiMode: "chat" },
  siliconflow: { label: "硅基流动", baseUrl: "https://api.siliconflow.cn/v1", apiKey: "env:SILICONFLOW_API_KEY", apiMode: "chat" },
  ollama: { label: "Ollama", baseUrl: "http://127.0.0.1:11434/v1", apiKey: "", apiMode: "chat" },
  lmstudio: { label: "LM Studio", baseUrl: "http://127.0.0.1:1234/v1", apiKey: "", apiMode: "chat" },
};

const app = new App({ name: "AGY Lab", version: "0.3.1" }, {});

const state = {
  tab: "models",
  filter: "all",
  version: { version: "0.3.1", repoSlug: "", repositoryUrl: "" },
  status: { crypto: { label: "-" }, dataDir: "-", connectionCount: 0, pickerCount: 0, sessionCount: 0, siwc: {} },
  connections: [],
  orchestrator: { plannerId: "", executorId: "" },
  sessions: [],
  diagnostics: [],
  codex: { available: false, daemonRunning: false, cli: null, models: [], threads: [], pendingApprovals: [] },
  activeCodexThreadId: "",
  activeCodexThread: null,
  codexCwd: "",
  codexModel: "",
  codexEffort: "",
  codexSandbox: "",
  activeSession: null,
  playMode: "chat",
  playModelId: "",
  playEffort: "",
  compareIds: new Set(),
  compareResult: null,
  discoveredModels: [],
  discoveredSource: "custom",
  selectedModels: new Set(),
  modelFilterText: "",
  customOpen: false,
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

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatTime(iso) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleTimeString("zh-CN", { hour12: false });
  } catch {
    return String(iso);
  }
}

function channelTag(conn) {
  if (conn.providerType === "codex-cli") return { text: "Codex CLI", cls: "ok" };
  if (conn.providerType === "siwc") return { text: "ChatGPT", cls: "accent" };
  try {
    const host = new URL(conn.baseUrl).hostname;
    if (host === "127.0.0.1" || host === "localhost") {
      const port = new URL(conn.baseUrl).port;
      if (port === "11434") return { text: "Ollama", cls: "" };
      if (port === "1234") return { text: "LM Studio", cls: "" };
      return { text: "本机 API", cls: "" };
    }
    return { text: host.replace(/^api\./, ""), cls: "" };
  } catch {
    return { text: "API", cls: "" };
  }
}

function shortModelLabel(conn) {
  const raw = conn.model || conn.displayName || "";
  return raw;
}

function showToast(msg, isError = false) {
  clearTimeout(toastTimer);
  state.toast = { msg: String(msg || ""), isError: Boolean(isError) };
  renderToast();
  toastTimer = setTimeout(() => {
    state.toast = null;
    renderToast();
  }, 4200);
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
  if (snap.orchestrator) state.orchestrator = snap.orchestrator;
  if (Array.isArray(snap.sessions)) state.sessions = snap.sessions;
  if (Array.isArray(snap.diagnostics)) state.diagnostics = snap.diagnostics;
  if (snap.codex) state.codex = snap.codex;
  if (snap.activeCodexThread !== undefined) state.activeCodexThread = snap.activeCodexThread;

  const enabled = state.connections.filter((c) => c.enabledInPicker);
  const pool = enabled.length ? enabled : state.connections;
  if (!pool.some((c) => c.id === state.playModelId)) {
    state.playModelId = (pool.find((c) => c.isDefault) || pool[0])?.id || "";
  }
  const enabledIds = new Set(pool.map((c) => c.id));
  for (const id of [...state.compareIds]) {
    if (!enabledIds.has(id)) state.compareIds.delete(id);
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
  el.innerHTML = `<div class="toast ${state.toast.isError ? "err" : ""}">${esc(state.toast.msg)}</div>`;
}

function renderModelsTab() {
  const siwc = state.status?.siwc || {};
  const siwcOn = siwc.status === "connected" && siwc.sharing;
  const codexAvail = state.codex?.available;
  const enabledModels = state.connections.filter((c) => c.enabledInPicker);

  const filtered = state.connections.filter((c) => {
    if (state.filter === "picker") return c.enabledInPicker;
    if (state.filter === "codex-cli") return c.providerType === "codex-cli";
    if (state.filter === "siwc") return c.providerType === "siwc";
    if (state.filter === "openai-compat") return c.providerType === "openai-compat";
    return true;
  });

  const visibleDiscovered = state.discoveredModels.filter((m) =>
    `${m.id} ${m.displayName || ""}`.toLowerCase().includes(state.modelFilterText.trim().toLowerCase())
  );

  const pickerHtml = state.discoveredModels.length
    ? `
      <div class="picker-box">
        <div class="picker-head">
          <label class="check-row" style="padding:0"><input type="checkbox" id="disc-select-all" ${visibleDiscovered.length && visibleDiscovered.every((m) => state.selectedModels.has(m.id)) ? "checked" : ""}>全选</label>
          <input type="search" id="disc-filter" value="${esc(state.modelFilterText)}" placeholder="筛选模型…" style="flex:1;max-width:220px">
        </div>
        <div class="picker-list">
          ${visibleDiscovered
            .map(
              (m) => `
            <label class="check-row">
              <input type="checkbox" data-change="toggle-disc" data-model="${esc(m.id)}" ${state.selectedModels.has(m.id) ? "checked" : ""}>
              <span>${esc(m.displayName || m.id)}</span>
            </label>`
            )
            .join("")}
        </div>
        <div class="picker-foot">
          <span class="muted">${state.selectedModels.size} / ${state.discoveredModels.length}</span>
          <button type="button" class="btn btn-primary btn-sm" data-action="save-discovered" ${state.busy || !state.selectedModels.size ? "disabled" : ""}>添加所选</button>
        </div>
      </div>`
    : "";

  const roleOptions = (selectedId) =>
    enabledModels.length
      ? enabledModels
          .map((c) => {
            const tag = channelTag(c).text;
            return `<option value="${esc(c.id)}" ${c.id === selectedId ? "selected" : ""}>${esc(shortModelLabel(c))} · ${esc(tag)}</option>`;
          })
          .join("")
      : `<option value="">请先启用模型</option>`;

  const modelRows = filtered.length
    ? filtered
        .map((c) => {
          const tag = channelTag(c);
          const testDot = c.lastTest
            ? `<span class="dot ${c.lastTest.ok ? "ok" : "err"}" title="${esc(`${c.lastTest.message || ""} (${c.lastTest.durationMs}ms)`)}"></span>`
            : "";
          return `
            <div class="row ${c.enabledInPicker ? "" : "is-off"}" data-conn-row="${esc(c.id)}">
              <div class="row-main">
                ${testDot}
                <span class="row-name">${esc(shortModelLabel(c))}</span>
                <span class="pill ${tag.cls}">${esc(tag.text)}</span>
                ${c.isDefault ? '<span class="pill accent">默认</span>' : ""}
              </div>
              <div class="row-actions">
                <button type="button" class="btn btn-sm btn-ghost" data-action="test-chat" data-id="${esc(c.id)}" ${state.busy ? "disabled" : ""}>测试</button>
                ${!c.isDefault && c.enabledInPicker ? `<button type="button" class="btn btn-sm btn-ghost" data-action="set-default" data-id="${esc(c.id)}" ${state.busy ? "disabled" : ""}>默认</button>` : ""}
                <label class="switch" title="${c.enabledInPicker ? "已启用" : "已禁用"}">
                  <input type="checkbox" data-change="toggle-picker" data-id="${esc(c.id)}" ${c.enabledInPicker ? "checked" : ""}>
                </label>
                <button type="button" class="btn btn-icon" title="删除" data-action="remove-conn" data-id="${esc(c.id)}" ${state.busy ? "disabled" : ""}>×</button>
              </div>
            </div>`;
        })
        .join("")
    : `<div class="row"><span class="muted">暂无模型</span></div>`;

  return `
    <section class="section">
      <div class="section-head"><h2>渠道接入</h2></div>
      <div class="card">
        <div class="row">
          <div class="row-main">
            <span class="dot ${codexAvail ? "ok" : ""}"></span>
            <span class="row-name">Codex CLI</span>
            <span class="pill">${codexAvail ? esc(state.codex.cli?.version || "已就绪") : "未安装"}</span>
          </div>
          <div class="row-actions">
            <button type="button" class="btn btn-primary btn-sm" data-action="sync-codex" ${state.busy || !codexAvail ? "disabled" : ""}>同步模型</button>
            <button type="button" class="btn btn-sm" data-action="goto-codex">线程</button>
          </div>
        </div>

        <div class="row">
          <div class="row-main">
            <span class="dot ${siwcOn ? "ok" : ""}"></span>
            <span class="row-name">ChatGPT</span>
            <span class="pill ${siwcOn ? "ok" : ""}">${siwcOn ? esc(siwc.account || "已登录") : "未登录"}</span>
          </div>
          <div class="row-actions">
            <button type="button" class="btn btn-sm ${siwcOn ? "" : "btn-primary"}" data-action="siwc-signin" ${state.busy ? "disabled" : ""}>${siwcOn ? "重新授权" : "Sign in"}</button>
            ${state.signingIn ? `<button type="button" class="btn btn-sm" data-action="siwc-cancel">取消</button>` : ""}
            ${siwcOn ? `<button type="button" class="btn btn-sm" data-action="siwc-models" ${state.busy ? "disabled" : ""}>拉取模型</button>` : ""}
            ${["connected", "reauth_required"].includes(siwc.status) ? `<button type="button" class="btn btn-sm btn-ghost btn-danger" data-action="siwc-signout" ${state.busy ? "disabled" : ""}>退出</button>` : ""}
          </div>
        </div>

        <details class="fold-row" ${state.customOpen || state.discoveredModels.length ? "open" : ""}>
          <summary>
            <div class="row-main">
              <span class="row-name">自定义 API</span>
              <span class="pill">OpenAI · DeepSeek · Ollama</span>
            </div>
            <span class="muted">配置 ▾</span>
          </summary>
          <div class="fold-body">
            <div class="chips">
              ${Object.entries(PRESETS)
                .map(([k, p]) => `<button type="button" class="chip" data-action="preset" data-preset="${k}">${esc(p.label)}</button>`)
                .join("")}
            </div>
            <div class="field-grid">
              <label class="field">
                <span>Base URL</span>
                <input type="url" id="inp-baseurl" value="${esc(state.baseUrl)}" placeholder="https://api.deepseek.com/v1">
              </label>
              <label class="field">
                <span>API Key / env:变量</span>
                <input type="password" id="inp-apikey" value="${esc(state.apiKey)}" autocomplete="off" placeholder="sk-... 或 env:KEY">
              </label>
              <label class="field">
                <span>协议</span>
                <select id="inp-apimode">
                  <option value="auto" ${state.apiMode === "auto" ? "selected" : ""}>自动</option>
                  <option value="chat" ${state.apiMode === "chat" ? "selected" : ""}>Chat</option>
                  <option value="responses" ${state.apiMode === "responses" ? "selected" : ""}>Responses</option>
                </select>
              </label>
            </div>
            <div class="row-actions">
              <button type="button" class="btn btn-primary btn-sm" data-action="discover-custom" ${state.busy ? "disabled" : ""}>获取模型</button>
              <input type="text" id="inp-manual-model" value="${esc(state.manualModelId)}" placeholder="手动输入模型 ID" style="flex:1;min-width:150px">
              <button type="button" class="btn btn-sm" data-action="add-manual" ${state.busy ? "disabled" : ""}>添加</button>
            </div>
            ${pickerHtml}
          </div>
        </details>
      </div>
    </section>

    <section class="section">
      <div class="section-head">
        <h2>编排器设置</h2>
        <span class="pill">AGY Lab 独立编排池</span>
      </div>
      <div class="card">
        <div class="row">
          <span class="row-name">编排模型</span>
          <select class="pill-select" id="orch-planner" ${enabledModels.length ? "" : "disabled"}>${roleOptions(state.orchestrator.plannerId)}</select>
        </div>
        <div class="row">
          <span class="row-name">执行模型</span>
          <select class="pill-select" id="orch-executor" ${enabledModels.length ? "" : "disabled"}>${roleOptions(state.orchestrator.executorId)}</select>
        </div>
      </div>
    </section>

    <section class="section">
      <div class="section-head">
        <h2>模型列表（${enabledModels.length}/${state.connections.length}）</h2>
        <div class="chips">
          ${[
            ["all", "全部"],
            ["picker", "已启用"],
            ["codex-cli", "Codex"],
            ["siwc", "ChatGPT"],
            ["openai-compat", "API"],
          ]
            .map(([k, label]) => `<button type="button" class="chip ${state.filter === k ? "active" : ""}" data-action="set-filter" data-filter="${k}">${label}</button>`)
            .join("")}
        </div>
      </div>
      <div class="card">${modelRows}</div>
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
        <strong>待确认：${esc(ap.method || "approval")}</strong>
        <code>${esc(ap.params?.command ? (Array.isArray(ap.params.command) ? ap.params.command.join(" ") : ap.params.command) : ap.params?.reason || "")}</code>
        <div class="row-actions">
          <button type="button" class="btn btn-primary btn-sm" data-action="cx-approve" data-req="${esc(ap.requestId)}" data-dec="accept">批准</button>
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
          if (it.type === "userMessage") return `<div class="msg user"><div class="msg-body">${esc(it.text || "")}</div></div>`;
          if (it.type === "agentMessage") return `<div class="msg"><div class="msg-body">${esc(it.text || "")}</div></div>`;
          if (it.type === "reasoning" && it.text) return `<details class="thought-box"><summary>思考</summary><pre>${esc(it.text)}</pre></details>`;
          if (it.type === "commandExecution") return `<details class="thought-box"><summary><code>${esc(it.command || "")}</code></summary><pre>${esc(it.output || "")}</pre></details>`;
          if (it.type === "fileChange") {
            const files = (it.changes || []).map((c) => `${c.kind || "edit"}: ${c.path}`).join("\n");
            return `<details class="thought-box"><summary>变更 (${(it.changes || []).length})</summary><pre>${esc(files)}</pre></details>`;
          }
          return "";
        })
        .join("")
    : `<div class="muted" style="padding:20px;text-align:center">${cx.daemonRunning ? "选择线程或在下方发送任务" : "点击连接启动 Codex CLI"}</div>`;

  return `
    <section class="section">
      <div class="section-head">
        <h2>Codex 工程线程</h2>
        <div class="row-actions">
          <span class="pill ${cx.daemonRunning ? "ok" : ""}">${cx.daemonRunning ? "在线" : "待唤醒"}</span>
          <button type="button" class="btn btn-sm" data-action="cx-connect" ${state.busy || !cx.available ? "disabled" : ""}>${cx.daemonRunning ? "刷新" : "连接"}</button>
        </div>
      </div>
      <div class="card">
        <div class="row">
          <select id="cx-thread" style="flex:1;min-width:170px">
            <option value="">新建线程</option>
            ${threads.map((t) => `<option value="${esc(t.id)}" ${t.id === state.activeCodexThreadId ? "selected" : ""}>${esc(t.title || t.id)}</option>`).join("")}
          </select>
          <div class="row-actions">
            <button type="button" class="btn btn-sm" data-action="cx-review" ${state.busy || !cx.available ? "disabled" : ""}>审查改动</button>
            <button type="button" class="btn btn-sm" data-action="cx-fork" ${state.busy || !state.activeCodexThreadId ? "disabled" : ""}>分支</button>
            <button type="button" class="btn btn-sm" data-action="cx-compact" ${state.busy || !state.activeCodexThreadId ? "disabled" : ""}>压缩</button>
          </div>
        </div>
        <div class="row">
          <div class="field-grid" style="width:100%">
            <input type="text" id="cx-cwd" value="${esc(state.codexCwd)}" placeholder="工作目录 (cwd)">
            <select id="cx-model">
              <option value="">默认模型</option>
              ${models.map((m) => `<option value="${esc(m.id)}" ${m.id === state.codexModel ? "selected" : ""}>${esc(m.displayName || m.id)}</option>`).join("")}
            </select>
            <select id="cx-effort">
              <option value="">默认推理</option>
              ${["low", "medium", "high", "xhigh", "max"].map((e) => `<option value="${e}" ${e === state.codexEffort ? "selected" : ""}>${e}</option>`).join("")}
            </select>
            <select id="cx-sandbox">
              <option value="">默认沙箱</option>
              <option value="read-only" ${state.codexSandbox === "read-only" ? "selected" : ""}>read-only</option>
              <option value="workspace-write" ${state.codexSandbox === "workspace-write" ? "selected" : ""}>workspace-write</option>
            </select>
          </div>
        </div>
        ${approvalHtml}
        <div class="feed">${feedHtml}</div>
        ${active?.diff ? `<details class="thought-box" style="margin:0 14px 10px"><summary>Diff</summary><pre>${esc(active.diff.slice(0, 16000))}</pre></details>` : ""}
        <div class="composer">
          <textarea id="cx-prompt" placeholder="输入 Codex 任务… (Ctrl+Enter)"></textarea>
          <div class="composer-bar">
            <span class="muted">${active?.lastGitAudit?.touchedPaths?.length ? `已改：${active.lastGitAudit.touchedPaths.slice(0, 4).join(", ")}` : ""}</span>
            <div class="row-actions">
              ${active?.status === "running" ? `<button type="button" class="btn btn-sm btn-danger" data-action="cx-interrupt">中断</button>` : ""}
              <button type="button" class="btn btn-primary btn-sm" data-action="cx-send" ${state.busy || !cx.available ? "disabled" : ""}>发送</button>
            </div>
          </div>
        </div>
      </div>
    </section>
  `;
}

function renderPlaygroundTab() {
  const pool = state.connections.filter((c) => c.enabledInPicker);
  const activeConn = pool.find((c) => c.id === state.playModelId) || pool[0];
  const efforts = activeConn?.reasoningEfforts || [];

  let feedBody = "";
  if (state.playMode === "compare") {
    feedBody = state.compareResult
      ? `<div class="msg user"><div class="msg-body">${esc(state.compareResult.prompt)}</div></div>
         <div class="compare-grid">
           ${state.compareResult.results
             .map(
               (r) => `
             <div class="compare-card ${r.ok ? "" : "fail"}">
               <div class="msg-head"><strong>${esc(r.model)}</strong><span>${r.durationMs}ms</span></div>
               ${r.reasoning ? `<details class="thought-box"><summary>思考</summary><pre>${esc(r.reasoning)}</pre></details>` : ""}
               <div class="msg-body">${esc(r.ok ? r.text : r.error)}</div>
             </div>`
             )
             .join("")}
         </div>`
      : `<div class="muted" style="padding:20px;text-align:center">勾选 2–4 个已启用模型同台对比</div>`;
  } else {
    const msgs = state.activeSession?.messages || [];
    feedBody = msgs.length
      ? msgs
          .map(
            (m) => `
          <div class="msg ${m.role === "user" ? "user" : ""}">
            <div class="msg-head"><strong>${m.role === "user" ? "你" : esc(m.model || "模型")}</strong><span>${m.durationMs ? `${m.durationMs}ms` : ""}</span></div>
            ${m.reasoning ? `<details class="thought-box"><summary>思考</summary><pre>${esc(m.reasoning)}</pre></details>` : ""}
            <div class="msg-body">${esc(m.content || "")}</div>
          </div>`
          )
          .join("")
      : `<div class="muted" style="padding:20px;text-align:center">选择已启用模型直接对话</div>`;
  }

  return `
    <section class="section">
      <div class="card">
        <div class="row">
          <div class="segmented">
            <button type="button" class="seg-btn ${state.playMode === "chat" ? "active" : ""}" data-action="play-mode" data-mode="chat">单模型</button>
            <button type="button" class="seg-btn ${state.playMode === "compare" ? "active" : ""}" data-action="play-mode" data-mode="compare">多模型对比</button>
          </div>
          ${
            state.playMode === "chat"
              ? `<div class="row-actions">
                  <select id="play-session" style="max-width:200px">
                    <option value="">新对话</option>
                    ${state.sessions.map((s) => `<option value="${esc(s.id)}" ${s.id === state.activeSession?.id ? "selected" : ""}>${esc(s.title)}</option>`).join("")}
                  </select>
                  <button type="button" class="btn btn-sm btn-ghost" data-action="new-session">新建</button>
                  ${state.activeSession?.id ? `<button type="button" class="btn btn-icon" title="删除会话" data-action="del-session">×</button>` : ""}
                </div>`
              : ""
          }
        </div>
        ${
          state.playMode === "chat"
            ? `<div class="row">
                <select class="pill-select" id="play-model" style="flex:1">
                  ${pool.length ? pool.map((c) => `<option value="${esc(c.id)}" ${c.id === state.playModelId ? "selected" : ""}>${esc(shortModelLabel(c))} · ${esc(channelTag(c).text)}</option>`).join("") : '<option value="">无已启用模型</option>'}
                </select>
                <select id="play-effort">
                  <option value="">默认推理</option>
                  ${efforts.map((e) => `<option value="${esc(e)}" ${e === state.playEffort ? "selected" : ""}>${esc(e)}</option>`).join("")}
                </select>
              </div>`
            : `<div class="row">
                <div class="chips" style="width:100%">
                  ${pool
                    .map(
                      (c) => `
                    <label class="chip ${state.compareIds.has(c.id) ? "active" : ""}" style="display:inline-flex;align-items:center;gap:5px;cursor:pointer">
                      <input type="checkbox" data-change="toggle-cmp" data-id="${esc(c.id)}" ${state.compareIds.has(c.id) ? "checked" : ""} style="margin:0">
                      <span>${esc(shortModelLabel(c))}</span>
                    </label>`
                    )
                    .join("")}
                </div>
              </div>`
        }
        <div class="feed">${feedBody}</div>
        <div class="composer">
          <textarea id="play-prompt" placeholder="输入提示词… (Ctrl+Enter)"></textarea>
          <div class="composer-bar">
            <span class="muted">${state.playMode === "compare" ? `已选 ${state.compareIds.size} 个` : ""}</span>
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
  const updateCmd = repoSlug ? `irm https://raw.githubusercontent.com/${repoSlug}/main/install.ps1 | iex` : `.\\install.ps1 update`;

  const diagRows = state.diagnostics.length
    ? state.diagnostics
        .slice(0, 20)
        .map(
          (d) => `
      <div class="row">
        <div class="row-main">
          <span class="dot ${d.ok ? "ok" : "err"}"></span>
          <span class="row-name">${esc(d.model || d.action)}</span>
          <span class="pill">${esc(d.action)}</span>
          <span class="muted">${d.durationMs}ms · ${formatTime(d.at)}</span>
        </div>
        ${d.error ? `<span class="pill err">${esc(d.error.slice(0, 60))}</span>` : ""}
      </div>`
        )
        .join("")
    : `<div class="row"><span class="muted">暂无记录</span></div>`;

  return `
    <section class="section">
      <div class="section-head"><h2>版本与环境</h2></div>
      <div class="card">
        <div class="row">
          <div class="row-main">
            <span class="row-name">AGY Lab</span>
            <span class="pill accent">v${esc(state.version.version)}</span>
            ${upd?.ok ? (upd.updateAvailable ? `<span class="pill warn">新版 v${esc(upd.latestVersion)}</span>` : '<span class="pill ok">最新</span>') : ""}
          </div>
          <div class="row-actions">
            <button type="button" class="btn btn-primary btn-sm" data-action="check-update" ${state.busy ? "disabled" : ""}>检查更新</button>
            ${upd?.releaseUrl ? `<button type="button" class="btn btn-sm" data-action="open-release">Release</button>` : ""}
          </div>
        </div>
        ${upd?.updateAvailable ? `<div class="row"><code>${esc(updateCmd)}</code></div>` : ""}
        <div class="row"><span class="row-name">加密</span><code>${esc(state.status.crypto?.label || "-")}</code></div>
        <div class="row"><span class="row-name">数据目录</span><code>${esc(state.status.dataDir || "-")}</code></div>
      </div>
    </section>

    <section class="section">
      <div class="section-head"><h2>致谢与来源</h2></div>
      <div class="card">
        <div class="row">
          <div class="row-main"><span class="row-name">Fanch-hui/agy-lab</span><span class="pill accent">上游源码 · MIT</span></div>
          <button type="button" class="btn btn-sm btn-ghost" data-action="open-ext" data-url="https://github.com/Fanch-hui/agy-lab">GitHub</button>
        </div>
        <div class="row">
          <div class="row-main"><span class="row-name">INK-Q/agy-fast</span><span class="pill">插件结构借鉴 · MIT</span></div>
          <button type="button" class="btn btn-sm btn-ghost" data-action="open-ext" data-url="https://github.com/INK-Q/agy-fast">GitHub</button>
        </div>
        <div class="row">
          <div class="row-main"><span class="row-name">RMvdesi/obsidian-prism</span><span class="pill">视觉风格参考 · 零源码复用</span></div>
          <button type="button" class="btn btn-sm btn-ghost" data-action="open-ext" data-url="https://github.com/RMvdesi/obsidian-prism">GitHub</button>
        </div>
      </div>
    </section>

    <section class="section">
      <div class="section-head">
        <h2>调用记录</h2>
        <button type="button" class="btn btn-sm btn-ghost" data-action="clear-diag">清空</button>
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
            <svg width="16" height="16" viewBox="0 0 128 128" fill="none">
              <path d="M51 30H77M56 30V50.5L36.5 84.5C33.8 89.2 37.2 95 42.6 95H85.4C90.8 95 94.2 89.2 91.5 84.5L72 50.5V30" stroke="#38BDF8" stroke-width="11" stroke-linecap="round" stroke-linejoin="round"/>
              <path d="M44.5 76.5H83.5L88.2 84.8C89.4 86.9 87.9 89.5 85.4 89.5H42.6C40.1 89.5 38.6 86.9 39.8 84.8L44.5 76.5Z" fill="#818CF8"/>
            </svg>
          </div>
          <strong>AGY Lab</strong>
          <span class="pill">v${esc(state.version.version)}</span>
          ${state.updateInfo?.updateAvailable ? `<span class="pill warn">v${esc(state.updateInfo.latestVersion)}</span>` : ""}
        </div>

        <nav class="segmented" role="tablist">
          <button type="button" class="seg-btn ${state.tab === "models" ? "active" : ""}" data-action="tab" data-tab="models">模型</button>
          <button type="button" class="seg-btn ${state.tab === "codex" ? "active" : ""}" data-action="tab" data-tab="codex">Codex</button>
          <button type="button" class="seg-btn ${state.tab === "playground" ? "active" : ""}" data-action="tab" data-tab="playground">对比</button>
          <button type="button" class="seg-btn ${state.tab === "updates" ? "active" : ""}" data-action="tab" data-tab="updates">更新</button>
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
  if (t.id === "inp-apimode") { state.apiMode = t.value; return; }
  if (t.id === "play-model") { state.playModelId = t.value; state.playEffort = ""; render(); return; }
  if (t.id === "play-effort") { state.playEffort = t.value; return; }
  if (t.id === "cx-model") { state.codexModel = t.value; return; }
  if (t.id === "cx-effort") { state.codexEffort = t.value; return; }
  if (t.id === "cx-sandbox") { state.codexSandbox = t.value; return; }

  if (t.id === "orch-planner" || t.id === "orch-executor") {
    const patch = t.id === "orch-planner" ? { plannerId: t.value } : { executorId: t.value };
    state.orchestrator = { ...state.orchestrator, ...patch };
    try {
      const res = await callServer("agylab_set_orchestrator", patch);
      if (res.orchestrator) state.orchestrator = res.orchestrator;
      showToast("编排器模型已保存");
    } catch (err) {
      showToast(err.message, true);
    }
    return;
  }

  if (t.id === "cx-thread") {
    state.activeCodexThreadId = t.value;
    await runAction(() => refreshSnapshot({ startCodexDaemon: true }));
    return;
  }
  if (t.id === "play-session") {
    const sid = t.value;
    if (!sid) { state.activeSession = null; render(); return; }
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

  const changeAction = t.dataset?.change;
  if (changeAction === "toggle-picker") {
    const id = t.dataset.id;
    const enabled = Boolean(t.checked);
    const conn = state.connections.find((c) => c.id === id);
    const prev = conn ? conn.enabledInPicker : !enabled;
    // Optimistic update: immediate visual feedback without destroying input
    if (conn) conn.enabledInPicker = enabled;
    const rowEl = t.closest("[data-conn-row]");
    if (rowEl) rowEl.classList.toggle("is-off", !enabled);
    try {
      const res = await callServer("agylab_update_connection", { connectionId: id, enabledInPicker: enabled });
      if (Array.isArray(res.connections)) state.connections = res.connections;
      if (res.orchestrator) state.orchestrator = res.orchestrator;
      state.status.pickerCount = state.connections.filter((c) => c.enabledInPicker).length;
      render();
      showToast(enabled ? `已启用 ${conn?.model || ""}` : `已禁用 ${conn?.model || ""}`);
    } catch (err) {
      if (conn) conn.enabledInPicker = prev;
      render();
      showToast(err.message, true);
    }
    return;
  }

  if (changeAction === "toggle-disc") {
    if (t.checked) state.selectedModels.add(t.dataset.model);
    else state.selectedModels.delete(t.dataset.model);
    render();
    return;
  }

  if (changeAction === "toggle-cmp") {
    if (t.checked) {
      if (state.compareIds.size >= 4) {
        t.checked = false;
        showToast("最多对比 4 个模型", true);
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
    document.querySelector('button[data-action="play-send"]')?.click();
  } else if (e.target.id === "cx-prompt") {
    e.preventDefault();
    document.querySelector('button[data-action="cx-send"]')?.click();
  }
});

// Strictly handle ONLY button[data-action] so inputs/switches/selects are never disrupted before `change`!
document.addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-action]");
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
  if (action === "set-filter") { state.filter = btn.dataset.filter; render(); return; }
  if (action === "preset") {
    const p = PRESETS[btn.dataset.preset];
    if (!p) return;
    state.customOpen = true;
    state.baseUrl = p.baseUrl;
    state.apiKey = p.apiKey;
    state.apiMode = p.apiMode;
    render();
    return;
  }
  if (action === "play-mode") { state.playMode = btn.dataset.mode; render(); return; }
  if (action === "new-session") { state.activeSession = null; render(); return; }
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
        showToast(`已同步 ${res.savedCount} 个 Codex 模型`);
        break;
      }
      case "siwc-signin": {
        state.signingIn = true;
        render();
        showToast("请在浏览器完成 ChatGPT 授权…");
        try {
          await callServer("agylab_siwc_auth", { action: "signin" });
          await refreshSnapshot();
          showToast("ChatGPT 已登录");
        } finally {
          state.signingIn = false;
        }
        break;
      }
      case "siwc-cancel": {
        await callServer("agylab_siwc_auth", { action: "cancel" });
        state.signingIn = false;
        showToast("已取消");
        break;
      }
      case "siwc-signout": {
        await callServer("agylab_siwc_auth", { action: "signout" });
        await refreshSnapshot();
        showToast("已退出 ChatGPT");
        break;
      }
      case "siwc-models": {
        const res = await callServer("agylab_discover_models", { authType: "siwc" });
        state.discoveredModels = res.models || [];
        state.discoveredSource = "siwc";
        state.customOpen = true;
        state.selectedModels = new Set(state.discoveredModels.map((m) => m.id));
        showToast(`已拉取 ${state.discoveredModels.length} 个订阅模型`);
        break;
      }
      case "discover-custom": {
        const res = await callServer("agylab_discover_models", {
          baseUrl: state.baseUrl.trim(),
          apiKey: state.apiKey.trim(),
        });
        state.discoveredModels = res.models || [];
        state.discoveredSource = "custom";
        state.customOpen = true;
        state.selectedModels.clear();
        showToast(`获取到 ${state.discoveredModels.length} 个模型`);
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
        showToast(`已添加 ${res.savedCount} 个模型`);
        break;
      }
      case "add-manual": {
        if (!state.manualModelId.trim()) throw new Error("请输入模型 ID");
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
        showToast("已添加");
        break;
      }
      case "test-chat": {
        const res = await callServer("agylab_test_connection", { connectionId: btn.dataset.id, mode: "chat" });
        await refreshSnapshot();
        showToast(res.message || "测试完成", !res.ok);
        break;
      }
      case "set-default": {
        await callServer("agylab_update_connection", { connectionId: btn.dataset.id, isDefault: true });
        await refreshSnapshot();
        showToast("已设为默认");
        break;
      }
      case "remove-conn": {
        await callServer("agylab_remove_connection", { connectionId: btn.dataset.id });
        await refreshSnapshot();
        showToast("已删除");
        break;
      }
      case "cx-connect": {
        await refreshSnapshot({ startCodexDaemon: true });
        break;
      }
      case "cx-send": {
        const promptEl = document.getElementById("cx-prompt");
        const prompt = (promptEl?.value || "").trim();
        if (!prompt) throw new Error("请输入任务");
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
        break;
      }
      case "cx-fork":
      case "cx-compact": {
        const act = action === "cx-fork" ? "fork" : "compact";
        const res = await callServer("agylab_codex_manage", { threadId: state.activeCodexThreadId, action: act });
        if (res.threadId) state.activeCodexThreadId = res.threadId;
        await refreshSnapshot({ startCodexDaemon: true });
        break;
      }
      case "cx-interrupt": {
        await callServer("agylab_codex_interrupt", { threadId: state.activeCodexThreadId });
        await refreshSnapshot({ startCodexDaemon: true });
        break;
      }
      case "cx-approve": {
        await callServer("agylab_codex_approve", { requestId: btn.dataset.req, decision: btn.dataset.dec });
        await refreshSnapshot({ startCodexDaemon: true });
        break;
      }
      case "play-send": {
        const promptEl = document.getElementById("play-prompt");
        const prompt = (promptEl?.value || "").trim();
        if (!prompt) throw new Error("请输入内容");
        if (state.playMode === "compare") {
          const ids = [...state.compareIds];
          if (ids.length < 2) throw new Error("请至少勾选 2 个模型");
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
        break;
      }
      case "check-update": {
        state.updateInfo = await callServer("agylab_check_update", {});
        showToast(
          state.updateInfo.ok
            ? state.updateInfo.updateAvailable
              ? `发现新版本 v${state.updateInfo.latestVersion}`
              : "已是最新版本"
            : state.updateInfo.error || "检查失败",
          !state.updateInfo.ok
        );
        break;
      }
      case "clear-diag": {
        await callServer("agylab_sessions", { action: "clear_diagnostics" });
        await refreshSnapshot();
        showToast("已清空");
        break;
      }
    }
  });
});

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
    showToast(`连接失败：${err?.message || err}`, true);
  }
})();

setInterval(() => {
  if (state.tab !== "codex" || !state.codex?.daemonRunning || !state.activeCodexThreadId || state.busy) return;
  callServer("agylab_ui_codex_poll", { threadId: state.activeCodexThreadId, cursor: 0, waitMs: 0 })
    .then((res) => {
      if (res?.thread) {
        state.activeCodexThread = res.thread;
        if (Array.isArray(res.poll?.pendingApprovals)) state.codex.pendingApprovals = res.poll.pendingApprovals;
        render();
      }
    })
    .catch(() => {});
}, 3500);
