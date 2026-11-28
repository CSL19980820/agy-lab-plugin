'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const { generate } = require('../lab/provider.cjs');
const { generateResponses } = require('../lab/responses.cjs');
const { probeTools } = require('../lab/tool-probe.cjs');
const { reasoningVariants } = require('../lab/reasoning.cjs');

const MAX_FILE_BYTES = 64 * 1024;
const MAX_TOTAL_FILES_BYTES = 192 * 1024;
const SENSITIVE_BASENAME_RE = /^(?:\.env(?:\..+)?|id_rsa|id_ed25519|.*secret.*|.*credential.*|.*private.*\.pem)$/i;

function safeHost(baseUrl, providerType) {
  if (providerType === 'codex-cli') return 'codex-cli (local)';
  try {
    return new URL(baseUrl).host;
  } catch {
    return '';
  }
}

function loadFileContexts(files, cwd) {
  if (!Array.isArray(files) || !files.length) return '';
  const blocks = [];
  let totalBytes = 0;
  for (const raw of files) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd || process.cwd(), raw);
    const base = path.basename(resolved);
    if (SENSITIVE_BASENAME_RE.test(base)) {
      throw new Error(`为防止敏感凭据外发，已拦截文件：${base}`);
    }
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) throw new Error(`路径不是普通文件：${raw}`);
    const remaining = MAX_TOTAL_FILES_BYTES - totalBytes;
    if (remaining <= 0) break;
    const toRead = Math.min(stat.size, MAX_FILE_BYTES, remaining);
    const fd = fs.openSync(resolved, 'r');
    const buf = Buffer.alloc(toRead);
    try {
      fs.readSync(fd, buf, 0, toRead, 0);
    } finally {
      fs.closeSync(fd);
    }
    totalBytes += toRead;
    const truncated = stat.size > toRead ? `\n... [truncated at ${toRead}/${stat.size} bytes]` : '';
    blocks.push(`### File: ${raw}\n\`\`\`\n${buf.toString('utf8')}${truncated}\n\`\`\``);
  }
  return blocks.join('\n\n');
}

function buildGeminiRequest({ systemPrompt, history = [], userText, temperature, topP, maxOutputTokens }) {
  const contents = [];
  for (const msg of history) {
    if (msg.role === 'user' && msg.content) {
      contents.push({ role: 'user', parts: [{ text: msg.content }] });
    } else if (msg.role === 'assistant' && (msg.content || msg.reasoning)) {
      const parts = [];
      if (msg.reasoning) parts.push({ text: msg.reasoning, thought: true });
      if (msg.content) parts.push({ text: msg.content });
      contents.push({ role: 'model', parts });
    }
  }
  contents.push({ role: 'user', parts: [{ text: userText }] });

  const request = { contents };
  if (typeof systemPrompt === 'string' && systemPrompt.trim()) {
    request.systemInstruction = { parts: [{ text: systemPrompt.trim() }] };
  }
  const generationConfig = {};
  if (typeof temperature === 'number') generationConfig.temperature = temperature;
  if (typeof topP === 'number') generationConfig.topP = topP;
  if (Number.isInteger(maxOutputTokens) && maxOutputTokens > 0) {
    generationConfig.maxOutputTokens = maxOutputTokens;
  }
  if (Object.keys(generationConfig).length) request.generationConfig = generationConfig;
  return request;
}

function createLabEngine(store, { codexAdapter = null } = {}) {
  async function invokeProvider({
    connection,
    request,
    userText,
    systemPrompt,
    history,
    reasoningEffort,
    cwd,
    timeoutMs = 180000,
    signal,
    onDelta,
  }) {
    if (connection.providerType === 'codex-cli') {
      if (!codexAdapter) {
        throw new Error('Codex CLI 适配器未初始化。');
      }
      const res = await codexAdapter.chatViaCodex({
        model: connection.model,
        prompt: userText,
        systemPrompt,
        history,
        reasoningEffort,
        cwd,
        timeoutMs,
      });
      if (onDelta && res.reasoning) onDelta({ kind: 'reasoning', text: res.reasoning });
      if (onDelta && res.text) onDelta({ kind: 'text', text: res.text });
      return res;
    }

    let text = '';
    let reasoning = '';
    let finishReason = null;
    let usage = null;

    const onChunk = (chunk) => {
      if (chunk.usageMetadata) {
        usage = {
          promptTokens: chunk.usageMetadata.promptTokenCount ?? null,
          completionTokens: chunk.usageMetadata.candidatesTokenCount ?? null,
          totalTokens: chunk.usageMetadata.totalTokenCount ?? null,
          cachedTokens: chunk.usageMetadata.cachedContentTokenCount ?? 0,
        };
      }
      const candidate = chunk.candidates?.[0];
      if (!candidate) return;
      if (candidate.finishReason) finishReason = candidate.finishReason;
      for (const part of candidate.content?.parts || []) {
        if (typeof part.text !== 'string' || !part.text) continue;
        if (part.thought) {
          reasoning += part.text;
          if (onDelta) onDelta({ kind: 'reasoning', text: part.text });
        } else {
          text += part.text;
          if (onDelta) onDelta({ kind: 'text', text: part.text });
        }
      }
    };

    const opts = {
      connection,
      request,
      signal,
      onChunk,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };

    if (connection.apiMode === 'responses') {
      await generateResponses(opts);
    } else {
      await generate(opts);
    }

    return { text, reasoning, finishReason, usage };
  }

  async function testConnection(connectionId, { mode = 'chat', timeoutMs = 60000 } = {}) {
    const started = Date.now();
    const signal = AbortSignal.timeout(timeoutMs);
    const connection = await store.resolveConnection(connectionId, signal);
    const host = safeHost(connection.baseUrl, connection.providerType);
    try {
      let summary;
      let ok = true;
      let usage = null;
      if (connection.providerType === 'codex-cli') {
        if (mode === 'tools') {
          ok = true;
          summary = 'Codex CLI 原生支持完整工具调用与沙箱执行。';
        } else {
          const res = await invokeProvider({
            connection,
            userText: 'Reply with OK.',
            timeoutMs,
            signal,
          });
          usage = res.usage;
          if (!res.text.trim()) throw new Error('Codex CLI 未返回有效文本。');
          summary = `Codex CLI 连通正常：${res.text.trim().slice(0, 120)}`;
        }
      } else if (mode === 'tools') {
        const result = await probeTools(connection, signal);
        ok = Boolean(result.ok);
        summary = (ok ? '工具测试通过：' : '工具测试未通过：') + result.message;
      } else {
        const res = await invokeProvider({
          connection,
          request: buildGeminiRequest({ userText: 'Reply with OK.' }),
          userText: 'Reply with OK.',
          timeoutMs,
          signal,
        });
        usage = res.usage;
        if (!res.text.trim()) throw new Error('服务未返回有效文本。');
        summary = `连通正常：${res.text.trim().slice(0, 160)}`;
      }

      const durationMs = Date.now() - started;
      const testMeta = {
        mode,
        ok,
        message: summary,
        durationMs,
        testedAt: new Date().toISOString(),
      };
      store.updateConnection(connection.id, { lastTest: testMeta });
      store.recordDiagnostic({
        action: mode === 'tools' ? 'test-tools' : 'test-chat',
        providerType: connection.providerType,
        connectionId: connection.id,
        model: connection.model,
        host,
        apiMode: connection.apiMode,
        ok,
        durationMs,
        usage,
        error: ok ? null : summary,
      });
      return {
        ok,
        connectionId: connection.id,
        providerType: connection.providerType,
        model: connection.model,
        mode,
        message: summary,
        durationMs,
        usage,
      };
    } catch (err) {
      const durationMs = Date.now() - started;
      const testMeta = {
        mode,
        ok: false,
        message: err.message,
        durationMs,
        testedAt: new Date().toISOString(),
      };
      try {
        store.updateConnection(connection.id, { lastTest: testMeta });
      } catch { /* ignore */ }
      store.recordDiagnostic({
        action: mode === 'tools' ? 'test-tools' : 'test-chat',
        providerType: connection.providerType,
        connectionId: connection.id,
        model: connection.model,
        host,
        apiMode: connection.apiMode,
        ok: false,
        durationMs,
        error: err.message,
      });
      throw err;
    }
  }

  async function chat({
    prompt,
    connectionId,
    sessionId,
    systemPrompt,
    reasoningEffort,
    temperature,
    topP,
    maxOutputTokens,
    files,
    cwd,
    title,
    ephemeral = false,
    timeoutMs = 180000,
    onDelta,
  }) {
    if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
      throw new Error('prompt 不能为空。');
    }

    const started = Date.now();
    const signal = AbortSignal.timeout(timeoutMs);
    let existingSession = sessionId ? store.getSession(sessionId) : null;
    if (sessionId && !existingSession && !ephemeral) {
      throw new Error(`未找到会话：${sessionId}`);
    }

    const targetConnectionId = connectionId || existingSession?.connectionId;
    const connection = await store.resolveConnection(targetConnectionId, signal);
    const host = safeHost(connection.baseUrl, connection.providerType);

    const fileBlock = loadFileContexts(files, cwd);
    const userText = fileBlock ? `${prompt.trim()}\n\n---\n${fileBlock}` : prompt.trim();
    const effectiveSystem = systemPrompt !== undefined ? systemPrompt : existingSession?.systemPrompt || '';
    const history = existingSession?.messages || [];
    const request = buildGeminiRequest({
      systemPrompt: effectiveSystem,
      history,
      userText,
      temperature,
      topP,
      maxOutputTokens,
    });

    try {
      const result = await invokeProvider({
        connection,
        request,
        userText,
        systemPrompt: effectiveSystem,
        history,
        reasoningEffort,
        cwd,
        timeoutMs,
        signal,
        onDelta,
      });
      const durationMs = Date.now() - started;
      const nowIso = new Date().toISOString();

      let savedSessionId = existingSession?.id || null;
      if (!ephemeral) {
        savedSessionId = savedSessionId || randomUUID();
        const messages = [
          ...history,
          { role: 'user', content: prompt.trim(), files: Array.isArray(files) && files.length ? files : undefined, at: nowIso },
          {
            role: 'assistant',
            content: result.text,
            reasoning: result.reasoning || undefined,
            model: connection.model,
            providerType: connection.providerType,
            durationMs,
            usage: result.usage || undefined,
            at: nowIso,
          },
        ];
        store.upsertSession({
          id: savedSessionId,
          title: existingSession?.title || title || prompt.trim().slice(0, 48),
          connectionId: connection.id,
          providerType: connection.providerType,
          model: connection.model,
          baseUrl: connection.baseUrl,
          systemPrompt: effectiveSystem || undefined,
          messages,
          createdAt: existingSession?.createdAt || nowIso,
          updatedAt: nowIso,
        });
      }

      store.recordDiagnostic({
        action: 'chat',
        providerType: connection.providerType,
        connectionId: connection.id,
        model: connection.model,
        host,
        apiMode: connection.apiMode,
        reasoningEffort: reasoningEffort || null,
        ok: true,
        durationMs,
        usage: result.usage,
      });

      return {
        sessionId: savedSessionId,
        connectionId: connection.id,
        providerType: connection.providerType,
        model: connection.model,
        displayName: connection.displayName,
        baseUrl: connection.baseUrl,
        reasoningEffort: reasoningEffort || null,
        text: result.text,
        reasoning: result.reasoning || '',
        finishReason: result.finishReason,
        usage: result.usage,
        durationMs,
      };
    } catch (err) {
      store.recordDiagnostic({
        action: 'chat',
        providerType: connection.providerType,
        connectionId: connection.id,
        model: connection.model,
        host,
        apiMode: connection.apiMode,
        reasoningEffort: reasoningEffort || null,
        ok: false,
        durationMs: Date.now() - started,
        error: err.message,
      });
      throw err;
    }
  }

  async function compare({
    prompt,
    connectionIds,
    systemPrompt,
    reasoningEffort,
    temperature,
    maxOutputTokens,
    files,
    cwd,
    timeoutMs = 180000,
  }) {
    if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
      throw new Error('prompt 不能为空。');
    }
    const pickerList = store.listConnections({ onlyPickerEnabled: true });
    const all = pickerList.length >= 2 ? pickerList : store.listConnections();
    const targets = Array.isArray(connectionIds) && connectionIds.length
      ? connectionIds.slice(0, 4)
      : all.slice(0, 4).map((c) => c.id);

    if (targets.length < 2) {
      throw new Error('多模型对比至少需要 2 个已启用的模型连接。');
    }

    const fileBlock = loadFileContexts(files, cwd);
    const userText = fileBlock ? `${prompt.trim()}\n\n---\n${fileBlock}` : prompt.trim();
    const request = buildGeminiRequest({
      systemPrompt,
      userText,
      temperature,
      maxOutputTokens,
    });

    const settled = await Promise.all(
      targets.map(async (id) => {
        const started = Date.now();
        const signal = AbortSignal.timeout(timeoutMs);
        let connection;
        try {
          connection = await store.resolveConnection(id, signal);
          const result = await invokeProvider({
            connection,
            request,
            userText,
            systemPrompt,
            reasoningEffort,
            cwd,
            timeoutMs,
            signal,
          });
          const durationMs = Date.now() - started;
          store.recordDiagnostic({
            action: 'compare',
            providerType: connection.providerType,
            connectionId: connection.id,
            model: connection.model,
            host: safeHost(connection.baseUrl, connection.providerType),
            apiMode: connection.apiMode,
            reasoningEffort: reasoningEffort || null,
            ok: true,
            durationMs,
            usage: result.usage,
          });
          return {
            ok: true,
            connectionId: connection.id,
            providerType: connection.providerType,
            model: connection.model,
            displayName: connection.displayName,
            baseUrl: connection.baseUrl,
            text: result.text,
            reasoning: result.reasoning || '',
            finishReason: result.finishReason,
            usage: result.usage,
            durationMs,
          };
        } catch (err) {
          const durationMs = Date.now() - started;
          store.recordDiagnostic({
            action: 'compare',
            providerType: connection?.providerType || 'openai-compat',
            connectionId: connection?.id || id,
            model: connection?.model || id,
            host: connection ? safeHost(connection.baseUrl, connection.providerType) : '',
            apiMode: connection?.apiMode || 'auto',
            reasoningEffort: reasoningEffort || null,
            ok: false,
            durationMs,
            error: err.message,
          });
          return {
            ok: false,
            connectionId: connection?.id || id,
            providerType: connection?.providerType || 'openai-compat',
            model: connection?.model || id,
            displayName: connection?.displayName || id,
            error: err.message,
            durationMs,
          };
        }
      }),
    );

    return {
      prompt: prompt.trim(),
      comparedCount: settled.length,
      results: settled,
    };
  }

  function listVariants(connection) {
    return reasoningVariants(connection);
  }

  return {
    testConnection,
    chat,
    compare,
    listVariants,
  };
}

module.exports = { createLabEngine, loadFileContexts, buildGeminiRequest };
