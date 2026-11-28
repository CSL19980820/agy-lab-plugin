import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);

const { createCryptoStore, maskSecret } = require("../plugin/crypto-store.cjs");
const { createLabStore } = require("../plugin/store.cjs");
const { createLabEngine } = require("../plugin/engine.cjs");
const { compareSemver, checkForUpdates, parseRepoSlug } = require("../plugin/version.cjs");
const { createCodexAdapter } = await import("../plugin/codex-adapter.mjs");
const { TOOLS, WORKBENCH_URI, createToolHandler, createRpcDispatcher } = await import("../plugin/mcp-server.mjs");
const { evaluatePreInvocation } = await import("../hooks/pre_invocation.mjs");

function makeTempDir(prefix = "agy-lab-plugin-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startMockOpenAiServer() {
  const seenRequests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const body = bodyText ? JSON.parse(bodyText) : null;
    seenRequests.push({ method: req.method, url: req.url, auth: req.headers.authorization || "", body });

    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        data: [
          { id: "mock-chat-v1", context_length: 128000 },
          { id: "mock-reasoner", context_window: 256000, reasoning_efforts: ["low", "high"] },
        ],
      }));
      return;
    }

    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      const lastMsg = body.messages[body.messages.length - 1];

      if (body.tool_choice === "required" && body.tools?.length) {
        const fnName = body.tools[0].function.name;
        res.write(`data: ${JSON.stringify({
          choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_probe_1", function: { name: fnName, arguments: "{}" } }] } }],
        })}\n\n`);
        res.write(`data: ${JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (lastMsg?.role === "tool") {
        const parsed = JSON.parse(lastMsg.content);
        res.write(`data: ${JSON.stringify({
          choices: [{ index: 0, delta: { content: `Result is ${parsed.content}` } }],
        })}\n\n`);
        res.write(`data: ${JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      const reply = `[${body.model}] reply to ${typeof lastMsg.content === "string" ? lastMsg.content.slice(0, 40) : "msg"} (msgs=${body.messages.length})`;
      res.write(`data: ${JSON.stringify({
        choices: [{ index: 0, delta: { reasoning_content: "step-by-step check" } }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        choices: [{ index: 0, delta: { content: reply } }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
      })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Not found" } }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    seenRequests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function createMockCodexAdapter() {
  const calls = [];
  const adapter = createCodexAdapter({
    request: async (method, reqPath, body) => {
      calls.push({ method, reqPath, body });
      if (method === "GET" && reqPath === "/health") return { ok: true, codexReady: true };
      if (method === "GET" && reqPath === "/api/models") {
        return {
          models: [
            { id: "gpt-5.4-codex", displayName: "GPT-5.4 Codex", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] },
          ],
        };
      }
      if (method === "GET" && reqPath.startsWith("/api/threads")) return { threads: [] };
      if (method === "GET" && reqPath.startsWith("/api/poll")) return { cursor: 1, pendingApprovals: [] };
      if (method === "POST" && reqPath === "/api/threads") return { threadId: "thr_mock_1" };
      if (method === "POST" && reqPath.endsWith("/turns")) {
        return {
          threadId: "thr_mock_1",
          summary: {
            status: "completed",
            text: `[codex-cli:${body.model || "default"}] answered ${body.prompt.slice(0, 30)}`,
            reasoning: "codex reasoning trace",
            tokenUsage: { inputTokens: 10, outputTokens: 15, totalTokens: 25 },
          },
        };
      }
      if (method === "POST" && reqPath.endsWith("/review")) {
        return { threadId: "thr_mock_1", summary: { status: "completed", text: "No critical issues found." } };
      }
      throw new Error(`Unexpected mock daemon call: ${method} ${reqPath}`);
    },
  });
  return { adapter, calls };
}

test("crypto-store encrypts and decrypts with AES-256-GCM fallback and masks secrets", () => {
  const dir = makeTempDir();
  try {
    const cryptoStore = createCryptoStore({ dataDir: dir, preferDpapi: false });
    const enc = cryptoStore.encryptString("sk-super-secret-value-9876");
    assert.ok(enc.startsWith("aes256gcm:v1:"));
    assert.equal(cryptoStore.decryptString(enc), "sk-super-secret-value-9876");
    assert.equal(maskSecret("sk-super-secret-value-9876"), "sk-s••••9876");
    assert.equal(cryptoStore.getBackendInfo().backend, "aes-256-gcm");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("crypto-store supports Windows DPAPI on win32", { skip: process.platform !== "win32" }, () => {
  const dir = makeTempDir();
  try {
    const cryptoStore = createCryptoStore({ dataDir: dir, preferDpapi: true });
    const info = cryptoStore.getBackendInfo();
    assert.equal(info.backend, "windows-dpapi");
    const enc = cryptoStore.encryptString("sk-win-dpapi-test-123456");
    assert.ok(enc.startsWith("dpapi:v1:"));
    const cryptoStore2 = createCryptoStore({ dataDir: dir, preferDpapi: true });
    assert.equal(cryptoStore2.decryptString(enc), "sk-win-dpapi-test-123456");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("unified 3-engine store, picker switch, Codex CLI sync + cross-engine compare, and sensitive file guard", async () => {
  const dir = makeTempDir();
  const mock = await startMockOpenAiServer();
  const { adapter: mockCodex } = createMockCodexAdapter();
  process.env.AGY_LAB_TEST_ENV_KEY = "sk-from-env-xyz";
  try {
    const store = createLabStore({ dataDir: dir, preferDpapi: false });
    const engine = createLabEngine(store, { codexAdapter: mockCodex });

    // 1. Sync Codex CLI models (Path 1: no login)
    const synced = await mockCodex.syncModelsToStore(store, { enabledInPicker: true });
    assert.equal(synced.savedCount, 1);
    assert.equal(synced.saved[0].providerType, "codex-cli");
    assert.equal(synced.saved[0].enabledInPicker, true);

    // 2. Discover & save OpenAI-compatible models
    const discovered = await store.discoverModels({ baseUrl: mock.baseUrl, apiKey: "sk-live-secret-1111" });
    const savedApi = store.saveConnections({
      baseUrl: mock.baseUrl,
      apiKey: "sk-live-secret-1111",
      models: [discovered[0]],
    });
    assert.equal(savedApi[0].providerType, "openai-compat");
    assert.ok(!JSON.stringify(savedApi).includes("sk-live-secret-1111"));

    // 3. Toggle enabledInPicker switch
    const hidden = store.updateConnection(savedApi[0].id, { enabledInPicker: false });
    assert.equal(hidden.enabledInPicker, false);
    assert.equal(store.listConnections({ onlyPickerEnabled: true }).length, 1);
    store.updateConnection(savedApi[0].id, { enabledInPicker: true });
    assert.equal(store.listConnections({ onlyPickerEnabled: true }).length, 2);

    // 4. Test both Codex CLI and OpenAI-compat
    const cxTest = await engine.testConnection(synced.saved[0].id, { mode: "chat" });
    assert.equal(cxTest.ok, true);
    assert.equal(cxTest.providerType, "codex-cli");

    const apiToolProbe = await engine.testConnection(savedApi[0].id, { mode: "tools" });
    assert.equal(apiToolProbe.ok, true);

    // 5. Cross-engine parallel compare: Codex CLI vs OpenAI-compat!
    const cmp = await engine.compare({
      prompt: "Compare event sourcing vs CRUD",
      connectionIds: [synced.saved[0].id, savedApi[0].id],
    });
    assert.equal(cmp.comparedCount, 2);
    assert.equal(cmp.results.every((r) => r.ok), true);
    assert.ok(cmp.results[0].text.includes("[codex-cli:gpt-5.4-codex]"));
    assert.ok(cmp.results[1].text.includes("[mock-chat-v1]"));

    // 6. Sensitive file guard blocks .env
    const fakeEnv = path.join(dir, ".env");
    fs.writeFileSync(fakeEnv, "SECRET=123");
    await assert.rejects(
      () => engine.chat({ prompt: "inspect", files: [fakeEnv], ephemeral: true }),
      /已拦截文件：\.env/,
    );
  } finally {
    delete process.env.AGY_LAB_TEST_ENV_KEY;
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP App protocol serves workbench resource, global+aux_pane entrypoints, and version checks", async () => {
  const dir = makeTempDir();
  const { adapter: mockCodex } = createMockCodexAdapter();
  try {
    const callTool = createToolHandler({ dataDir: dir, preferDpapi: false, codexAdapter: mockCodex });
    const dispatch = createRpcDispatcher(callTool);

    const initRes = await dispatch({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
    assert.equal(initRes.result.serverInfo.name, "agy-lab-mcp-server");
    assert.ok(initRes.result.capabilities.resources);

    const listToolsRes = await dispatch({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const openTool = listToolsRes.result.tools.find((t) => t.name === "agylab_open_workbench");
    assert.equal(openTool._meta.ui.resourceUri, WORKBENCH_URI);
    assert.deepEqual(
      openTool._meta["com.google.antigravity/ui"].entrypoints.map((e) => e.type),
      ["global", "aux_pane"],
    );

    const resList = await dispatch({ jsonrpc: "2.0", id: 3, method: "resources/list" });
    assert.equal(resList.result.resources[0].uri, WORKBENCH_URI);
    assert.equal(resList.result.resources[0].mimeType, "text/html;profile=mcp-app");

    const resRead = await dispatch({ jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri: WORKBENCH_URI } });
    assert.ok(resRead.result.contents[0].text.includes("AGY Lab"));
    assert.ok(resRead.result.contents[0].text.length > 5000);

    const openCall = await dispatch({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "agylab_open_workbench", arguments: {} },
    });
    assert.ok(openCall.result.structuredContent.version.version);
    assert.equal(openCall.result.structuredContent.initialTab, "models");
    assert.ok(openCall.result.structuredContent.orchestrator !== undefined);

    // Sync Codex model, toggle enabledInPicker off & back on, and set orchestrator
    const syncCall = await dispatch({
      jsonrpc: "2.0",
      id: 51,
      method: "tools/call",
      params: { name: "agylab_codex_sync", arguments: { enabledInPicker: true } },
    });
    const cid = syncCall.result.structuredContent.saved[0].id;
    const disableCall = await dispatch({
      jsonrpc: "2.0",
      id: 52,
      method: "tools/call",
      params: { name: "agylab_update_connection", arguments: { connectionId: cid, enabledInPicker: false } },
    });
    assert.equal(disableCall.result.structuredContent.updated.enabledInPicker, false);
    const enableCall = await dispatch({
      jsonrpc: "2.0",
      id: 53,
      method: "tools/call",
      params: { name: "agylab_update_connection", arguments: { connectionId: cid, enabledInPicker: true } },
    });
    assert.equal(enableCall.result.structuredContent.updated.enabledInPicker, true);
    const orchCall = await dispatch({
      jsonrpc: "2.0",
      id: 54,
      method: "tools/call",
      params: { name: "agylab_set_orchestrator", arguments: { plannerId: cid, executorId: cid } },
    });
    assert.equal(orchCall.result.structuredContent.orchestrator.plannerId, cid);

    const reviewCall = await dispatch({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "agylab_codex_review", arguments: { target: "uncommitted" } },
    });
    assert.equal(reviewCall.result.structuredContent.summary.status, "completed");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("version comparator and GitHub release checker detect newer SemVer releases", async () => {
  assert.equal(compareSemver("0.4.0", "0.3.0"), 1);
  assert.equal(compareSemver("0.3.0", "0.3.0"), 0);
  assert.equal(compareSemver("0.3.0-beta.1", "0.3.0"), -1);
  assert.equal(parseRepoSlug("https://github.com/my-org/agy-lab.git"), "my-org/agy-lab");

  const mockFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      tag_name: "v0.4.0",
      name: "AGY Lab v0.4.0",
      html_url: "https://github.com/my-org/agy-lab/releases/tag/v0.4.0",
      published_at: "2026-12-01T00:00:00Z",
      body: "New features",
    }),
  });
  const res = await checkForUpdates({
    repoSlug: "my-org/agy-lab",
    currentVersion: "0.3.0",
    fetchImpl: mockFetch,
  });
  assert.equal(res.ok, true);
  assert.equal(res.updateAvailable, true);
  assert.equal(res.latestVersion, "0.4.0");
});

test("PreInvocation hook routes @agy-lab and stays silent otherwise", () => {
  const matched = evaluatePreInvocation({ invocationNum: 1, lastUserInput: "@agy-lab 打开设置面板", cwd: "E:/repo" });
  assert.equal(matched.injectSteps.length, 1);
  assert.ok(matched.injectSteps[0].systemMessage.systemMessage.includes("agylab_open_workbench"));
  assert.deepEqual(evaluatePreInvocation({ invocationNum: 1, lastUserInput: "普通编码任务" }), {});
});

test("plugin manifest, mcp_config, hooks, and headless relay sidecar conform to Antigravity contract", () => {
  const allowedPluginFields = new Set([
    "name", "displayName", "version", "description", "logo",
    "author", "homepage", "repository", "suggestedPrompts", "disabled",
  ]);
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "plugin.json"), "utf8"));
  assert.equal(manifest.name, "agy-lab");
  assert.equal(manifest.version, "0.3.1");
  for (const key of Object.keys(manifest)) {
    assert.ok(allowedPluginFields.has(key), `Unexpected plugin.json field: ${key}`);
  }
  const relay = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "sidecars/relay/sidecar.json"), "utf8"));
  assert.equal(relay.has_web_ui, false);
  // Regression check: click handler must only bind button[data-action] so checkbox switches never get destroyed pre-change
  const uiSrc = fs.readFileSync(path.join(REPO_ROOT, "ui/src/main.js"), "utf8");
  assert.ok(uiSrc.includes('closest("button[data-action]")'));
  assert.ok(uiSrc.includes('data-change="toggle-picker"'));
});
