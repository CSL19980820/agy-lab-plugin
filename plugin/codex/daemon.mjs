import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import {
  CodexClient,
  buildUserInputs,
  formatTextInput,
  normalizeSandboxMode,
  toSandboxPolicy,
} from "./codex_client.mjs";
import { captureGitSnapshot, buildGitAudit } from "./git_audit.mjs";

const DAEMON_VERSION = "0.3.0";
const MAX_EVENTS = 5000;
const INITIAL_TURNS_PAGE = { limit: 20, sortDirection: "desc", itemsView: "full" };
const RUNTIME_DIR =
  process.env.AGY_LAB_CODEX_RUNTIME_DIR ||
  path.join(
    process.env.AGY_LAB_DATA_DIR || path.join(os.homedir(), ".gemini", "agy-lab-data"),
    "codex-runtime"
  );
const DAEMON_INFO_PATH = path.join(RUNTIME_DIR, "daemon.json");

const token = crypto.randomBytes(24).toString("hex");
const startedAt = new Date().toISOString();

let seq = 0;
const events = [];
const threads = new Map();
const approvals = new Map();
const turnWaiters = new Map();
const turnGitBaselines = new Map();
const pollWaiters = new Set();
const sseClients = new Set();

const codex = new CodexClient();
let serverPort = 0;

function normalizeApprovalPolicyValue(policy) {
  if (!policy) return null;
  if (typeof policy === "string") return policy;
  if (typeof policy === "object") return "granular";
  return null;
}

function truncateTail(str, maxChars) {
  const s = String(str ?? "");
  if (maxChars <= 0 || s.length <= maxChars) return s;
  const omitted = s.length - maxChars;
  return `...(omitted ${omitted} leading chars)\n${s.slice(-maxChars)}`;
}

function truncateHead(str, maxChars) {
  const s = String(str ?? "");
  if (maxChars <= 0 || s.length <= maxChars) return s;
  const omitted = s.length - maxChars;
  return `${s.slice(0, maxChars)}\n...(truncated ${omitted} trailing chars)`;
}

function computeDiffStats(diffText) {
  const s = String(diffText ?? "");
  if (!s) return { chars: 0, lines: 0 };
  let lines = 1;
  for (let i = 0; i < s.length; i += 1) {
    if (s.charCodeAt(i) === 10) lines += 1;
  }
  return { chars: s.length, lines };
}

function summarizeTokenUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  return usage.total || usage.last || usage;
}

function getOrCreateThread(threadId, defaults = {}) {
  let thread = threads.get(threadId);
  if (!thread) {
    const now = Date.now();
    thread = {
      id: threadId,
      title: defaults.title || defaults.name || defaults.preview || threadId,
      preview: defaults.preview || "",
      cwd: defaults.cwd || process.cwd(),
      model: defaults.model || null,
      sandbox: normalizeSandboxMode(defaults.sandbox),
      approvalPolicy: normalizeApprovalPolicyValue(defaults.approvalPolicy),
      effort: defaults.effort || null,
      conversationId: defaults.conversationId || null,
      autoRelay: Boolean(defaults.autoRelay),
      status: "idle",
      archived: Boolean(defaults.archived),
      gitBranch: defaults.gitBranch || null,
      plan: defaults.plan || null,
      activeTurnId: null,
      lastTurnId: null,
      lastTurnStatus: null,
      lastError: null,
      lastGitAudit: null,
      diff: "",
      tokenUsage: null,
      createdAt: defaults.createdAt || now,
      updatedAt: now,
      items: [],
    };
    threads.set(threadId, thread);
  } else {
    if (defaults.cwd) thread.cwd = defaults.cwd;
    if (defaults.model) thread.model = defaults.model;
    if (defaults.sandbox) thread.sandbox = normalizeSandboxMode(defaults.sandbox) ?? thread.sandbox;
    if (defaults.approvalPolicy) {
      thread.approvalPolicy = normalizeApprovalPolicyValue(defaults.approvalPolicy) ?? thread.approvalPolicy;
    }
    if (defaults.effort !== undefined) thread.effort = defaults.effort;
    if (defaults.conversationId !== undefined) thread.conversationId = defaults.conversationId;
    if (defaults.autoRelay !== undefined) thread.autoRelay = Boolean(defaults.autoRelay);
    if (defaults.title) thread.title = defaults.title;
    if (defaults.archived !== undefined) thread.archived = Boolean(defaults.archived);
    if (defaults.gitBranch) thread.gitBranch = defaults.gitBranch;
    if (defaults.preview && !thread.preview) thread.preview = defaults.preview;
  }
  return thread;
}

function listPendingApprovals(threadId = null) {
  const out = [];
  for (const ap of approvals.values()) {
    if (threadId && ap.threadId !== threadId) continue;
    out.push({
      requestId: ap.requestId,
      method: ap.method,
      threadId: ap.threadId,
      turnId: ap.turnId,
      itemId: ap.itemId,
      approvalId: ap.approvalId ?? null,
      params: ap.params,
      createdAt: ap.createdAt,
    });
  }
  return out;
}

function serializeThreadSummary(thread) {
  const pending = listPendingApprovals(thread.id);
  return {
    id: thread.id,
    title: thread.title,
    preview: thread.preview,
    cwd: thread.cwd,
    model: thread.model,
    sandbox: thread.sandbox,
    approvalPolicy: thread.approvalPolicy,
    effort: thread.effort,
    conversationId: thread.conversationId,
    autoRelay: thread.autoRelay,
    status: pending.length > 0 ? "waiting_approval" : thread.status,
    archived: Boolean(thread.archived),
    gitBranch: thread.gitBranch || null,
    plan: thread.plan,
    tokenUsage: summarizeTokenUsage(thread.tokenUsage),
    activeTurnId: thread.activeTurnId,
    lastTurnId: thread.lastTurnId,
    lastTurnStatus: thread.lastTurnStatus,
    lastError: thread.lastError,
    pendingApprovalsCount: pending.length,
    itemsCount: thread.items.length,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
  };
}

function serializeThreadFull(thread) {
  return {
    ...serializeThreadSummary(thread),
    items: thread.items,
    pendingApprovals: listPendingApprovals(thread.id),
    diff: thread.diff,
    tokenUsage: thread.tokenUsage,
  };
}

function serializeThreadCompactStatus(thread, opts = {}) {
  const includeItems = Boolean(opts.includeItems);
  const includeDiff = Boolean(opts.includeDiff);
  const turnLimit = Number.isFinite(opts.turnLimit) && opts.turnLimit > 0 ? opts.turnLimit : 1;
  const targetTurnId = thread.activeTurnId || thread.lastTurnId;
  const latestTurn = targetTurnId
    ? buildTurnSummary(thread, {
        id: targetTurnId,
        status: thread.activeTurnId ? "running" : (thread.lastTurnStatus || thread.status),
        error: thread.lastError,
      })
    : null;

  const payload = {
    ...serializeThreadSummary(thread),
    latestTurn,
    pendingApprovals: listPendingApprovals(thread.id),
    diffStats: computeDiffStats(thread.diff),
  };

  if (thread.lastGitAudit) {
    payload.gitAudit = thread.lastGitAudit;
  }

  if (includeDiff) {
    payload.diff = thread.diff || "";
  } else if (thread.diff) {
    payload.diffPreview = truncateHead(thread.diff, 3000);
  }

  if (includeItems) {
    const turnIds = [];
    for (let i = thread.items.length - 1; i >= 0; i -= 1) {
      const tid = thread.items[i].turnId;
      if (tid && !turnIds.includes(tid)) {
        turnIds.push(tid);
        if (turnIds.length >= turnLimit) break;
      }
    }
    const allowedTurns = new Set(turnIds);
    const selected = allowedTurns.size > 0
      ? thread.items.filter((it) => !it.turnId || allowedTurns.has(it.turnId))
      : thread.items.slice(-20);
    payload.items = selected.map((it) => {
      if (it.type === "reasoning") {
        return { id: it.id, type: it.type, turnId: it.turnId, status: it.status, summary: it.summary || [] };
      }
      if (it.type === "commandExecution") {
        return {
          id: it.id,
          type: it.type,
          turnId: it.turnId,
          command: it.command,
          status: it.status,
          exitCode: it.exitCode,
          durationMs: it.durationMs,
          outputTail: truncateTail(it.aggregatedOutput || "", 1200),
        };
      }
      return it;
    });
  }
  return payload;
}

function summarizeCodexHistoryThread(t) {
  const status = typeof t?.status === "object" ? t.status?.type || "idle" : (t?.status || "idle");
  const preview = String(t?.preview || "").replace(/\s+/g, " ").trim().slice(0, 160);
  return {
    id: t.id,
    title: t.name || preview.slice(0, 100) || t.id,
    preview,
    cwd: t.cwd || null,
    model: t.model || null,
    effort: t.reasoningEffort || null,
    status,
    forkedFromId: t.forkedFromId || null,
    gitBranch: t.gitInfo?.branch || null,
    createdAt: t.createdAt ? t.createdAt * 1000 : null,
    updatedAt: t.updatedAt ? t.updatedAt * 1000 : null,
  };
}

function getAllThreadSummaries() {
  return Array.from(threads.values())
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map(serializeThreadSummary);
}

function emitEvent(type, payload = {}) {
  seq += 1;
  const event = {
    seq,
    ts: Date.now(),
    type,
    threadId: payload.threadId ?? null,
    turnId: payload.turnId ?? null,
    itemId: payload.itemId ?? null,
    ...payload,
  };
  events.push(event);
  if (events.length > MAX_EVENTS) {
    events.splice(0, events.length - MAX_EVENTS);
  }

  for (const client of sseClients) {
    if (client.threadId && event.threadId && client.threadId !== event.threadId) continue;
    try {
      client.res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    } catch {
      sseClients.delete(client);
    }
  }

  for (const waiter of Array.from(pollWaiters)) {
    if (seq <= waiter.cursor) continue;
    if (waiter.threadId && event.threadId && event.threadId !== waiter.threadId) continue;
    pollWaiters.delete(waiter);
    clearTimeout(waiter.timer);
    waiter.resolve(buildPollPayload(waiter.cursor, waiter.threadId));
  }
  return event;
}

function buildPollPayload(cursor, threadId = null) {
  const effectiveCursor = cursor > seq ? 0 : cursor;
  const matched = events.filter((ev) => {
    if (ev.seq <= effectiveCursor) return false;
    if (threadId && ev.threadId && ev.threadId !== threadId) return false;
    return true;
  });
  return {
    cursor: seq,
    reset: cursor > seq,
    events: matched,
    threads: getAllThreadSummaries(),
    pendingApprovals: listPendingApprovals(threadId),
  };
}

function extractUserMessageText(item) {
  if (!Array.isArray(item?.content)) return "";
  return item.content
    .map((part) => {
      if (part?.type === "text") return part.text || "";
      if (part?.type === "mention") return `@${part.name || part.path || ""}`;
      if (part?.type === "skill") return `$${part.name || ""}`;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function findOrCreateItem(thread, itemId, type, turnId = null) {
  let item = thread.items.find((it) => it.id === itemId);
  if (!item) {
    item = {
      id: itemId,
      type,
      turnId,
      status: "inProgress",
      startedAtMs: Date.now(),
    };
    if (type === "agentMessage" || type === "plan") item.text = "";
    if (type === "reasoning") {
      item.summary = [];
      item.content = [];
      item.summaryText = "";
      item.text = "";
    }
    if (type === "commandExecution") {
      item.command = "";
      item.cwd = thread.cwd;
      item.aggregatedOutput = "";
      item.exitCode = null;
      item.durationMs = null;
    }
    if (type === "fileChange") {
      item.changes = [];
      item.output = "";
    }
    thread.items.push(item);
  } else if (turnId && !item.turnId) {
    item.turnId = turnId;
  }
  return item;
}

function applyItemSnapshot(thread, turnId, rawItem, isCompleted) {
  const item = findOrCreateItem(thread, rawItem.id, rawItem.type, turnId);
  const existingOutput = item.output;
  Object.assign(item, rawItem);
  item.turnId = turnId ?? item.turnId;
  if (rawItem.type === "userMessage") {
    item.text = extractUserMessageText(rawItem);
    if (!thread.preview && item.text) {
      thread.preview = item.text.slice(0, 120);
      if (thread.title === thread.id) thread.title = thread.preview;
    }
  }
  if (rawItem.type === "reasoning") {
    item.summary = Array.isArray(rawItem.summary) ? rawItem.summary : item.summary || [];
    item.content = Array.isArray(rawItem.content) ? rawItem.content : item.content || [];
    if (item.summary.length) item.summaryText = item.summary.join("\n");
    if (item.content.length) item.text = item.content.join("\n");
  }
  if (rawItem.type === "enteredReviewMode" || rawItem.type === "exitedReviewMode") {
    item.text = rawItem.review || item.text || "";
  }
  if (rawItem.type === "fileChange" && existingOutput && !item.output) {
    item.output = existingOutput;
  }
  if (isCompleted) {
    if (!item.status || item.status === "inProgress") item.status = "completed";
    if (!item.completedAtMs) item.completedAtMs = Date.now();
  } else if (!item.status) {
    item.status = "inProgress";
  }
  thread.updatedAt = Date.now();
  return item;
}

function buildTurnSummary(thread, turn, opts = {}) {
  const turnItems = thread.items.filter((it) => it.turnId === turn.id);
  const agentMessages = turnItems
    .filter((it) => it.type === "agentMessage")
    .map((it) => it.text || "")
    .filter(Boolean);
  const reviewReports = turnItems
    .filter((it) => it.type === "exitedReviewMode")
    .map((it) => it.review || it.text || "")
    .filter(Boolean);
  const rawText = agentMessages.length > 0 ? agentMessages.join("\n\n") : reviewReports.join("\n\n");
  const reasoningParts = turnItems
    .filter((it) => it.type === "reasoning")
    .map((it) => (Array.isArray(it.summary) && it.summary.length ? it.summary.join("\n") : it.summaryText || ""))
    .filter(Boolean);
  const commands = turnItems
    .filter((it) => it.type === "commandExecution")
    .slice(-20)
    .map((it) => {
      const failed = (it.exitCode !== null && it.exitCode !== undefined && it.exitCode !== 0) || it.status === "failed";
      const outLimit = failed ? 1200 : 400;
      return {
        id: it.id,
        command: it.command,
        cwd: it.cwd,
        status: it.status,
        exitCode: it.exitCode,
        durationMs: it.durationMs,
        outputTail: truncateTail(it.aggregatedOutput || "", outLimit),
      };
    });
  const fileMap = new Map();
  for (const it of turnItems) {
    if (it.type === "fileChange" && Array.isArray(it.changes)) {
      for (const ch of it.changes) {
        if (ch?.path) fileMap.set(ch.path, { path: ch.path, kind: ch.kind || "edit" });
      }
    }
  }
  const filesChanged = Array.from(fileMap.values());
  const diffStats = computeDiffStats(thread.diff);
  const summary = {
    threadId: thread.id,
    turnId: turn.id,
    status: turn.status,
    text: truncateHead(rawText, 16000),
    reasoningSummary: truncateTail(reasoningParts.join("\n"), 1000),
    commands,
    filesChanged,
    plan: thread.plan,
    diffStats,
    diffPreview: truncateHead(thread.diff || "", 4000),
    tokenUsage: summarizeTokenUsage(thread.tokenUsage),
    error: turn.error || null,
    durationMs: turn.durationMs ?? null,
    pendingApprovals: listPendingApprovals(thread.id),
  };
  const gitAudit =
    opts.gitAudit !== undefined
      ? opts.gitAudit
      : (thread.lastTurnId === turn.id ? thread.lastGitAudit : null);
  if (gitAudit) {
    summary.gitAudit = gitAudit;
  }
  if (reviewReports.length > 0) {
    summary.review = truncateHead(reviewReports.join("\n\n"), 16000);
  }
  if (opts.timedOut) {
    summary.timedOut = true;
  }
  return summary;
}

function resolveTurnWaiters(threadId, turnId, summary) {
  const key = `${threadId}:${turnId}`;
  const set = turnWaiters.get(key);
  if (!set) return;
  turnWaiters.delete(key);
  for (const w of set) {
    clearTimeout(w.timer);
    w.resolve(summary);
  }
}

function rejectAllTurnWaitersForThread(threadId, errorMessage) {
  for (const [key, set] of turnWaiters.entries()) {
    if (threadId && !key.startsWith(`${threadId}:`)) continue;
    turnWaiters.delete(key);
    for (const w of set) {
      clearTimeout(w.timer);
      w.reject(new Error(errorMessage));
    }
  }
}

codex.on("ready", () => {
  emitEvent("codex/ready", {});
});

codex.on("exit", ({ code, signal }) => {
  for (const thread of threads.values()) {
    if (thread.activeTurnId) {
      thread.status = "failed";
      thread.lastError = { message: `codex app-server exited (code=${code}, signal=${signal})` };
      thread.activeTurnId = null;
    }
  }
  approvals.clear();
  turnGitBaselines.clear();
  rejectAllTurnWaitersForThread(null, `codex app-server exited (code=${code}, signal=${signal})`);
  emitEvent("codex/exit", { code, signal });
});

async function finalizeTurnCompleted(thread, turn) {
  const key = `${thread.id}:${turn.id}`;
  const baseline = turnGitBaselines.get(key);
  turnGitBaselines.delete(key);

  let gitAudit = null;
  if (baseline) {
    const postGit = await captureGitSnapshot(baseline.cwd).catch(() => null);
    gitAudit = buildGitAudit(baseline.snapshot, postGit);
    if (thread.lastTurnId === turn.id) {
      thread.lastGitAudit = gitAudit;
    }
  }

  const summary = buildTurnSummary(thread, turn, { gitAudit });
  recordCompletedTurn(thread.id, turn.id, summary);
  emitEvent("turn/completed", { threadId: thread.id, turnId: turn.id, turn, summary });
  resolveTurnWaiters(thread.id, turn.id, summary);
}

codex.on("notification", ({ method, params }) => {
  const threadId = params.threadId || params.thread?.id || null;
  const turnId = params.turnId || params.turn?.id || null;
  const itemId = params.itemId || params.item?.id || null;

  switch (method) {
    case "thread/started": {
      const t = params.thread;
      if (t?.id) {
        const thread = getOrCreateThread(t.id, {
          cwd: t.cwd,
          model: t.model,
          preview: t.preview,
          title: t.name || t.preview || t.id,
          createdAt: t.createdAt ? t.createdAt * 1000 : Date.now(),
        });
        thread.updatedAt = Date.now();
        emitEvent("thread/started", { threadId: t.id, thread: serializeThreadSummary(thread) });
      }
      break;
    }
    case "thread/name/updated": {
      if (threadId) {
        const thread = getOrCreateThread(threadId);
        if (params.threadName) thread.title = params.threadName;
        thread.updatedAt = Date.now();
        emitEvent("thread/name/updated", { threadId, threadName: params.threadName });
      }
      break;
    }
    case "thread/tokenUsage/updated": {
      if (threadId) {
        const thread = getOrCreateThread(threadId);
        thread.tokenUsage = params.tokenUsage ?? params;
        emitEvent("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: thread.tokenUsage });
      }
      break;
    }
    case "turn/started": {
      const thread = getOrCreateThread(threadId);
      thread.activeTurnId = params.turn.id;
      thread.lastTurnId = params.turn.id;
      thread.status = "running";
      thread.lastError = null;
      thread.lastGitAudit = null;
      thread.diff = "";
      thread.plan = null;
      thread.updatedAt = Date.now();
      emitEvent("turn/started", { threadId, turnId: params.turn.id, turn: params.turn });
      break;
    }
    case "turn/completed": {
      const thread = getOrCreateThread(threadId);
      if (thread.activeTurnId === params.turn.id) {
        thread.activeTurnId = null;
      }
      thread.lastTurnId = params.turn.id;
      thread.lastTurnStatus = params.turn.status;
      thread.lastError = params.turn.error || null;
      thread.status = params.turn.status === "completed" ? "idle" : params.turn.status;
      thread.updatedAt = Date.now();
      finalizeTurnCompleted(thread, params.turn).catch(() => {
        const fallback = buildTurnSummary(thread, params.turn, { gitAudit: null });
        recordCompletedTurn(threadId, params.turn.id, fallback);
        emitEvent("turn/completed", { threadId, turnId: params.turn.id, turn: params.turn, summary: fallback });
        resolveTurnWaiters(threadId, params.turn.id, fallback);
      });
      break;
    }
    case "turn/plan/updated": {
      const thread = getOrCreateThread(threadId);
      const steps = Array.isArray(params.plan) ? params.plan : [];
      thread.plan = {
        turnId,
        explanation: params.explanation || null,
        steps,
      };
      thread.updatedAt = Date.now();
      emitEvent("turn/plan/updated", {
        threadId,
        turnId,
        explanation: thread.plan.explanation,
        plan: steps,
      });
      break;
    }
    case "thread/compacted": {
      if (threadId) {
        const thread = getOrCreateThread(threadId);
        thread.updatedAt = Date.now();
        emitEvent("thread/compacted", { threadId, turnId });
      }
      break;
    }
    case "thread/archived": {
      if (threadId) {
        const thread = getOrCreateThread(threadId);
        thread.archived = true;
        thread.updatedAt = Date.now();
        emitEvent("thread/archived", { threadId });
      }
      break;
    }
    case "thread/unarchived": {
      if (threadId) {
        const thread = getOrCreateThread(threadId);
        thread.archived = false;
        thread.updatedAt = Date.now();
        emitEvent("thread/unarchived", { threadId });
      }
      break;
    }
    case "item/started": {
      const thread = getOrCreateThread(threadId);
      const item = applyItemSnapshot(thread, turnId, params.item, false);
      emitEvent("item/started", { threadId, turnId, itemId: item.id, item });
      break;
    }
    case "item/completed": {
      const thread = getOrCreateThread(threadId);
      const item = applyItemSnapshot(thread, turnId, params.item, true);
      emitEvent("item/completed", { threadId, turnId, itemId: item.id, item });
      break;
    }
    case "item/agentMessage/delta": {
      const thread = getOrCreateThread(threadId);
      const item = findOrCreateItem(thread, itemId, "agentMessage", turnId);
      item.text = (item.text || "") + (params.delta || "");
      thread.updatedAt = Date.now();
      emitEvent("item/agentMessage/delta", { threadId, turnId, itemId, delta: params.delta });
      break;
    }
    case "item/reasoning/summaryTextDelta": {
      const thread = getOrCreateThread(threadId);
      const item = findOrCreateItem(thread, itemId, "reasoning", turnId);
      const idx = params.summaryIndex ?? 0;
      item.summary[idx] = (item.summary[idx] || "") + (params.delta || "");
      item.summaryText = item.summary.join("\n");
      thread.updatedAt = Date.now();
      emitEvent("item/reasoning/summaryTextDelta", {
        threadId,
        turnId,
        itemId,
        summaryIndex: idx,
        delta: params.delta,
      });
      break;
    }
    case "item/reasoning/textDelta": {
      const thread = getOrCreateThread(threadId);
      const item = findOrCreateItem(thread, itemId, "reasoning", turnId);
      const idx = params.contentIndex ?? 0;
      item.content[idx] = (item.content[idx] || "") + (params.delta || "");
      item.text = item.content.join("\n");
      thread.updatedAt = Date.now();
      emitEvent("item/reasoning/textDelta", {
        threadId,
        turnId,
        itemId,
        contentIndex: idx,
        delta: params.delta,
      });
      break;
    }
    case "item/plan/delta": {
      const thread = getOrCreateThread(threadId);
      const item = findOrCreateItem(thread, itemId, "plan", turnId);
      item.text = (item.text || "") + (params.delta || "");
      thread.updatedAt = Date.now();
      emitEvent("item/plan/delta", { threadId, turnId, itemId, delta: params.delta });
      break;
    }
    case "item/commandExecution/outputDelta": {
      const thread = getOrCreateThread(threadId);
      const item = findOrCreateItem(thread, itemId, "commandExecution", turnId);
      item.aggregatedOutput = (item.aggregatedOutput || "") + (params.delta || "");
      thread.updatedAt = Date.now();
      emitEvent("item/commandExecution/outputDelta", {
        threadId,
        turnId,
        itemId,
        delta: params.delta,
      });
      break;
    }
    case "item/fileChange/outputDelta": {
      const thread = getOrCreateThread(threadId);
      const item = findOrCreateItem(thread, itemId, "fileChange", turnId);
      item.output = (item.output || "") + (params.delta || "");
      thread.updatedAt = Date.now();
      emitEvent("item/fileChange/outputDelta", { threadId, turnId, itemId, delta: params.delta });
      break;
    }
    case "item/fileChange/patchUpdated": {
      const thread = getOrCreateThread(threadId);
      const item = findOrCreateItem(thread, itemId, "fileChange", turnId);
      item.changes = Array.isArray(params.changes) ? params.changes : item.changes;
      thread.updatedAt = Date.now();
      emitEvent("item/fileChange/patchUpdated", {
        threadId,
        turnId,
        itemId,
        changes: item.changes,
      });
      break;
    }
    case "turn/diff/updated": {
      const thread = getOrCreateThread(threadId);
      thread.diff = params.diff || "";
      thread.updatedAt = Date.now();
      emitEvent("turn/diff/updated", { threadId, turnId, diff: thread.diff });
      break;
    }
    case "serverRequest/resolved": {
      const reqId = String(params.requestId);
      const ap = approvals.get(reqId);
      if (ap) {
        approvals.delete(reqId);
        const thread = threads.get(ap.threadId);
        if (thread && listPendingApprovals(thread.id).length === 0 && thread.activeTurnId) {
          thread.status = "running";
        }
        emitEvent("approval/resolved", { requestId: reqId, threadId: ap.threadId });
      }
      break;
    }
    case "error": {
      if (threadId) {
        const thread = getOrCreateThread(threadId);
        thread.lastError = params.error || params;
        thread.updatedAt = Date.now();
      }
      emitEvent("error", { threadId, turnId, error: params.error, willRetry: Boolean(params.willRetry) });
      break;
    }
    case "warning": {
      emitEvent("warning", { threadId, message: params.message });
      break;
    }
    default:
      break;
  }
});

codex.on("serverRequest", ({ id, method, params }) => {
  const approvalMethods = new Set([
    "item/commandExecution/requestApproval",
    "item/fileChange/requestApproval",
    "item/permissions/requestApproval",
    "item/tool/requestUserInput",
    "execCommandApproval",
    "applyPatchApproval",
  ]);
  if (!approvalMethods.has(method)) {
    try {
      codex.respondError(id, -32601, `Unsupported server request method: ${method}`);
    } catch {
      // ignore
    }
    return;
  }

  const requestId = String(id);
  const threadId = params.threadId || params.conversationId || null;
  const turnId = params.turnId || null;
  const itemId = params.itemId || params.callId || null;
  const record = {
    requestId,
    rpcId: id,
    method,
    threadId,
    turnId,
    itemId,
    approvalId: params.approvalId ?? null,
    params,
    createdAt: Date.now(),
  };
  approvals.set(requestId, record);
  if (threadId) {
    const thread = getOrCreateThread(threadId);
    thread.status = "waiting_approval";
    thread.updatedAt = Date.now();
  }
  emitEvent("approval/requested", {
    requestId,
    method,
    threadId,
    turnId,
    itemId,
    approval: {
      requestId,
      method,
      threadId,
      turnId,
      itemId,
      approvalId: record.approvalId,
      params,
      createdAt: record.createdAt,
    },
  });
});

function normalizeDecision(method, decision) {
  if (typeof decision === "object" && decision !== null) return decision;
  const d = String(decision || "accept");
  if (method === "execCommandApproval" || method === "applyPatchApproval") {
    switch (d) {
      case "accept":
      case "approved":
        return "approved";
      case "acceptForSession":
      case "approved_for_session":
        return "approved_for_session";
      case "decline":
      case "denied":
        return { denied: { rejection: "Declined by user" } };
      case "cancel":
      case "abort":
        return "abort";
      default:
        return d;
    }
  }
  switch (d) {
    case "approved":
      return "accept";
    case "approved_for_session":
      return "acceptForSession";
    case "denied":
      return "decline";
    case "abort":
      return "cancel";
    default:
      return d;
  }
}

const completedTurnSummaries = new Map();

function recordCompletedTurn(threadId, turnId, summary) {
  const key = `${threadId}:${turnId}`;
  completedTurnSummaries.set(key, summary);
  if (completedTurnSummaries.size > 200) {
    const oldestKey = completedTurnSummaries.keys().next().value;
    completedTurnSummaries.delete(oldestKey);
  }
}

function waitForTurn(threadId, turnId, timeoutMs = 180000) {
  const key = `${threadId}:${turnId}`;
  if (completedTurnSummaries.has(key)) {
    return Promise.resolve(completedTurnSummaries.get(key));
  }
  return new Promise((resolve, reject) => {
    let set = turnWaiters.get(key);
    if (!set) {
      set = new Set();
      turnWaiters.set(key, set);
    }
    const entry = {
      resolve: (summary) => resolve(summary),
      reject: (err) => reject(err),
      timer: null,
    };
    if (timeoutMs > 0) {
      entry.timer = setTimeout(() => {
        set.delete(entry);
        if (set.size === 0) turnWaiters.delete(key);
        const thread = threads.get(threadId);
        const summary = thread
          ? buildTurnSummary(thread, { id: turnId, status: "running", error: null }, { timedOut: true })
          : {
              threadId,
              turnId,
              status: "running",
              timedOut: true,
              text: "",
              pendingApprovals: listPendingApprovals(threadId),
            };
        resolve(summary);
      }, timeoutMs);
      entry.timer.unref();
    }
    set.add(entry);
  });
}

async function hydrateThreadTurns(thread, rawThread, initialTurnsPage = null) {
  if (!thread || thread.items.length > 0) return;
  let turns = Array.isArray(rawThread?.turns) && rawThread.turns.length > 0 ? rawThread.turns : null;
  if (!turns && Array.isArray(initialTurnsPage?.data) && initialTurnsPage.data.length > 0) {
    turns = [...initialTurnsPage.data].reverse();
  }
  if (!turns) {
    try {
      const pageRes = await codex.threadTurnsList({
        threadId: thread.id,
        ...INITIAL_TURNS_PAGE,
      });
      if (Array.isArray(pageRes?.data) && pageRes.data.length > 0) {
        turns = [...pageRes.data].reverse();
      }
    } catch {
      turns = null;
    }
  }
  if (!turns) return;
  for (const turn of turns) {
    if (Array.isArray(turn.items)) {
      for (const it of turn.items) {
        applyItemSnapshot(thread, turn.id, it, true);
      }
    }
    thread.lastTurnId = turn.id;
    thread.lastTurnStatus = turn.status;
  }
}

function isAuthorized(req, urlObj) {
  const headerToken = req.headers["x-codex-token"];
  const queryToken = urlObj.searchParams.get("token");
  const candidate = typeof headerToken === "string" ? headerToken : queryToken || "";
  if (candidate.length !== token.length) return false;
  return crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(token));
}

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 4 * 1024 * 1024) {
      throw Object.assign(new Error("Request body too large"), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { statusCode: 400 });
  }
}

async function ensureThreadLoaded(threadId, overrides = {}) {
  let thread = threads.get(threadId);
  if (thread) {
    getOrCreateThread(threadId, overrides);
    return thread;
  }
  const resumeParams = {
    threadId,
    initialTurnsPage: INITIAL_TURNS_PAGE,
  };
  if (overrides.cwd) resumeParams.cwd = overrides.cwd;
  if (overrides.model) resumeParams.model = overrides.model;
  if (overrides.sandbox) resumeParams.sandbox = overrides.sandbox;
  if (overrides.approvalPolicy) resumeParams.approvalPolicy = overrides.approvalPolicy;

  const res = await codex.threadResume(resumeParams);
  const t = res.thread || {};
  thread = getOrCreateThread(threadId, {
    cwd: overrides.cwd || res.cwd || t.cwd,
    model: overrides.model || res.model || t.model,
    sandbox: overrides.sandbox || res.sandbox,
    approvalPolicy: overrides.approvalPolicy || res.approvalPolicy,
    effort: overrides.effort !== undefined ? overrides.effort : res.reasoningEffort,
    conversationId: overrides.conversationId,
    autoRelay: overrides.autoRelay,
    preview: t.preview,
    title: overrides.title || t.name || t.preview || threadId,
    gitBranch: t.gitInfo?.branch || null,
    createdAt: t.createdAt ? t.createdAt * 1000 : Date.now(),
  });
  await hydrateThreadTurns(thread, t, res.initialTurnsPage);
  return thread;
}

function buildReviewTarget(body = {}) {
  const mode = body.target || (body.baseBranch ? "branch" : body.commit ? "commit" : body.instructions ? "custom" : "uncommitted");
  if (mode === "branch" || mode === "baseBranch") {
    const branch = String(body.baseBranch || body.branch || "").trim();
    if (!branch) throw Object.assign(new Error("baseBranch is required for branch review"), { statusCode: 400 });
    return { type: "baseBranch", branch };
  }
  if (mode === "commit") {
    const sha = String(body.commit || body.sha || "").trim();
    if (!sha) throw Object.assign(new Error("commit SHA is required for commit review"), { statusCode: 400 });
    return { type: "commit", sha, title: body.commitTitle || body.title || null };
  }
  const extra = typeof body.instructions === "string" ? body.instructions.trim() : "";
  if (mode === "custom") {
    if (!extra) throw Object.assign(new Error("instructions is required for custom review"), { statusCode: 400 });
    return { type: "custom", instructions: extra };
  }
  if (extra) {
    return {
      type: "custom",
      instructions: `Review uncommitted changes (staged, unstaged, and untracked files). Focus on: ${extra}`,
    };
  }
  return { type: "uncommittedChanges" };
}

async function startTurnOnThread(threadId, body) {
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  const hasImages = Array.isArray(body.images) && body.images.length > 0;
  const hasMentions = Array.isArray(body.mentions) && body.mentions.length > 0;
  if (!prompt && !hasImages && !hasMentions) {
    throw Object.assign(new Error("prompt, images, or mentions is required"), { statusCode: 400 });
  }
  const thread = await ensureThreadLoaded(threadId, {
    cwd: body.cwd,
    model: body.model,
    sandbox: body.sandbox,
    approvalPolicy: body.approvalPolicy,
    effort: body.effort,
    conversationId: body.conversationId,
    autoRelay: body.autoRelay,
  });

  const input = buildUserInputs({ prompt: body.prompt, images: body.images, mentions: body.mentions });
  const turnParams = {
    threadId,
    input,
    cwd: body.cwd || thread.cwd,
  };
  const effectiveModel = body.model || thread.model;
  if (effectiveModel) turnParams.model = effectiveModel;
  const effectiveEffort = body.effort ?? thread.effort;
  if (effectiveEffort) turnParams.effort = effectiveEffort;
  const effectiveApproval = body.approvalPolicy || thread.approvalPolicy;
  if (effectiveApproval && effectiveApproval !== "granular") {
    turnParams.approvalPolicy = effectiveApproval;
  }
  const hasExplicitSandbox = Boolean(
    body.sandboxPolicy ||
      body.sandbox ||
      (Array.isArray(body.writableRoots) && body.writableRoots.length > 0) ||
      body.networkAccess !== undefined
  );
  if (hasExplicitSandbox) {
    const sandboxPolicy =
      body.sandboxPolicy ??
      toSandboxPolicy(body.sandbox || thread.sandbox, {
        cwd: turnParams.cwd,
        writableRoots: body.writableRoots,
        networkAccess: body.networkAccess,
      });
    if (sandboxPolicy) turnParams.sandboxPolicy = sandboxPolicy;
  }
  if (body.outputSchema && typeof body.outputSchema === "object") {
    turnParams.outputSchema = body.outputSchema;
  }

  const preGit = await captureGitSnapshot(turnParams.cwd).catch(() => null);
  const res = await codex.turnStart(turnParams);

  const turn = res.turn;
  if (preGit) {
    turnGitBaselines.set(`${threadId}:${turn.id}`, { cwd: turnParams.cwd, snapshot: preGit });
    if (turnGitBaselines.size > 200) {
      const oldestKey = turnGitBaselines.keys().next().value;
      if (oldestKey) turnGitBaselines.delete(oldestKey);
    }
  }
  thread.activeTurnId = turn.id;
  thread.lastTurnId = turn.id;
  thread.status = "running";
  thread.updatedAt = Date.now();

  if (body.wait) {
    const timeoutMs = Number.isFinite(body.timeoutMs) ? body.timeoutMs : 180000;
    return await waitForTurn(threadId, turn.id, timeoutMs);
  }
  return { threadId, turnId: turn.id, status: "running" };
}

async function startReviewOnThread(threadId, body) {
  const target = buildReviewTarget(body);
  const thread = await ensureThreadLoaded(threadId, {
    cwd: body.cwd,
    model: body.model,
    sandbox: body.sandbox,
    approvalPolicy: body.approvalPolicy,
    effort: body.effort,
    conversationId: body.conversationId,
    autoRelay: body.autoRelay,
  });

  const res = await codex.reviewStart({
    threadId,
    target,
    delivery: "inline",
  });
  const turn = res.turn;
  thread.activeTurnId = turn.id;
  thread.lastTurnId = turn.id;
  thread.status = "running";
  thread.updatedAt = Date.now();
  emitEvent("review/started", { threadId, turnId: turn.id, target });

  if (body.wait) {
    const timeoutMs = Number.isFinite(body.timeoutMs) ? body.timeoutMs : 180000;
    return await waitForTurn(threadId, turn.id, timeoutMs);
  }
  return { threadId, turnId: turn.id, status: "running", target };
}

async function handleRequest(req, res) {
  const urlObj = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
  const pathname = urlObj.pathname;

  if (req.method === "GET" && pathname === "/health") {
    return sendJson(res, 200, {
      ok: true,
      version: DAEMON_VERSION,
      pid: process.pid,
      port: serverPort,
      codexReady: codex.ready,
      threadsCount: threads.size,
    });
  }

  if (!isAuthorized(req, urlObj)) {
    return sendJson(res, 401, { error: "Unauthorized" });
  }

  if (req.method === "POST" && pathname === "/api/shutdown") {
    sendJson(res, 200, { ok: true, pid: process.pid, version: DAEMON_VERSION });
    setTimeout(() => {
      shutdown().catch(() => process.exit(0));
    }, 25);
    return;
  }

  if (req.method === "GET" && pathname === "/api/models") {
    const result = await codex.modelList({});
    return sendJson(res, 200, { models: result.data || [] });
  }

  if (req.method === "GET" && pathname === "/api/threads") {
    const includeHistory = urlObj.searchParams.get("history") === "1";
    const includeModels = urlObj.searchParams.get("models") === "1";
    const rawLimit = Number.parseInt(urlObj.searchParams.get("limit") || "25", 10);
    const limit = Math.max(1, Math.min(100, Number.isFinite(rawLimit) ? rawLimit : 25));
    const cwdFilter = urlObj.searchParams.get("cwd") || null;
    const searchTerm = urlObj.searchParams.get("search") || null;
    const archivedParam = urlObj.searchParams.get("archived");
    const archivedFilter = archivedParam === "1" || archivedParam === "true" ? true : archivedParam === "0" ? false : undefined;

    let activeSummaries = getAllThreadSummaries();
    if (cwdFilter) {
      const norm = path.resolve(cwdFilter).toLowerCase();
      activeSummaries = activeSummaries.filter((t) => t.cwd && path.resolve(t.cwd).toLowerCase() === norm);
    }
    if (searchTerm) {
      const q = searchTerm.toLowerCase();
      activeSummaries = activeSummaries.filter(
        (t) =>
          (t.title || "").toLowerCase().includes(q) ||
          (t.preview || "").toLowerCase().includes(q) ||
          t.id.toLowerCase().includes(q)
      );
    }
    const payload = { threads: activeSummaries };

    if (includeHistory) {
      const listParams = { limit };
      if (cwdFilter) listParams.cwd = path.resolve(cwdFilter);
      if (searchTerm) listParams.searchTerm = searchTerm;
      if (archivedFilter !== undefined) listParams.archived = archivedFilter;
      const listRes = await codex.threadList(listParams);
      payload.codexThreads = (listRes.data || []).map(summarizeCodexHistoryThread);
    }
    if (includeModels) {
      const modelsRes = await codex.modelList({});
      payload.models = (modelsRes.data || [])
        .filter((m) => !m.hidden)
        .map((m) => ({
          id: m.model || m.id,
          displayName: m.displayName || m.model || m.id,
          defaultEffort: m.defaultReasoningEffort || null,
          efforts: Array.isArray(m.supportedReasoningEfforts)
            ? m.supportedReasoningEfforts.map((e) => e.reasoningEffort)
            : [],
        }));
    }
    return sendJson(res, 200, payload);
  }

  if (req.method === "POST" && pathname === "/api/threads") {
    const body = await readJsonBody(req);
    let result;
    if (body.threadId) {
      const resumeParams = {
        threadId: body.threadId,
        initialTurnsPage: INITIAL_TURNS_PAGE,
      };
      if (body.cwd) resumeParams.cwd = body.cwd;
      if (body.model) resumeParams.model = body.model;
      if (body.sandbox) resumeParams.sandbox = body.sandbox;
      if (body.approvalPolicy) resumeParams.approvalPolicy = body.approvalPolicy;
      result = await codex.threadResume(resumeParams);
    } else {
      const startParams = {
        cwd: body.cwd || process.cwd(),
      };
      if (body.model) startParams.model = body.model;
      if (body.sandbox) startParams.sandbox = body.sandbox;
      if (body.approvalPolicy) startParams.approvalPolicy = body.approvalPolicy;
      if (body.developerInstructions) startParams.developerInstructions = body.developerInstructions;
      if (body.baseInstructions) startParams.baseInstructions = body.baseInstructions;
      if (body.ephemeral !== undefined) startParams.ephemeral = Boolean(body.ephemeral);
      result = await codex.threadStart(startParams);
    }
    const t = result.thread;
    let title = body.title || t.name || t.preview || t.id;
    if (body.title && typeof body.title === "string" && body.title.trim()) {
      title = body.title.trim();
      await codex.threadSetName({ threadId: t.id, name: title }).catch(() => {});
    }
    const thread = getOrCreateThread(t.id, {
      cwd: body.cwd || result.cwd || t.cwd,
      model: body.model || result.model || t.model,
      sandbox: body.sandbox || result.sandbox,
      approvalPolicy: body.approvalPolicy || result.approvalPolicy,
      effort: body.effort ?? result.reasoningEffort ?? null,
      conversationId: body.conversationId ?? null,
      autoRelay: Boolean(body.autoRelay),
      preview: t.preview,
      title,
      gitBranch: t.gitInfo?.branch || null,
      createdAt: t.createdAt ? t.createdAt * 1000 : Date.now(),
    });
    await hydrateThreadTurns(thread, t, result.initialTurnsPage);
    const summary = serializeThreadSummary(thread);
    emitEvent("thread/created", { threadId: thread.id, thread: summary });
    return sendJson(res, 201, { thread: summary, threadId: thread.id });
  }

  const threadMatch = pathname.match(/^\/api\/threads\/([^/]+)$/);
  if (threadMatch) {
    const threadId = decodeURIComponent(threadMatch[1]);
    if (req.method === "GET") {
      const wantFull = urlObj.searchParams.get("full") === "1";
      const includeItems = urlObj.searchParams.get("includeItems") === "1";
      const includeDiff = urlObj.searchParams.get("includeDiff") === "1";
      const turnLimitRaw = Number.parseInt(urlObj.searchParams.get("turnLimit") || "1", 10);
      const turnLimit = Number.isFinite(turnLimitRaw) && turnLimitRaw > 0 ? turnLimitRaw : 1;

      let thread = threads.get(threadId);
      if (!thread) {
        try {
          const readRes = await codex.threadRead({ threadId, includeTurns: true });
          const t = readRes.thread;
          thread = getOrCreateThread(t.id, {
            cwd: t.cwd,
            model: t.model,
            effort: t.reasoningEffort ?? null,
            preview: t.preview,
            title: t.name || t.preview || t.id,
            gitBranch: t.gitInfo?.branch || null,
            createdAt: t.createdAt ? t.createdAt * 1000 : Date.now(),
          });
          await hydrateThreadTurns(thread, t, null);
        } catch {
          return sendJson(res, 404, { error: `Thread not found: ${threadId}` });
        }
      }
      if (wantFull) {
        return sendJson(res, 200, serializeThreadFull(thread));
      }
      return sendJson(res, 200, serializeThreadCompactStatus(thread, { includeItems, includeDiff, turnLimit }));
    }
    if (req.method === "PATCH") {
      const thread = threads.get(threadId);
      if (!thread) return sendJson(res, 404, { error: `Thread not found: ${threadId}` });
      const body = await readJsonBody(req);
      if (body.conversationId !== undefined) thread.conversationId = body.conversationId;
      if (body.autoRelay !== undefined) thread.autoRelay = Boolean(body.autoRelay);
      if (body.model !== undefined) thread.model = body.model;
      if (body.sandbox !== undefined) thread.sandbox = normalizeSandboxMode(body.sandbox);
      if (body.approvalPolicy !== undefined) thread.approvalPolicy = body.approvalPolicy || null;
      if (body.effort !== undefined) thread.effort = body.effort;
      if (typeof body.title === "string" && body.title.trim()) {
        const nextTitle = body.title.trim();
        await codex.threadSetName({ threadId, name: nextTitle }).catch(() => {});
        thread.title = nextTitle;
      }
      thread.updatedAt = Date.now();
      const summary = serializeThreadSummary(thread);
      emitEvent("thread/updated", { threadId, thread: summary });
      return sendJson(res, 200, { thread: summary });
    }
  }

  const turnsMatch = pathname.match(/^\/api\/threads\/([^/]+)\/turns$/);
  if (req.method === "POST" && turnsMatch) {
    const threadId = decodeURIComponent(turnsMatch[1]);
    const body = await readJsonBody(req);
    const result = await startTurnOnThread(threadId, body);
    return sendJson(res, 200, result);
  }

  const reviewMatch = pathname.match(/^\/api\/threads\/([^/]+)\/review$/);
  if (req.method === "POST" && reviewMatch) {
    const threadId = decodeURIComponent(reviewMatch[1]);
    const body = await readJsonBody(req);
    const result = await startReviewOnThread(threadId, body);
    return sendJson(res, 200, result);
  }

  const manageMatch = pathname.match(/^\/api\/threads\/([^/]+)\/manage$/);
  if (req.method === "POST" && manageMatch) {
    const threadId = decodeURIComponent(manageMatch[1]);
    const body = await readJsonBody(req);
    const action = String(body.action || "").trim();
    if (!action) return sendJson(res, 400, { error: "action is required" });

    if (action === "fork") {
      const parent = threads.get(threadId);
      const forkParams = { threadId, excludeTurns: true };
      if (body.cwd) forkParams.cwd = body.cwd;
      if (body.model) forkParams.model = body.model;
      if (body.sandbox) forkParams.sandbox = body.sandbox;
      if (body.approvalPolicy) forkParams.approvalPolicy = body.approvalPolicy;
      if (body.developerInstructions) forkParams.developerInstructions = body.developerInstructions;
      const forkRes = await codex.threadFork(forkParams);
      const t = forkRes.thread;
      let title = typeof body.title === "string" && body.title.trim() ? body.title.trim() : t.name || (parent ? `${parent.title} (分支)` : t.preview || t.id);
      if (title) {
        await codex.threadSetName({ threadId: t.id, name: title }).catch(() => {});
      }
      const forked = getOrCreateThread(t.id, {
        cwd: body.cwd || forkRes.cwd || t.cwd,
        model: body.model || forkRes.model || t.model,
        sandbox: body.sandbox || forkRes.sandbox,
        approvalPolicy: body.approvalPolicy || forkRes.approvalPolicy,
        effort: body.effort ?? forkRes.reasoningEffort ?? parent?.effort ?? null,
        conversationId: body.conversationId ?? parent?.conversationId ?? null,
        autoRelay: body.autoRelay !== undefined ? Boolean(body.autoRelay) : Boolean(parent?.autoRelay),
        preview: t.preview,
        title,
        gitBranch: t.gitInfo?.branch || null,
        createdAt: t.createdAt ? t.createdAt * 1000 : Date.now(),
      });
      await hydrateThreadTurns(forked, t, null);
      const summary = serializeThreadSummary(forked);
      emitEvent("thread/created", { threadId: forked.id, thread: summary, forkedFromId: threadId });
      return sendJson(res, 200, { ok: true, action: "fork", sourceThreadId: threadId, threadId: forked.id, thread: summary });
    }

    if (action === "rename") {
      const title = String(body.title || body.name || "").trim();
      if (!title) return sendJson(res, 400, { error: "title is required for rename" });
      await codex.threadSetName({ threadId, name: title });
      const thread = getOrCreateThread(threadId);
      thread.title = title;
      thread.updatedAt = Date.now();
      emitEvent("thread/name/updated", { threadId, threadName: title });
      return sendJson(res, 200, { ok: true, action: "rename", threadId, title });
    }

    if (action === "compact") {
      await ensureThreadLoaded(threadId);
      await codex.threadCompactStart({ threadId });
      emitEvent("thread/compactRequested", { threadId });
      return sendJson(res, 200, { ok: true, action: "compact", threadId });
    }

    if (action === "archive") {
      await codex.threadArchive({ threadId });
      const thread = threads.get(threadId);
      if (thread) {
        thread.archived = true;
        thread.updatedAt = Date.now();
      }
      emitEvent("thread/archived", { threadId });
      return sendJson(res, 200, { ok: true, action: "archive", threadId, archived: true });
    }

    if (action === "unarchive") {
      await codex.threadUnarchive({ threadId });
      const thread = threads.get(threadId);
      if (thread) {
        thread.archived = false;
        thread.updatedAt = Date.now();
      }
      emitEvent("thread/unarchived", { threadId });
      return sendJson(res, 200, { ok: true, action: "unarchive", threadId, archived: false });
    }

    return sendJson(res, 400, { error: `Unsupported action: ${action}` });
  }

  const steerMatch = pathname.match(/^\/api\/threads\/([^/]+)\/steer$/);
  if (req.method === "POST" && steerMatch) {
    const threadId = decodeURIComponent(steerMatch[1]);
    const body = await readJsonBody(req);
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    const hasImages = Array.isArray(body.images) && body.images.length > 0;
    const hasMentions = Array.isArray(body.mentions) && body.mentions.length > 0;
    if (!prompt && !hasImages && !hasMentions) {
      return sendJson(res, 400, { error: "prompt, images, or mentions is required" });
    }
    const thread = threads.get(threadId);
    if (thread && thread.activeTurnId) {
      const steerRes = await codex.turnSteer({
        threadId,
        expectedTurnId: thread.activeTurnId,
        input: buildUserInputs({ prompt: body.prompt, images: body.images, mentions: body.mentions }),
      });
      emitEvent("turn/steered", { threadId, turnId: steerRes.turnId, prompt });
      if (body.wait) {
        const timeoutMs = Number.isFinite(body.timeoutMs) ? body.timeoutMs : 180000;
        return sendJson(res, 200, await waitForTurn(threadId, steerRes.turnId, timeoutMs));
      }
      return sendJson(res, 200, {
        threadId,
        turnId: steerRes.turnId,
        steered: true,
        status: "running",
      });
    }
    const result = await startTurnOnThread(threadId, body);
    return sendJson(res, 200, { ...result, steered: false });
  }

  const interruptMatch = pathname.match(/^\/api\/threads\/([^/]+)\/interrupt$/);
  if (req.method === "POST" && interruptMatch) {
    const threadId = decodeURIComponent(interruptMatch[1]);
    const body = await readJsonBody(req);
    const thread = threads.get(threadId);
    const turnId = body.turnId || thread?.activeTurnId;
    if (!turnId) {
      return sendJson(res, 409, { error: "No active turn to interrupt" });
    }
    await codex.turnInterrupt({ threadId, turnId });
    emitEvent("turn/interruptRequested", { threadId, turnId });
    return sendJson(res, 200, { ok: true, threadId, turnId });
  }

  const approvalMatch = pathname.match(/^\/api\/approvals\/([^/]+)$/);
  if (req.method === "POST" && approvalMatch) {
    const requestId = decodeURIComponent(approvalMatch[1]);
    const ap = approvals.get(requestId);
    if (!ap) return sendJson(res, 404, { error: `Pending approval not found: ${requestId}` });
    const body = await readJsonBody(req);
    if (ap.method === "item/tool/requestUserInput") {
      codex.respond(ap.rpcId, { answers: body.answers || {} });
    } else if (ap.method === "item/permissions/requestApproval") {
      const accepted = body.decision === "accept" || body.decision === "acceptForSession";
      codex.respond(ap.rpcId, {
        permissions: accepted ? (ap.params?.permissions || {}) : {},
        scope: body.decision === "acceptForSession" ? "session" : "turn",
      });
    } else {
      codex.respond(ap.rpcId, { decision: normalizeDecision(ap.method, body.decision) });
    }
    approvals.delete(requestId);
    const thread = ap.threadId ? threads.get(ap.threadId) : null;
    if (thread && listPendingApprovals(thread.id).length === 0) {
      thread.status = thread.activeTurnId ? "running" : "idle";
      thread.updatedAt = Date.now();
    }
    emitEvent("approval/resolved", {
      requestId,
      threadId: ap.threadId,
      decision: body.decision ?? null,
    });
    return sendJson(res, 200, { ok: true, requestId, threadId: ap.threadId });
  }

  if (req.method === "GET" && pathname === "/api/poll") {
    const rawCursor = Number.parseInt(urlObj.searchParams.get("cursor") || "0", 10);
    const cursor = Number.isFinite(rawCursor) && rawCursor >= 0 ? rawCursor : 0;
    const rawWait = Number.parseInt(urlObj.searchParams.get("waitMs") || "10000", 10);
    const waitMs = Math.max(0, Math.min(30000, Number.isFinite(rawWait) ? rawWait : 10000));
    const threadId = urlObj.searchParams.get("threadId") || null;

    if (seq > cursor || cursor > seq || waitMs === 0) {
      return sendJson(res, 200, buildPollPayload(cursor, threadId));
    }

    const payload = await new Promise((resolve) => {
      const waiter = {
        cursor,
        threadId,
        resolve,
        timer: null,
      };
      waiter.timer = setTimeout(() => {
        pollWaiters.delete(waiter);
        resolve(buildPollPayload(cursor, threadId));
      }, waitMs);
      waiter.timer.unref();
      pollWaiters.add(waiter);
      req.on("close", () => {
        if (pollWaiters.delete(waiter)) {
          clearTimeout(waiter.timer);
          resolve(null);
        }
      });
    });
    if (!payload || res.writableEnded) return;
    return sendJson(res, 200, payload);
  }

  if (req.method === "GET" && pathname === "/api/events") {
    const threadId = urlObj.searchParams.get("threadId") || null;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    });
    const snapshot = {
      cursor: seq,
      threads: getAllThreadSummaries(),
      pendingApprovals: listPendingApprovals(threadId),
    };
    res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
    const client = { res, threadId };
    sseClients.add(client);
    const heartbeat = setInterval(() => {
      if (res.writableEnded) return;
      try {
        res.write(": keepalive\n\n");
      } catch {
        // ignore
      }
    }, 15000);
    heartbeat.unref();
    req.on("close", () => {
      clearInterval(heartbeat);
      sseClients.delete(client);
    });
    return;
  }

  return sendJson(res, 404, { error: "Not found" });
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    const status = err?.statusCode || 500;
    if (!res.headersSent) {
      sendJson(res, status, { error: err?.message || "Internal error" });
    } else if (!res.writableEnded) {
      res.end();
    }
  });
});

function writeDaemonInfoAtomic(info) {
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  const tmpPath = `${DAEMON_INFO_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(info, null, 2), "utf8");
  fs.renameSync(tmpPath, DAEMON_INFO_PATH);
}

function cleanupDaemonInfo() {
  try {
    const raw = fs.readFileSync(DAEMON_INFO_PATH, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed?.pid === process.pid) {
      fs.unlinkSync(DAEMON_INFO_PATH);
    }
  } catch {
    // ignore
  }
}

async function shutdown() {
  for (const w of pollWaiters) {
    clearTimeout(w.timer);
    try {
      w.resolve(null);
    } catch {
      // ignore
    }
  }
  pollWaiters.clear();
  for (const c of sseClients) {
    try {
      c.res.end();
    } catch {
      // ignore
    }
  }
  sseClients.clear();
  cleanupDaemonInfo();
  try {
    await codex.stop();
  } catch {
    // ignore
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  serverPort = typeof addr === "object" && addr ? addr.port : 0;
  writeDaemonInfoAtomic({
    port: serverPort,
    token,
    pid: process.pid,
    startedAt,
  });
  codex.start().catch((err) => {
    process.stderr.write(`[codex-daemon] initial codex start failed: ${err?.message || err}\n`);
  });
});
