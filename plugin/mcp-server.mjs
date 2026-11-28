import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createCodexAdapter } from "./codex-adapter.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { createLabStore } = require("./store.cjs");
const { createLabEngine } = require("./engine.cjs");
const { getVersionInfo, checkForUpdates } = require("./version.cjs");

const VERSION_INFO = getVersionInfo();

const SERVER_INFO = {
  name: "agy-lab-mcp-server",
  version: VERSION_INFO.version,
};

const SUPPORTED_PROTOCOL_VERSION = "2024-11-05";
export const WORKBENCH_URI = "ui://agy-lab/workbench.html";
const DEFAULT_WORKBENCH_HTML = path.join(__dirname, "dist", "workbench.html");

const APP_ONLY_META = { ui: { visibility: ["app"] } };
const WORKBENCH_META = {
  ui: { resourceUri: WORKBENCH_URI },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "global", title: "AGY Lab" },
      { type: "aux_pane", title: "AGY Lab" },
    ],
  },
};

export const TOOLS = [
  {
    name: "agylab_open_workbench",
    title: "AGY Lab",
    description:
      "Open the AGY Lab Settings-style workbench UI (full-page from the left sidebar or in the side pane) to manage Codex CLI models, Sign in with ChatGPT (SIWC), OpenAI-compatible endpoints, model picker switches, live Codex threads, multi-model comparison, and version updates.",
    _meta: WORKBENCH_META,
    inputSchema: {
      type: "object",
      properties: {
        tab: {
          type: "string",
          enum: ["models", "codex", "playground", "updates"],
          description: "Optional initial tab to display ('models' by default).",
        },
      },
    },
  },
  {
    name: "agylab_list_connections",
    description:
      "List configured AGY Lab models across all three backends (codex-cli, Sign in with ChatGPT siwc, and openai-compat), including each model's enabledInPicker switch, default status, encryption backend, and version info.",
    inputSchema: {
      type: "object",
      properties: {
        onlyPickerEnabled: {
          type: "boolean",
          description: "If true, return only models enabled in the AGY Lab model picker.",
        },
        providerType: {
          type: "string",
          enum: ["codex-cli", "siwc", "openai-compat"],
          description: "Optional filter by provider engine.",
        },
      },
    },
  },
  {
    name: "agylab_discover_models",
    description:
      "Discover available model IDs from an OpenAI-compatible /models endpoint or a signed-in ChatGPT SIWC account.",
    inputSchema: {
      type: "object",
      properties: {
        baseUrl: {
          type: "string",
          description: "OpenAI-compatible base URL (HTTPS or loopback HTTP).",
        },
        apiKey: {
          type: "string",
          description: "Optional API key or env:VAR_NAME reference.",
        },
        apiKeyEnv: {
          type: "string",
          description: "Optional environment variable name holding the API key.",
        },
        connectionId: {
          type: "string",
          description: "Optional existing connection ID whose credentials should be reused.",
        },
        authType: {
          type: "string",
          enum: ["siwc"],
          description: "Set 'siwc' to discover models from Sign in with ChatGPT subscription.",
        },
      },
    },
  },
  {
    name: "agylab_save_connections",
    description:
      "Add or update one or more models in AGY Lab (supports openai-compat API key/local, Sign in with ChatGPT siwc, or codex-cli) with enabledInPicker and default flags.",
    inputSchema: {
      type: "object",
      properties: {
        providerType: {
          type: "string",
          enum: ["openai-compat", "siwc", "codex-cli"],
          description: "Backend engine type (defaults to 'openai-compat', or 'siwc' if authType='siwc').",
        },
        baseUrl: { type: "string", description: "OpenAI-compatible API base URL." },
        apiKey: { type: "string", description: "Optional API key or 'env:VAR_NAME'." },
        apiKeyEnv: { type: "string", description: "Optional environment variable name." },
        connectionId: { type: "string", description: "Optional existing connection ID to reuse credentials." },
        authType: { type: "string", enum: ["siwc"] },
        apiMode: { type: "string", enum: ["auto", "chat", "responses"] },
        enabledInPicker: {
          type: "boolean",
          description: "Whether the saved models are included in the AGY Lab model picker (default: true).",
        },
        setDefault: { type: "boolean", description: "Set the first saved model as default." },
        models: {
          type: "array",
          items: {
            oneOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  id: { type: "string" },
                  displayName: { type: "string" },
                  contextTokens: { type: "integer" },
                  reasoningEfforts: { type: "array", items: { type: "string" } },
                  apiMode: { type: "string", enum: ["auto", "chat", "responses"] },
                  enabledInPicker: { type: "boolean" },
                },
                required: ["id"],
              },
            ],
          },
        },
      },
      required: ["models"],
    },
  },
  {
    name: "agylab_update_connection",
    description:
      "Update a saved AGY Lab model's enabledInPicker switch, isDefault flag, displayName, contextTokens (8K-10M), or apiMode.",
    inputSchema: {
      type: "object",
      properties: {
        connectionId: { type: "string", description: "Target connection ID." },
        enabledInPicker: { type: "boolean", description: "Toggle whether this model appears in AGY Lab's model picker." },
        isDefault: { type: "boolean", description: "Set true to make this the default model." },
        displayName: { type: "string" },
        contextTokens: { type: "integer" },
        apiMode: { type: "string", enum: ["auto", "chat", "responses"] },
      },
      required: ["connectionId"],
    },
  },
  {
    name: "agylab_remove_connection",
    description: "Remove a saved model connection from AGY Lab.",
    inputSchema: {
      type: "object",
      properties: {
        connectionId: { type: "string" },
      },
      required: ["connectionId"],
    },
  },
  {
    name: "agylab_test_connection",
    description:
      "Test connectivity ('chat') or tool-calling compatibility ('tools') for any saved AGY Lab model (Codex CLI, ChatGPT SIWC, or OpenAI-compatible).",
    inputSchema: {
      type: "object",
      properties: {
        connectionId: { type: "string" },
        mode: { type: "string", enum: ["chat", "tools"] },
        timeoutMs: { type: "integer" },
      },
    },
  },
  {
    name: "agylab_chat",
    description:
      "Send a prompt (or continue a multi-turn session) to any configured AGY Lab model — transparently dispatching to Codex CLI (no-login local), Sign in with ChatGPT (OpenAI Responses API), or OpenAI-compatible endpoints.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        connectionId: { type: "string", description: "Connection ID, displayName, or model ID." },
        sessionId: { type: "string" },
        systemPrompt: { type: "string" },
        reasoningEffort: {
          type: "string",
          enum: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
        },
        temperature: { type: "number" },
        topP: { type: "number" },
        maxOutputTokens: { type: "integer" },
        files: { type: "array", items: { type: "string" } },
        cwd: { type: "string" },
        title: { type: "string" },
        ephemeral: { type: "boolean" },
        timeoutMs: { type: "integer" },
      },
      required: ["prompt"],
    },
  },
  {
    name: "agylab_compare",
    description:
      "Compare 2 to 4 enabled AGY Lab models in parallel on the same prompt (can mix Codex CLI, ChatGPT SIWC, and OpenAI-compatible models side by side).",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        connectionIds: { type: "array", items: { type: "string" } },
        systemPrompt: { type: "string" },
        reasoningEffort: {
          type: "string",
          enum: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
        },
        temperature: { type: "number" },
        maxOutputTokens: { type: "integer" },
        files: { type: "array", items: { type: "string" } },
        cwd: { type: "string" },
        timeoutMs: { type: "integer" },
      },
      required: ["prompt"],
    },
  },
  {
    name: "agylab_sessions",
    description:
      "Inspect or manage saved AGY Lab chat sessions and sanitized diagnostics ('list', 'get', 'delete', 'diagnostics', 'clear_diagnostics').",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "get", "delete", "diagnostics", "clear_diagnostics"],
        },
        sessionId: { type: "string" },
        limit: { type: "integer" },
      },
    },
  },
  {
    name: "agylab_siwc_auth",
    description:
      "Manage OpenAI official 'Sign in with ChatGPT' (SIWC, chatgpt.tokens.use.direct) subscription login: check status, start browser OAuth sign-in, cancel pending sign-in, or sign out.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "signin", "cancel", "signout"],
          description: "Default 'status'.",
        },
        reconsent: { type: "boolean", description: "Force fresh OAuth consent when action='signin'." },
      },
    },
  },
  {
    name: "agylab_codex_sync",
    description:
      "Probe local Codex CLI and sync its available models into AGY Lab's unified model pool (no extra login required; reuses local codex CLI & ~/.codex/config.toml).",
    inputSchema: {
      type: "object",
      properties: {
        modelIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional subset of Codex model IDs to sync (omit to sync all discovered Codex models).",
        },
        enabledInPicker: {
          type: "boolean",
          description: "Whether synced Codex models should be enabled in the model picker (default: true).",
        },
        setDefault: { type: "boolean" },
      },
    },
  },
  {
    name: "agylab_codex_run",
    description:
      "Run a full engineering coding, debugging, or investigation task in local Codex CLI (with sandbox, file edits, command execution, and automatic gitAudit). Absorbs codex_run.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        specFile: { type: "string" },
        threadId: { type: "string" },
        title: { type: "string" },
        cwd: { type: "string" },
        model: { type: "string" },
        effort: { type: "string" },
        sandbox: { type: "string", enum: ["read-only", "workspace-write", "danger-full-access"] },
        approvalPolicy: { type: "string", enum: ["never", "on-request", "untrusted"] },
        writableRoots: { type: "array", items: { type: "string" } },
        networkAccess: { type: "boolean" },
        images: { type: "array", items: { type: "string" } },
        mentions: { type: "array", items: { type: "string" } },
        developerInstructions: { type: "string" },
        outputSchema: { type: "object" },
        ephemeral: { type: "boolean" },
        wait: { type: "boolean" },
        timeoutMs: { type: "number" },
        conversationId: { type: "string" },
        autoRelay: { type: "boolean" },
      },
    },
  },
  {
    name: "agylab_codex_review",
    description:
      "Run a structured Codex CLI code review (uncommitted changes, base branch, commit SHA, or custom instructions) with read-only sandbox by default.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", enum: ["uncommitted", "branch", "commit", "custom"] },
        baseBranch: { type: "string" },
        commit: { type: "string" },
        commitTitle: { type: "string" },
        instructions: { type: "string" },
        threadId: { type: "string" },
        cwd: { type: "string" },
        model: { type: "string" },
        effort: { type: "string" },
        wait: { type: "boolean" },
        timeoutMs: { type: "number" },
        conversationId: { type: "string" },
        autoRelay: { type: "boolean" },
      },
    },
  },
  {
    name: "agylab_codex_steer",
    description: "Send follow-up steering input to an active or idle Codex CLI thread.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string" },
        prompt: { type: "string" },
        images: { type: "array", items: { type: "string" } },
        mentions: { type: "array", items: { type: "string" } },
        wait: { type: "boolean" },
        timeoutMs: { type: "number" },
      },
      required: ["threadId", "prompt"],
    },
  },
  {
    name: "agylab_codex_interrupt",
    description: "Interrupt the active turn on a Codex CLI thread.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string" },
        turnId: { type: "string" },
      },
      required: ["threadId"],
    },
  },
  {
    name: "agylab_codex_status",
    description:
      "Inspect state, turn summary, gitAudit, plan, diff, and pending approvals for a Codex CLI thread.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string" },
        includeItems: { type: "boolean" },
        includeDiff: { type: "boolean" },
        turnLimit: { type: "number" },
      },
      required: ["threadId"],
    },
  },
  {
    name: "agylab_codex_approve",
    description: "Approve, decline, or answer a pending Codex CLI approval or user-input request.",
    inputSchema: {
      type: "object",
      properties: {
        requestId: { type: "string" },
        decision: { type: "string", enum: ["accept", "acceptForSession", "decline", "cancel"] },
        answers: { type: "object" },
      },
      required: ["requestId"],
    },
  },
  {
    name: "agylab_codex_threads",
    description: "List Codex CLI threads (with optional history and available models).",
    inputSchema: {
      type: "object",
      properties: {
        history: { type: "boolean" },
        includeModels: { type: "boolean" },
        cwd: { type: "string" },
        search: { type: "string" },
        limit: { type: "number" },
        archived: { type: "boolean" },
      },
    },
  },
  {
    name: "agylab_codex_manage",
    description: "Fork, rename, compact, archive, or unarchive a Codex CLI thread.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string" },
        action: { type: "string", enum: ["fork", "rename", "compact", "archive", "unarchive"] },
        title: { type: "string" },
        cwd: { type: "string" },
        model: { type: "string" },
        sandbox: { type: "string", enum: ["read-only", "workspace-write", "danger-full-access"] },
        developerInstructions: { type: "string" },
      },
      required: ["threadId", "action"],
    },
  },
  {
    name: "agylab_set_orchestrator",
    description:
      "Configure AGY Lab's internal planner and executor models (chosen from enabled AGY Lab models).",
    inputSchema: {
      type: "object",
      properties: {
        plannerId: { type: "string", description: "Connection ID for planning/design role." },
        executorId: { type: "string", description: "Connection ID for execution role." },
      },
    },
  },
  {
    name: "agylab_check_update",
    description: "Check GitHub releases for a newer version of the AGY Lab plugin.",
    inputSchema: {
      type: "object",
      properties: {
        repoSlug: { type: "string", description: "Optional GitHub owner/repo override." },
      },
    },
  },
  // App-only UI tools (hidden from model, callable by MCP App UI via app.callServerTool)
  {
    name: "agylab_ui_snapshot",
    description: "Fetch compact workbench snapshot for the AGY Lab MCP App UI.",
    _meta: APP_ONLY_META,
    inputSchema: {
      type: "object",
      properties: {
        startCodexDaemon: { type: "boolean" },
        activeCodexThreadId: { type: "string" },
      },
    },
  },
  {
    name: "agylab_ui_codex_poll",
    description: "Poll live Codex thread state and pending approvals for the AGY Lab MCP App UI.",
    _meta: APP_ONLY_META,
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string" },
        cursor: { type: "integer" },
        waitMs: { type: "integer" },
      },
    },
  },
];

export function readWorkbenchHtml() {
  const htmlPath = process.env.AGY_LAB_APP_HTML || DEFAULT_WORKBENCH_HTML;
  if (!fs.existsSync(htmlPath)) {
    throw new Error(`Workbench HTML bundle missing: ${htmlPath}. Run 'npm run build:ui'.`);
  }
  return fs.readFileSync(htmlPath, "utf8");
}

export function createToolHandler(options = {}) {
  const store = createLabStore(options);
  const codexAdapter = options.codexAdapter || createCodexAdapter();
  const engine = createLabEngine(store, { codexAdapter });
  let pendingSignIn = null;

  async function buildSnapshot({ startCodexDaemon = false, activeCodexThreadId = null } = {}) {
    const [codexStatus] = await Promise.all([
      codexAdapter.getStatus({ startDaemon: Boolean(startCodexDaemon) }).catch((err) => ({
        available: false,
        daemonRunning: false,
        error: err.message,
        models: [],
        threads: [],
        pendingApprovals: [],
      })),
    ]);

    let activeCodexThread = null;
    if (activeCodexThreadId && codexStatus.daemonRunning) {
      activeCodexThread = await codexAdapter
        .codexStatus({ threadId: activeCodexThreadId, includeItems: true, includeDiff: true })
        .catch(() => null);
    }

    return {
      version: getVersionInfo(),
      status: store.getStatusSummary(),
      connections: store.listConnections(),
      orchestrator: store.getOrchestrator(),
      sessions: store.listSessions(),
      diagnostics: store.readDiagnostics().slice(0, 60),
      codex: codexStatus,
      activeCodexThread,
    };
  }

  return async function callTool(name, args = {}) {
    switch (name) {
      case "agylab_open_workbench": {
        const snapshot = await buildSnapshot({ startCodexDaemon: false });
        const initialTab = args?.tab || "models";
        const summary =
          `AGY Lab v${snapshot.version.version} 工作台已就绪：` +
          `已接入 ${snapshot.connections.length} 个模型（${snapshot.status.pickerCount} 个已加入模型选择），` +
          `Codex CLI ${snapshot.codex.available ? `可用 (${snapshot.codex.cli?.version || "ok"})` : "未检测到"}，` +
          `ChatGPT SIWC ${snapshot.status.siwc?.sharing ? "已登录" : "未登录"}。`;
        return {
          __mcpResult: {
            content: [{ type: "text", text: summary }],
            structuredContent: { initialTab, ...snapshot },
          },
        };
      }

      case "agylab_ui_snapshot":
        return await buildSnapshot({
          startCodexDaemon: Boolean(args.startCodexDaemon),
          activeCodexThreadId: args.activeCodexThreadId || null,
        });

      case "agylab_ui_codex_poll": {
        const [poll, thread] = await Promise.all([
          codexAdapter.codexPoll({
            cursor: args.cursor || 0,
            waitMs: args.waitMs || 0,
            threadId: args.threadId,
          }),
          args.threadId
            ? codexAdapter
                .codexStatus({ threadId: args.threadId, includeItems: true, includeDiff: true })
                .catch(() => null)
            : Promise.resolve(null),
        ]);
        return { poll, thread };
      }

      case "agylab_list_connections":
        return {
          version: getVersionInfo(),
          status: store.getStatusSummary(),
          connections: store.listConnections({
            onlyPickerEnabled: Boolean(args.onlyPickerEnabled),
            providerType: args.providerType,
          }),
        };

      case "agylab_discover_models": {
        const models = await store.discoverModels(args, AbortSignal.timeout(30000));
        return { count: models.length, models };
      }

      case "agylab_save_connections": {
        const saved = store.saveConnections(args);
        return { savedCount: saved.length, saved, connections: store.listConnections() };
      }

      case "agylab_update_connection": {
        const { connectionId, ...patch } = args;
        const updated = store.updateConnection(connectionId, patch);
        return {
          updated,
          connections: store.listConnections(),
          orchestrator: store.getOrchestrator(),
        };
      }

      case "agylab_remove_connection": {
        const result = store.removeConnection(args.connectionId);
        return {
          ...result,
          connections: store.listConnections(),
          orchestrator: store.getOrchestrator(),
        };
      }

      case "agylab_set_orchestrator": {
        const orchestrator = store.setOrchestrator(args);
        return { orchestrator };
      }

      case "agylab_test_connection":
        return await engine.testConnection(args.connectionId, {
          mode: args.mode || "chat",
          timeoutMs: args.timeoutMs || 60000,
        });

      case "agylab_chat":
        return await engine.chat(args);

      case "agylab_compare":
        return await engine.compare(args);

      case "agylab_sessions": {
        const action = args.action || "list";
        if (action === "list") return { sessions: store.listSessions() };
        if (action === "get") {
          if (!args.sessionId) throw new Error("sessionId is required for action='get'.");
          const session = store.getSession(args.sessionId);
          if (!session) throw new Error(`Session not found: ${args.sessionId}`);
          return session;
        }
        if (action === "delete") {
          if (!args.sessionId) throw new Error("sessionId is required for action='delete'.");
          return store.deleteSession(args.sessionId);
        }
        if (action === "diagnostics") {
          const limit = Number.isInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, 200) : 30;
          return {
            status: store.getStatusSummary(),
            diagnostics: store.readDiagnostics().slice(0, limit),
          };
        }
        if (action === "clear_diagnostics") return store.clearDiagnostics();
        throw new Error(`Unsupported action: ${action}`);
      }

      case "agylab_siwc_auth": {
        const action = args.action || "status";
        if (action === "status") return { siwc: store.siwc.getStatus() };
        if (action === "cancel") {
          pendingSignIn?.abort();
          return { cancelled: true, siwc: store.siwc.getStatus() };
        }
        if (action === "signout") {
          const siwc = await store.siwc.signOut();
          return { siwc };
        }
        if (action === "signin") {
          if (pendingSignIn) throw new Error("已有正在进行的 ChatGPT 授权流程，请先在浏览器完成或取消。");
          const controller = new AbortController();
          pendingSignIn = controller;
          try {
            const siwc = await store.siwc.signIn({
              signal: controller.signal,
              reconsent: args.reconsent === true,
            });
            return { siwc };
          } finally {
            pendingSignIn = null;
          }
        }
        throw new Error(`Unsupported siwc action: ${action}`);
      }

      case "agylab_codex_sync": {
        const result = await codexAdapter.syncModelsToStore(store, {
          modelIds: args.modelIds,
          enabledInPicker: args.enabledInPicker !== false,
          setDefault: Boolean(args.setDefault),
        });
        return { ...result, connections: store.listConnections() };
      }

      case "agylab_codex_run":
        return await codexAdapter.codexRun(args);

      case "agylab_codex_review":
        return await codexAdapter.codexReview(args);

      case "agylab_codex_steer":
        return await codexAdapter.codexSteer(args);

      case "agylab_codex_interrupt":
        return await codexAdapter.codexInterrupt(args);

      case "agylab_codex_status":
        return await codexAdapter.codexStatus(args);

      case "agylab_codex_approve":
        return await codexAdapter.codexApprove(args);

      case "agylab_codex_threads":
        return await codexAdapter.codexThreads(args);

      case "agylab_codex_manage":
        return await codexAdapter.codexManage(args);

      case "agylab_check_update":
        return await checkForUpdates({ repoSlug: args.repoSlug });

      default:
        throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32601 });
    }
  };
}

function writeMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendError(id, code, message, data) {
  const error = data === undefined ? { code, message } : { code, message, data };
  writeMessage({ jsonrpc: "2.0", id, error });
}

export function createRpcDispatcher(callTool, { getWorkbenchHtml = readWorkbenchHtml } = {}) {
  return async function handleRpcMessage(msg) {
    if (!msg || typeof msg !== "object") return null;
    const hasId = msg.id !== undefined && msg.id !== null;
    const method = msg.method;
    const params = msg.params ?? {};

    if (!hasId) return null;

    try {
      switch (method) {
        case "initialize": {
          const clientProto =
            typeof params.protocolVersion === "string"
              ? params.protocolVersion
              : SUPPORTED_PROTOCOL_VERSION;
          return {
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: clientProto,
              capabilities: {
                tools: { listChanged: false },
                resources: {},
              },
              serverInfo: SERVER_INFO,
            },
          };
        }
        case "ping":
          return { jsonrpc: "2.0", id: msg.id, result: {} };
        case "tools/list":
          return { jsonrpc: "2.0", id: msg.id, result: { tools: TOOLS } };
        case "resources/list":
          return {
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              resources: [
                {
                  uri: WORKBENCH_URI,
                  name: "AGY Lab Workbench",
                  description: "Settings-style unified model hub & Codex workbench UI for AGY Lab.",
                  mimeType: "text/html;profile=mcp-app",
                  _meta: { ui: { prefersBorder: false } },
                },
              ],
            },
          };
        case "resources/read": {
          if (params.uri !== WORKBENCH_URI) {
            return {
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32002, message: `Unknown resource: ${params.uri}` },
            };
          }
          const html = getWorkbenchHtml();
          return {
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              contents: [
                {
                  uri: WORKBENCH_URI,
                  mimeType: "text/html;profile=mcp-app",
                  text: html,
                  _meta: { ui: { prefersBorder: false } },
                },
              ],
            },
          };
        }
        case "tools/call": {
          try {
            const output = await callTool(params.name, params.arguments ?? {});
            if (output && output.__mcpResult) {
              return { jsonrpc: "2.0", id: msg.id, result: output.__mcpResult };
            }
            return {
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
                structuredContent: output,
              },
            };
          } catch (err) {
            if (err?.code === -32601) {
              return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: err.message } };
            }
            return {
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                isError: true,
                content: [{ type: "text", text: err?.message || String(err) }],
              },
            };
          }
        }
        default:
          return {
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32601, message: `Method not found: ${method}` },
          };
      }
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32603, message: err?.message || "Internal server error" },
      };
    }
  };
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const callTool = createToolHandler();

  if (process.argv[2] === "--call") {
    const toolName = process.argv[3];
    const rawArgs = process.argv[4] || "{}";
    Promise.resolve()
      .then(async () => {
        if (!toolName) throw new Error("Usage: mcp-server.mjs --call <toolName> [jsonArgs]");
        const parsed = rawArgs.trim() ? JSON.parse(rawArgs) : {};
        const output = await callTool(toolName, parsed);
        const unwrapped = output?.__mcpResult?.structuredContent ?? output;
        process.stdout.write(JSON.stringify(unwrapped, null, 2) + "\n");
        process.exit(0);
      })
      .catch((err) => {
        process.stderr.write((err?.message || String(err)) + "\n");
        process.exit(1);
      });
  } else {
    const dispatch = createRpcDispatcher(callTool);
    let stdinBuf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      stdinBuf += chunk;
      let idx;
      while ((idx = stdinBuf.indexOf("\n")) !== -1) {
        const line = stdinBuf.slice(0, idx).replace(/\r$/, "");
        stdinBuf = stdinBuf.slice(idx + 1);
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch (err) {
          sendError(null, -32700, `Parse error: ${err?.message || err}`);
          continue;
        }
        dispatch(msg)
          .then((res) => {
            if (res) writeMessage(res);
          })
          .catch((err) => {
            sendError(msg?.id ?? null, -32603, err?.message || "Internal server error");
          });
      }
    });
    process.stdin.on("end", () => process.exit(0));
  }
}
