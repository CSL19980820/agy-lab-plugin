import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveCodexCommand } from "./codex/codex_client.mjs";
import { daemonRequest, getDaemonInfo, isPidAlive } from "./codex/daemon_client.mjs";

const execFileAsync = promisify(execFile);

let cachedCliProbe = null;

export async function probeCodexCli(force = false) {
  if (cachedCliProbe && !force) return cachedCliProbe;
  try {
    const { command, prefixArgs } = resolveCodexCommand();
    const { stdout } = await execFileAsync(command, [...prefixArgs, "--version"], {
      timeout: 5000,
      windowsHide: true,
      encoding: "utf8",
    });
    cachedCliProbe = {
      available: true,
      command,
      version: String(stdout || "").trim(),
      error: null,
    };
  } catch (err) {
    cachedCliProbe = {
      available: false,
      command: null,
      version: null,
      error: err?.message || String(err),
    };
  }
  return cachedCliProbe;
}

export function resolveRunPrompt(args = {}, cwd = process.cwd()) {
  const inlinePrompt = typeof args.prompt === "string" ? args.prompt : "";
  const specFile = typeof args.specFile === "string" ? args.specFile.trim() : "";
  if (!specFile) return inlinePrompt;

  const absSpecPath = path.isAbsolute(specFile) ? specFile : path.resolve(cwd, specFile);
  let stat;
  try {
    stat = fs.statSync(absSpecPath);
  } catch {
    throw new Error(`specFile 不存在：${absSpecPath}`);
  }
  if (!stat.isFile()) throw new Error(`specFile 不是文件：${absSpecPath}`);
  const specContent = fs.readFileSync(absSpecPath, "utf8").replace(/^\uFEFF/, "");
  if (!specContent.trim()) throw new Error(`specFile 内容为空：${absSpecPath}`);
  return inlinePrompt.trim() ? `${inlinePrompt.trim()}\n\n${specContent}` : specContent;
}

function normalizeCodexModels(rawModels) {
  if (!Array.isArray(rawModels)) return [];
  const out = [];
  for (const item of rawModels) {
    const id = item?.id || item?.model || item?.slug;
    if (typeof id !== "string" || !id.trim()) continue;
    const efforts = Array.isArray(item.supportedReasoningEfforts)
      ? item.supportedReasoningEfforts
          .map((e) => (typeof e === "string" ? e : e?.reasoningEffort || e?.effort))
          .filter(Boolean)
      : Array.isArray(item.reasoningEfforts)
        ? item.reasoningEfforts
        : [];
    out.push({
      id: id.trim(),
      displayName: item.displayName || item.name || id.trim(),
      description: item.description || "",
      isDefault: Boolean(item.isDefault),
      reasoningEfforts: [...new Set(efforts)],
    });
  }
  return out;
}

export function createCodexAdapter({ request = daemonRequest } = {}) {
  async function getStatus({ startDaemon = false } = {}) {
    const cli = await probeCodexCli();
    if (!cli.available) {
      return {
        available: false,
        daemonRunning: false,
        cli,
        models: [],
        threads: [],
        pendingApprovals: [],
      };
    }

    if (!startDaemon) {
      const info = await getDaemonInfo();
      const running = Boolean(info && isPidAlive(info.pid));
      if (!running) {
        return {
          available: true,
          daemonRunning: false,
          cli,
          models: [],
          threads: [],
          pendingApprovals: [],
        };
      }
    }

    try {
      const [health, modelsRes, threadsRes, pollRes] = await Promise.all([
        request("GET", "/health"),
        request("GET", "/api/models").catch(() => ({ models: [] })),
        request("GET", "/api/threads?history=1").catch(() => request("GET", "/api/threads")),
        request("GET", "/api/poll?cursor=0&waitMs=0").catch(() => ({ cursor: 0, pendingApprovals: [] })),
      ]);
      return {
        available: true,
        daemonRunning: Boolean(health?.ok),
        codexReady: Boolean(health?.codexReady),
        cli,
        models: normalizeCodexModels(modelsRes?.models),
        threads: threadsRes?.threads || [],
        codexThreads: threadsRes?.codexThreads || [],
        cursor: pollRes?.cursor ?? 0,
        pendingApprovals: pollRes?.pendingApprovals || [],
      };
    } catch (err) {
      return {
        available: true,
        daemonRunning: false,
        cli,
        error: err?.message || String(err),
        models: [],
        threads: [],
        pendingApprovals: [],
      };
    }
  }

  async function listModels() {
    const res = await request("GET", "/api/models");
    return normalizeCodexModels(res?.models);
  }

  async function syncModelsToStore(store, { modelIds, enabledInPicker = true, setDefault = false } = {}) {
    const models = await listModels();
    if (!models.length) {
      throw new Error("Codex CLI 未返回可用模型列表，请确认已完成 `codex login` 或配置 `~/.codex/config.toml`。");
    }
    const chosen =
      Array.isArray(modelIds) && modelIds.length
        ? models.filter((m) => modelIds.includes(m.id))
        : models;
    if (!chosen.length) {
      throw new Error("未匹配到指定的 Codex 模型 ID。");
    }
    const saved = store.saveConnections({
      providerType: "codex-cli",
      baseUrl: "codex-cli://local",
      models: chosen.map((m) => ({
        id: m.id,
        displayName: `${m.displayName} (Codex CLI)`,
        reasoningEfforts: m.reasoningEfforts,
        enabledInPicker,
      })),
      setDefault,
    });
    return { discoveredCount: models.length, savedCount: saved.length, saved, discovered: models };
  }

  async function chatViaCodex({
    model,
    prompt,
    systemPrompt,
    history = [],
    reasoningEffort,
    cwd,
    timeoutMs = 180000,
  }) {
    const started = Date.now();
    const parts = [];
    if (Array.isArray(history) && history.length) {
      parts.push("Conversation context:");
      for (const msg of history.slice(-12)) {
        const label = msg.role === "user" ? "User" : "Assistant";
        parts.push(`${label}: ${msg.content || ""}`);
      }
      parts.push("---");
    }
    parts.push(prompt);
    const fullPrompt = parts.join("\n\n");

    const created = await request("POST", "/api/threads", {
      cwd: cwd || process.cwd(),
      title: `AGY Lab: ${prompt.slice(0, 36)}`,
      model: model || undefined,
      sandbox: "read-only",
      approvalPolicy: "never",
      effort: reasoningEffort || undefined,
      developerInstructions:
        systemPrompt ||
        "Answer the user directly and concisely as an advisory model. Do not run commands or modify files unless explicitly necessary.",
      ephemeral: true,
    });
    const threadId = created.threadId || created.thread?.id;

    const turn = await request(
      "POST",
      `/api/threads/${encodeURIComponent(threadId)}/turns`,
      {
        prompt: fullPrompt,
        cwd: cwd || process.cwd(),
        model: model || undefined,
        effort: reasoningEffort || undefined,
        sandbox: "read-only",
        approvalPolicy: "never",
        wait: true,
        timeoutMs,
      },
      { timeoutMs: timeoutMs + 15000 },
    );

    const summary = turn?.summary || turn || {};
    const text = (summary.text || summary.finalText || "").trim();
    const reasoning = (summary.reasoning || "").trim();
    const errMsg = summary.error?.message || (typeof summary.error === "string" ? summary.error : "");
    if (errMsg && !text) {
      throw new Error(`Codex CLI 执行失败：${errMsg}`);
    }

    const tokenUsage = summary.tokenUsage || turn?.tokenUsage || null;
    const usage = tokenUsage
      ? {
          promptTokens: tokenUsage.inputTokens ?? tokenUsage.input_tokens ?? null,
          completionTokens: tokenUsage.outputTokens ?? tokenUsage.output_tokens ?? null,
          totalTokens: tokenUsage.totalTokens ?? tokenUsage.total_tokens ?? null,
          cachedTokens: tokenUsage.cachedInputTokens ?? tokenUsage.cached_input_tokens ?? 0,
        }
      : null;

    return {
      text: text || "(Codex CLI 未返回正文文本)",
      reasoning,
      finishReason: summary.status === "completed" ? "STOP" : summary.status || "STOP",
      usage,
      durationMs: Date.now() - started,
      threadId,
    };
  }

  async function codexRun(args = {}) {
    const cwd = args.cwd || process.cwd();
    const prompt = resolveRunPrompt(args, cwd);
    const hasImages = Array.isArray(args.images) && args.images.length > 0;
    const hasMentions = Array.isArray(args.mentions) && args.mentions.length > 0;
    if (!prompt.trim() && !hasImages && !hasMentions) {
      throw new Error("prompt、specFile、images 或 mentions 至少需要提供一项。");
    }
    const wait = args.wait !== undefined ? Boolean(args.wait) : true;
    const timeoutMs = Number.isFinite(args.timeoutMs) ? args.timeoutMs : 180000;

    let threadId = args.threadId;
    if (!threadId) {
      const created = await request("POST", "/api/threads", {
        cwd,
        title: args.title,
        model: args.model,
        sandbox: args.sandbox,
        approvalPolicy: args.approvalPolicy,
        effort: args.effort,
        developerInstructions: args.developerInstructions,
        ephemeral: args.ephemeral,
        conversationId: args.conversationId,
        autoRelay: args.autoRelay,
      });
      threadId = created.threadId || created.thread?.id;
    }

    return await request(
      "POST",
      `/api/threads/${encodeURIComponent(threadId)}/turns`,
      {
        prompt,
        cwd,
        model: args.model,
        effort: args.effort,
        sandbox: args.sandbox,
        approvalPolicy: args.approvalPolicy,
        writableRoots: args.writableRoots,
        networkAccess: args.networkAccess,
        images: args.images,
        mentions: args.mentions,
        outputSchema: args.outputSchema,
        conversationId: args.conversationId,
        autoRelay: args.autoRelay,
        wait,
        timeoutMs,
      },
      { timeoutMs: wait ? timeoutMs + 15000 : 30000 },
    );
  }

  async function codexReview(args = {}) {
    const cwd = args.cwd || process.cwd();
    const wait = args.wait !== undefined ? Boolean(args.wait) : true;
    const timeoutMs = Number.isFinite(args.timeoutMs) ? args.timeoutMs : 180000;
    const targetType = args.target || "uncommitted";
    let target;
    if (targetType === "branch") {
      if (!args.baseBranch) throw new Error("target='branch' 时需要提供 baseBranch。");
      target = { type: "baseBranch", branch: args.baseBranch };
    } else if (targetType === "commit") {
      if (!args.commit) throw new Error("target='commit' 时需要提供 commit SHA。");
      target = { type: "commit", sha: args.commit, title: args.commitTitle };
    } else if (targetType === "custom") {
      if (!args.instructions) throw new Error("target='custom' 时需要提供 instructions。");
      target = { type: "custom", instructions: args.instructions };
    } else {
      target = { type: "uncommittedChanges" };
    }

    let threadId = args.threadId;
    if (!threadId) {
      const created = await request("POST", "/api/threads", {
        cwd,
        title: `Review (${targetType})`,
        model: args.model,
        sandbox: "read-only",
        effort: args.effort,
        conversationId: args.conversationId,
        autoRelay: args.autoRelay,
      });
      threadId = created.threadId || created.thread?.id;
    }

    return await request(
      "POST",
      `/api/threads/${encodeURIComponent(threadId)}/review`,
      {
        target,
        instructions: args.instructions,
        cwd,
        model: args.model,
        effort: args.effort,
        conversationId: args.conversationId,
        autoRelay: args.autoRelay,
        wait,
        timeoutMs,
      },
      { timeoutMs: wait ? timeoutMs + 15000 : 30000 },
    );
  }

  async function codexSteer(args = {}) {
    if (!args.threadId || !args.prompt) throw new Error("threadId 和 prompt 为必填项。");
    const wait = Boolean(args.wait);
    const timeoutMs = Number.isFinite(args.timeoutMs) ? args.timeoutMs : 180000;
    return await request(
      "POST",
      `/api/threads/${encodeURIComponent(args.threadId)}/steer`,
      {
        prompt: args.prompt,
        images: args.images,
        mentions: args.mentions,
        wait,
        timeoutMs,
      },
      { timeoutMs: wait ? timeoutMs + 15000 : 30000 },
    );
  }

  async function codexInterrupt(args = {}) {
    if (!args.threadId) throw new Error("threadId 为必填项。");
    return await request(
      "POST",
      `/api/threads/${encodeURIComponent(args.threadId)}/interrupt`,
      { turnId: args.turnId },
    );
  }

  async function codexStatus(args = {}) {
    if (!args.threadId) throw new Error("threadId 为必填项。");
    const params = new URLSearchParams();
    if (args.includeItems) params.set("full", "1");
    if (args.includeDiff) params.set("includeDiff", "1");
    if (Number.isInteger(args.turnLimit)) params.set("turnLimit", String(args.turnLimit));
    const q = params.toString() ? `?${params.toString()}` : "";
    return await request("GET", `/api/threads/${encodeURIComponent(args.threadId)}${q}`);
  }

  async function codexApprove(args = {}) {
    if (!args.requestId) throw new Error("requestId 为必填项。");
    return await request(
      "POST",
      `/api/approvals/${encodeURIComponent(args.requestId)}`,
      {
        decision: args.decision || "accept",
        answers: args.answers,
      },
    );
  }

  async function codexThreads(args = {}) {
    const params = new URLSearchParams();
    if (args.history) params.set("history", "1");
    if (args.cwd) params.set("cwd", args.cwd);
    if (args.search) params.set("search", args.search);
    if (Number.isInteger(args.limit)) params.set("limit", String(args.limit));
    if (typeof args.archived === "boolean") params.set("archived", String(args.archived));
    const q = params.toString() ? `?${params.toString()}` : "";
    const res = await request("GET", `/api/threads${q}`);
    if (args.includeModels) {
      const models = await listModels().catch(() => []);
      return { ...res, models };
    }
    return res;
  }

  async function codexManage(args = {}) {
    if (!args.threadId || !args.action) throw new Error("threadId 和 action 为必填项。");
    return await request(
      "POST",
      `/api/threads/${encodeURIComponent(args.threadId)}/manage`,
      {
        action: args.action,
        title: args.title,
        cwd: args.cwd,
        model: args.model,
        sandbox: args.sandbox,
        developerInstructions: args.developerInstructions,
      },
    );
  }

  async function codexPoll(args = {}) {
    const cursor = Number.parseInt(args.cursor ?? "0", 10) || 0;
    const waitMs = Math.max(0, Math.min(20000, Number.parseInt(args.waitMs ?? "0", 10) || 0));
    const params = new URLSearchParams({ cursor: String(cursor), waitMs: String(waitMs) });
    if (args.threadId) params.set("threadId", String(args.threadId));
    return await request("GET", `/api/poll?${params.toString()}`, undefined, {
      timeoutMs: waitMs + 10000,
    });
  }

  return {
    getStatus,
    listModels,
    syncModelsToStore,
    chatViaCodex,
    codexRun,
    codexReview,
    codexSteer,
    codexInterrupt,
    codexStatus,
    codexApprove,
    codexThreads,
    codexManage,
    codexPoll,
  };
}
