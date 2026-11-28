'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');

const { normalizeBaseUrl } = require('../lab/provider.cjs');
const { discoverModels: fetchModels, normalizeReasoningEfforts } = require('../lab/model-discovery.cjs');
const { DEFAULT_CONTEXT_TOKENS, contextTokensOf } = require('../lab/native-models.cjs');
const { createSiwcAuth, SIWC_RESOURCE_URL, SIWC_ISSUER } = require('../lab/siwc.cjs');
const { createCryptoStore, maskSecret } = require('./crypto-store.cjs');

const MAX_DIAGNOSTICS = 200;
const MAX_SESSIONS = 60;
const VALID_API_MODES = new Set(['auto', 'chat', 'responses']);
const VALID_PROVIDER_TYPES = new Set(['openai-compat', 'siwc', 'codex-cli']);
const ENV_REF_RE = /^env:([A-Za-z_][A-Za-z0-9_]*)$/;

function resolveDataDir(explicitDir) {
  if (explicitDir) return path.resolve(explicitDir);
  if (process.env.AGY_LAB_DATA_DIR) return path.resolve(process.env.AGY_LAB_DATA_DIR);
  return path.join(os.homedir(), '.gemini', 'agy-lab-data');
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') return fallback;
    throw err;
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function openExternalUrl(url) {
  const parsed = new URL(url);
  if (parsed.origin !== SIWC_ISSUER) {
    throw new Error('无效的 ChatGPT 授权地址。');
  }
  return new Promise((resolve, reject) => {
    if (process.platform === 'win32') {
      execFile('cmd.exe', ['/c', 'start', '', parsed.href], { windowsHide: true }, (err) => (err ? reject(err) : resolve()));
    } else if (process.platform === 'darwin') {
      execFile('open', [parsed.href], (err) => (err ? reject(err) : resolve()));
    } else {
      execFile('xdg-open', [parsed.href], (err) => (err ? reject(err) : resolve()));
    }
  });
}

function parseApiKeyInput(apiKey, apiKeyEnv) {
  if (typeof apiKeyEnv === 'string' && apiKeyEnv.trim()) {
    const clean = apiKeyEnv.trim().replace(/^env:/, '');
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(clean)) {
      throw new Error('环境变量名格式无效，仅允许字母、数字与下划线。');
    }
    return { kind: 'env', envVar: clean };
  }
  if (typeof apiKey === 'string' && apiKey.trim()) {
    const trimmed = apiKey.trim();
    const envMatch = ENV_REF_RE.exec(trimmed);
    if (envMatch) return { kind: 'env', envVar: envMatch[1] };
    return { kind: 'secret', value: trimmed };
  }
  return { kind: 'none' };
}

function inferProviderType(row) {
  if (VALID_PROVIDER_TYPES.has(row.providerType)) return row.providerType;
  if (row.authType === 'siwc') return 'siwc';
  if (row.baseUrl === 'codex-cli://local') return 'codex-cli';
  return 'openai-compat';
}

function createLabStore({ dataDir, preferDpapi, siwcOptions } = {}) {
  const rootDir = resolveDataDir(dataDir);
  const connectionsFile = path.join(rootDir, 'model-connections.json');
  const settingsFile = path.join(rootDir, 'settings.json');
  const sessionsFile = path.join(rootDir, 'sessions.json');
  const diagnosticsFile = path.join(rootDir, 'diagnostics.json');
  const siwcFile = path.join(rootDir, 'chatgpt-siwc.json');

  const cryptoStore = createCryptoStore({ dataDir: rootDir, preferDpapi });
  const siwc = createSiwcAuth({
    storageFile: siwcFile,
    encryption: cryptoStore.siwcAdapter,
    openBrowser: openExternalUrl,
    ...(siwcOptions || {}),
  });

  function readConnections() {
    const rows = readJsonFile(connectionsFile, []);
    return Array.isArray(rows) ? rows : [];
  }

  function writeConnections(rows) {
    writeJsonAtomic(connectionsFile, rows);
  }

  function publicRow(row) {
    const providerType = inferProviderType(row);
    const isSiwc = providerType === 'siwc';
    const isCodexCli = providerType === 'codex-cli';
    let apiKeySource = 'none';
    let apiKeyHint = '未设置（本机免密）';
    if (isCodexCli) {
      apiKeySource = 'codex-cli';
      apiKeyHint = 'Codex CLI 本机配置（免登录接入）';
    } else if (isSiwc) {
      apiKeySource = 'siwc';
      apiKeyHint = 'ChatGPT 订阅 OAuth';
    } else if (row.apiKeyEnv) {
      apiKeySource = 'env';
      apiKeyHint = `env:${row.apiKeyEnv}`;
    } else if (row.key) {
      apiKeySource = row.key.startsWith('dpapi:') ? 'dpapi' : 'aes-gcm';
      apiKeyHint = row.keyHint || '已加密存储';
    }
    return {
      id: row.id,
      model: row.model,
      displayName: row.displayName || row.model,
      providerType,
      baseUrl: isSiwc ? SIWC_RESOURCE_URL : isCodexCli ? 'codex-cli://local' : row.baseUrl,
      contextTokens: row.contextTokens || DEFAULT_CONTEXT_TOKENS,
      apiMode: isCodexCli ? 'codex-cli' : VALID_API_MODES.has(row.apiMode) ? row.apiMode : 'auto',
      enabledInPicker: row.enabledInPicker !== false,
      isDefault: Boolean(row.isDefault),
      apiKeySource,
      apiKeyHint,
      ...(isSiwc ? { authType: 'siwc' } : {}),
      ...(row.reasoningEfforts?.length ? { reasoningEfforts: row.reasoningEfforts } : {}),
      ...(row.lastTest ? { lastTest: row.lastTest } : {}),
      createdAt: row.createdAt || null,
      updatedAt: row.updatedAt || null,
    };
  }

  function listConnections({ onlyPickerEnabled = false, providerType } = {}) {
    let rows = readConnections().map(publicRow);
    if (onlyPickerEnabled) rows = rows.filter((item) => item.enabledInPicker);
    if (providerType && VALID_PROVIDER_TYPES.has(providerType)) {
      rows = rows.filter((item) => item.providerType === providerType);
    }
    return rows;
  }

  function decryptRowKey(row) {
    if (row.apiKeyEnv) {
      const envVal = process.env[row.apiKeyEnv];
      if (!envVal) {
        throw new Error(`环境变量 ${row.apiKeyEnv} 未设置或为空。`);
      }
      return envVal;
    }
    if (row.key) return cryptoStore.decryptString(row.key);
    return '';
  }

  async function resolveConnection(idOrAlias, signal) {
    const rows = readConnections();
    let row;
    if (!idOrAlias) {
      const active = rows.filter((item) => item.enabledInPicker !== false);
      row = active.find((item) => item.isDefault) || active[0] || rows.find((item) => item.isDefault) || rows[0];
      if (!row) throw new Error('尚未添加任何模型连接，请先在 AGY Lab 中同步 Codex CLI、登录 ChatGPT 或添加兼容端点。');
    } else {
      row =
        rows.find((item) => item.id === idOrAlias) ||
        rows.find((item) => item.displayName === idOrAlias) ||
        rows.find((item) => item.model === idOrAlias);
      if (!row) throw new Error(`未找到指定的模型连接：${idOrAlias}`);
    }
    const pub = publicRow(row);
    if (pub.providerType === 'codex-cli') {
      return { ...pub, apiKey: '' };
    }
    if (pub.providerType === 'siwc') {
      return { ...pub, apiKey: await siwc.getAccessToken(signal) };
    }
    return { ...pub, apiKey: decryptRowKey(row) };
  }

  async function discoverModels(input = {}, signal) {
    if (input.connectionId) {
      const connection = await resolveConnection(input.connectionId, signal);
      if (connection.providerType === 'codex-cli') {
        throw new Error('Codex CLI 模型请使用 agylab_sync_codex_models 获取。');
      }
      return fetchModels(connection, signal);
    }
    if (input.authType === 'siwc' || input.providerType === 'siwc') {
      const apiKey = await siwc.getAccessToken(signal);
      return fetchModels({ authType: 'siwc', baseUrl: SIWC_RESOURCE_URL, apiKey }, signal);
    }
    if (!input.baseUrl || typeof input.baseUrl !== 'string' || !input.baseUrl.trim()) {
      throw new Error('请提供接口根地址（baseUrl）。');
    }
    const parsedKey = parseApiKeyInput(input.apiKey, input.apiKeyEnv);
    let apiKey = '';
    if (parsedKey.kind === 'env') {
      apiKey = process.env[parsedKey.envVar] || '';
      if (!apiKey) throw new Error(`环境变量 ${parsedKey.envVar} 未设置或为空。`);
    } else if (parsedKey.kind === 'secret') {
      apiKey = parsedKey.value;
    }
    return fetchModels({ baseUrl: input.baseUrl.trim(), apiKey }, signal);
  }

  function saveConnections({
    connectionId,
    providerType,
    baseUrl,
    apiKey,
    apiKeyEnv,
    models,
    authType,
    apiMode = 'auto',
    enabledInPicker = true,
    setDefault = false,
  }) {
    if (!Array.isArray(models) || !models.length) {
      throw new Error('请至少提供一个要保存的模型。');
    }

    const normalizedModels = models.map((item) => {
      if (typeof item === 'string') return { id: item.trim() };
      return { ...item, id: typeof item?.id === 'string' ? item.id.trim() : '' };
    });
    if (normalizedModels.some((item) => !item.id)) {
      throw new Error('模型列表包含空的模型 ID。');
    }

    const rows = readConnections();
    const nowIso = new Date().toISOString();

    let resolvedType =
      providerType && VALID_PROVIDER_TYPES.has(providerType)
        ? providerType
        : authType === 'siwc'
          ? 'siwc'
          : 'openai-compat';
    let resolvedBaseUrl = '';
    let encKey;
    let keyHint;
    let envVar;

    if (connectionId) {
      const source = rows.find((item) => item.id === connectionId);
      if (!source) throw new Error('该连接已移除，请重新选择。');
      resolvedType = inferProviderType(source);
      resolvedBaseUrl = source.baseUrl;
      encKey = source.key;
      keyHint = source.keyHint;
      envVar = source.apiKeyEnv;
    } else if (resolvedType === 'codex-cli') {
      resolvedBaseUrl = 'codex-cli://local';
    } else if (resolvedType === 'siwc') {
      resolvedBaseUrl = SIWC_RESOURCE_URL;
    } else {
      if (!VALID_API_MODES.has(apiMode)) {
        throw new Error(`不支持的 apiMode：${apiMode}，可选 auto / chat / responses。`);
      }
      if (!baseUrl || typeof baseUrl !== 'string' || !baseUrl.trim()) {
        throw new Error('请提供接口根地址（baseUrl）。');
      }
      resolvedBaseUrl = normalizeBaseUrl(baseUrl.trim());
      const parsedKey = parseApiKeyInput(apiKey, apiKeyEnv);
      if (parsedKey.kind === 'env') {
        envVar = parsedKey.envVar;
      } else if (parsedKey.kind === 'secret') {
        encKey = cryptoStore.encryptString(parsedKey.value);
        keyHint = maskSecret(parsedKey.value);
      }
    }

    const hadAny = rows.length > 0;
    const saved = [];
    const unique = new Map(normalizedModels.map((item) => [item.id, item]));

    for (const [modelId, details] of unique) {
      let row = rows.find(
        (item) =>
          item.baseUrl === resolvedBaseUrl &&
          item.model === modelId &&
          inferProviderType(item) === resolvedType,
      );
      if (!row) {
        row = {
          id: randomUUID(),
          providerType: resolvedType,
          baseUrl: resolvedBaseUrl,
          model: modelId,
          enabledInPicker: details.enabledInPicker !== undefined ? Boolean(details.enabledInPicker) : Boolean(enabledInPicker),
          createdAt: nowIso,
        };
        rows.push(row);
      }
      row.providerType = resolvedType;
      row.updatedAt = nowIso;
      if (typeof details.displayName === 'string' && details.displayName.trim()) {
        row.displayName = details.displayName.trim();
      }
      if (details.enabledInPicker !== undefined) {
        row.enabledInPicker = Boolean(details.enabledInPicker);
      }
      const reportedCtx = contextTokensOf(details.contextTokens);
      if (reportedCtx && (!row.contextTokens || details.overrideContextTokens)) {
        row.contextTokens = reportedCtx;
      }
      if (resolvedType === 'codex-cli') {
        row.apiMode = 'codex-cli';
        delete row.authType;
        delete row.key;
        delete row.keyHint;
        delete row.apiKeyEnv;
      } else if (resolvedType === 'siwc') {
        row.authType = 'siwc';
        row.apiMode = 'responses';
        delete row.key;
        delete row.keyHint;
        delete row.apiKeyEnv;
      } else {
        if (VALID_API_MODES.has(details.apiMode)) {
          row.apiMode = details.apiMode;
        } else if (!row.apiMode || apiMode !== 'auto') {
          row.apiMode = apiMode;
        }
        delete row.authType;
        if (envVar) {
          row.apiKeyEnv = envVar;
          delete row.key;
          delete row.keyHint;
        } else if (encKey) {
          row.key = encKey;
          row.keyHint = keyHint;
          delete row.apiKeyEnv;
        } else if (!connectionId && apiKey === '') {
          delete row.key;
          delete row.keyHint;
          delete row.apiKeyEnv;
        }
      }

      const efforts = normalizeReasoningEfforts(details.reasoningEfforts);
      if (efforts.length) row.reasoningEfforts = efforts;
      else if (Array.isArray(details.reasoningEfforts)) delete row.reasoningEfforts;

      saved.push(row);
    }

    if (setDefault && saved.length) {
      const targetId = saved[0].id;
      for (const row of rows) row.isDefault = row.id === targetId;
    } else if (!hadAny && saved.length) {
      saved[0].isDefault = true;
    }

    writeConnections(rows);
    return saved.map(publicRow);
  }

  function updateConnection(id, patch = {}) {
    const rows = readConnections();
    const row = rows.find((item) => item.id === id);
    if (!row) throw new Error('该连接已移除。');

    if (patch.contextTokens !== undefined) {
      const valid = contextTokensOf(patch.contextTokens);
      if (!valid) throw new Error('上下文大小需在 8K 到 10M 之间。');
      row.contextTokens = valid;
    }
    if (typeof patch.displayName === 'string') {
      row.displayName = patch.displayName.trim() || row.model;
    }
    if (typeof patch.enabledInPicker === 'boolean') {
      row.enabledInPicker = patch.enabledInPicker;
    }
    if (patch.apiMode !== undefined && inferProviderType(row) === 'openai-compat') {
      if (!VALID_API_MODES.has(patch.apiMode)) {
        throw new Error(`不支持的 apiMode：${patch.apiMode}`);
      }
      row.apiMode = patch.apiMode;
    }
    if (patch.isDefault === true) {
      for (const item of rows) item.isDefault = item.id === id;
      row.enabledInPicker = true;
    }
    if (patch.lastTest !== undefined) {
      row.lastTest = patch.lastTest;
    }
    row.updatedAt = new Date().toISOString();
    writeConnections(rows);
    return publicRow(row);
  }

  function removeConnection(id) {
    const rows = readConnections();
    const filtered = rows.filter((item) => item.id !== id);
    if (filtered.length === rows.length) throw new Error('该连接不存在或已移除。');
    if (filtered.length && !filtered.some((item) => item.isDefault)) {
      const nextDef = filtered.find((item) => item.enabledInPicker !== false) || filtered[0];
      nextDef.isDefault = true;
    }
    writeConnections(filtered);
    const settings = readSettings();
    let settingsChanged = false;
    if (settings.orchestrator?.plannerId === id) {
      settings.orchestrator.plannerId = '';
      settingsChanged = true;
    }
    if (settings.orchestrator?.executorId === id) {
      settings.orchestrator.executorId = '';
      settingsChanged = true;
    }
    if (settingsChanged) writeSettings(settings);
    return { removed: id, remaining: filtered.length };
  }

  function readSettings() {
    const data = readJsonFile(settingsFile, {});
    return data && typeof data === 'object' ? data : {};
  }

  function writeSettings(data) {
    writeJsonAtomic(settingsFile, data);
  }

  function getOrchestrator() {
    const settings = readSettings();
    const enabled = listConnections({ onlyPickerEnabled: true });
    const enabledIds = new Set(enabled.map((c) => c.id));
    const saved = settings.orchestrator || {};
    const plannerId = enabledIds.has(saved.plannerId) ? saved.plannerId : (enabled[0]?.id || '');
    const executorId = enabledIds.has(saved.executorId) ? saved.executorId : (enabled[1]?.id || enabled[0]?.id || '');
    return { plannerId, executorId };
  }

  function setOrchestrator({ plannerId, executorId } = {}) {
    const rows = readConnections();
    const validIds = new Set(rows.map((r) => r.id));
    const settings = readSettings();
    const prev = settings.orchestrator || {};
    const next = {
      plannerId: plannerId !== undefined ? (plannerId && validIds.has(plannerId) ? plannerId : '') : (prev.plannerId || ''),
      executorId: executorId !== undefined ? (executorId && validIds.has(executorId) ? executorId : '') : (prev.executorId || ''),
    };
    settings.orchestrator = next;
    writeSettings(settings);
    return getOrchestrator();
  }

  // --- Sessions ---
  function readSessions() {
    const list = readJsonFile(sessionsFile, []);
    return Array.isArray(list) ? list : [];
  }

  function writeSessions(list) {
    writeJsonAtomic(sessionsFile, list.slice(0, MAX_SESSIONS));
  }

  function listSessions() {
    return readSessions().map((s) => ({
      id: s.id,
      title: s.title,
      connectionId: s.connectionId,
      model: s.model,
      providerType: s.providerType || 'openai-compat',
      baseUrl: s.baseUrl,
      messageCount: Array.isArray(s.messages) ? s.messages.length : 0,
      updatedAt: s.updatedAt,
      createdAt: s.createdAt,
    }));
  }

  function getSession(id) {
    return readSessions().find((s) => s.id === id) || null;
  }

  function upsertSession(session) {
    const list = readSessions();
    const idx = list.findIndex((s) => s.id === session.id);
    if (idx >= 0) list.splice(idx, 1);
    list.unshift(session);
    writeSessions(list);
    return session;
  }

  function deleteSession(id) {
    const list = readSessions();
    const next = list.filter((s) => s.id !== id);
    writeSessions(next);
    return { removed: id, remaining: next.length };
  }

  // --- Sanitized diagnostics (never logs secrets, prompts, or response content) ---
  function readDiagnostics() {
    const list = readJsonFile(diagnosticsFile, []);
    return Array.isArray(list) ? list : [];
  }

  function recordDiagnostic(entry) {
    const list = readDiagnostics();
    list.unshift({
      id: randomUUID(),
      at: new Date().toISOString(),
      action: entry.action || 'chat',
      providerType: entry.providerType || 'openai-compat',
      connectionId: entry.connectionId || null,
      model: entry.model || '',
      host: entry.host || '',
      apiMode: entry.apiMode || 'auto',
      reasoningEffort: entry.reasoningEffort || null,
      ok: Boolean(entry.ok),
      durationMs: Number.isFinite(entry.durationMs) ? Math.round(entry.durationMs) : 0,
      usage: entry.usage || null,
      error: entry.error ? String(entry.error).slice(0, 300) : null,
    });
    writeJsonAtomic(diagnosticsFile, list.slice(0, MAX_DIAGNOSTICS));
  }

  function clearDiagnostics() {
    writeJsonAtomic(diagnosticsFile, []);
    return { cleared: true };
  }

  function getStatusSummary() {
    let siwcStatus = { status: 'disconnected', sharing: false };
    try {
      siwcStatus = siwc.getStatus();
    } catch (err) {
      siwcStatus = { status: 'error', sharing: false, error: err.message };
    }
    const all = readConnections();
    const pickerCount = all.filter((r) => r.enabledInPicker !== false).length;
    return {
      dataDir: rootDir,
      crypto: cryptoStore.getBackendInfo(),
      connectionCount: all.length,
      pickerCount,
      sessionCount: readSessions().length,
      siwc: siwcStatus,
    };
  }

  return {
    dataDir: rootDir,
    cryptoStore,
    siwc,
    listConnections,
    resolveConnection,
    discoverModels,
    saveConnections,
    updateConnection,
    removeConnection,
    getOrchestrator,
    setOrchestrator,
    listSessions,
    getSession,
    upsertSession,
    deleteSession,
    readDiagnostics,
    recordDiagnostic,
    clearDiagnostics,
    getStatusSummary,
  };
}

module.exports = { createLabStore, resolveDataDir, parseApiKeyInput };
