import { SidecarApp } from "sidecar_sdk";
import { getDaemonInfo, isPidAlive, daemonRequest } from "../../plugin/codex/daemon_client.mjs";

const app = new SidecarApp();
const relayedEvents = new Set();

function trackRelayed(key) {
  relayedEvents.add(key);
  if (relayedEvents.size > 400) {
    const first = relayedEvents.values().next().value;
    relayedEvents.delete(first);
  }
}

async function relayToConversation(convId, message, title = "AGY Lab · Codex") {
  if (!convId || !message) return null;
  try {
    const data = app.getConversationMetadata(convId);
    const meta = (data?.response?.conversationMetadata || data?.response?.conversation_metadata)?.metadata;
    const opts = { title };
    if (meta?.projectId || meta?.project_id) opts.projectId = meta.projectId || meta.project_id;
    return app.sendMessage(convId, message, opts);
  } catch {
    return app.sendMessage(convId, message, { title });
  }
}

function buildTurnRelay(thread, summary) {
  const tid = thread?.id || summary?.threadId || "unknown";
  const status = summary?.status || thread?.lastTurnStatus || "completed";
  const text = (summary?.text || "").trim();
  const lines = [`[AGY Lab · Codex thread \`${tid}\` — ${status}]`];
  if (text) lines.push("", text.length > 3500 ? `${text.slice(0, 3500)}\n...(truncated)` : text);
  if (summary?.gitAudit?.touchedPaths?.length) {
    lines.push("", `Git touched (${summary.gitAudit.touchedPaths.length}): ${summary.gitAudit.touchedPaths.slice(0, 15).join(", ")}`);
  }
  if (summary?.gitAudit?.headChanged) {
    lines.push("", "⚠️ Git HEAD changed — verify whether Codex ran git commit/reset.");
  }
  return lines.join("\n");
}

function buildApprovalRelay(ev) {
  const ap = ev?.approval || ev;
  const p = ap?.params || {};
  const lines = [
    `[AGY Lab · Codex thread \`${ap?.threadId || "unknown"}\` 待确认操作]`,
    `- 请求 ID: \`${ap?.requestId || ""}\``,
    `- 类型: \`${ap?.method || ""}\``,
  ];
  if (p.command) lines.push(`- 命令: \`${Array.isArray(p.command) ? p.command.join(" ") : p.command}\``);
  if (p.reason) lines.push(`- 原因: ${p.reason}`);
  lines.push("", "可通过 `agylab_codex_approve` 或打开左侧栏 **AGY Lab → Codex 线程** 审批。");
  return lines.join("\n");
}

async function runPassiveRelayLoop() {
  let cursor = null;
  let backoffMs = 2000;

  for (;;) {
    try {
      // Passive check: never spawn codex daemon when idle
      const info = await getDaemonInfo();
      if (!info || !isPidAlive(info.pid)) {
        cursor = null;
        await new Promise((r) => setTimeout(r, 4000));
        continue;
      }

      if (cursor === null) {
        const init = await daemonRequest("GET", "/api/poll?cursor=0&waitMs=0", undefined, { timeoutMs: 8000 });
        cursor = Number.isInteger(init?.cursor) ? init.cursor : 0;
        backoffMs = 1500;
        continue;
      }

      const poll = await daemonRequest("GET", `/api/poll?cursor=${cursor}&waitMs=20000`, undefined, {
        timeoutMs: 30000,
      });
      backoffMs = 1500;
      if (Number.isInteger(poll?.cursor)) cursor = poll.cursor;

      const threadMap = new Map((poll?.threads || []).map((t) => [t.id, t]));
      for (const ev of poll?.events || []) {
        if (!ev?.threadId) continue;
        const thread = threadMap.get(ev.threadId);
        if (!thread?.conversationId || !thread?.autoRelay) continue;

        if (ev.type === "turn/completed") {
          const key = `turn:${ev.threadId}:${ev.turnId || ev.seq}`;
          if (relayedEvents.has(key)) continue;
          trackRelayed(key);
          await relayToConversation(thread.conversationId, buildTurnRelay(thread, ev.summary)).catch(() => {});
        } else if (ev.type === "approval/requested" && ev.requestId) {
          const key = `approval:${ev.requestId}`;
          if (relayedEvents.has(key)) continue;
          trackRelayed(key);
          await relayToConversation(thread.conversationId, buildApprovalRelay(ev), "AGY Lab · Codex 待确认").catch(() => {});
        }
      }
    } catch {
      cursor = null;
      await new Promise((r) => setTimeout(r, backoffMs));
      backoffMs = Math.min(15000, backoffMs * 2);
    }
  }
}

await app.run();
runPassiveRelayLoop().catch(() => {});
