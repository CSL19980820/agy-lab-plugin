import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const DEFAULT_GIT_TIMEOUT_MS = 2000;
const MAX_TOUCHED_PATHS = 50;
const MAX_STATUS_LINES = 40;

async function runGit(cwd, args, timeoutMs = DEFAULT_GIT_TIMEOUT_MS) {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      encoding: "utf8",
    });
    return { ok: true, stdout: String(stdout ?? "") };
  } catch (err) {
    return { ok: false, stdout: String(err?.stdout ?? ""), err };
  }
}

export function parseGitStatusPorcelain(stdout) {
  const entries = new Map();
  const lines = [];
  const rawLines = String(stdout ?? "").split(/\r?\n/);
  for (const rawLine of rawLines) {
    if (!rawLine || rawLine.length < 4) continue;
    const code = rawLine.slice(0, 2);
    const rest = rawLine.slice(3).trim();
    if (!rest) continue;
    const arrowIdx = rest.lastIndexOf(" -> ");
    const normalizedPath = arrowIdx >= 0 ? rest.slice(arrowIdx + 4).trim() : rest;
    entries.set(normalizedPath, { code, raw: rawLine });
    lines.push(rawLine);
  }
  return { entries, lines };
}

export async function captureGitSnapshot(cwd, options = {}) {
  if (!cwd || typeof cwd !== "string") return null;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_GIT_TIMEOUT_MS;

  const inside = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"], timeoutMs);
  if (!inside.ok) {
    if (inside.err?.code === "ENOENT") return null;
    return { isGitRepo: false };
  }
  if (inside.stdout.trim() !== "true") {
    return { isGitRepo: false };
  }

  const [branchRes, headRes, statusRes] = await Promise.all([
    runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], timeoutMs),
    runGit(cwd, ["rev-parse", "--verify", "HEAD"], timeoutMs),
    runGit(cwd, ["-c", "core.quotepath=false", "status", "--porcelain=v1"], timeoutMs),
  ]);

  let branch = branchRes.ok ? branchRes.stdout.trim() : null;
  if (!branch) {
    const sym = await runGit(cwd, ["symbolic-ref", "--short", "HEAD"], timeoutMs);
    branch = sym.ok ? sym.stdout.trim() || null : null;
  }

  const head = headRes.ok ? headRes.stdout.trim() || null : null;
  const parsed = statusRes.ok
    ? parseGitStatusPorcelain(statusRes.stdout)
    : { entries: new Map(), lines: [] };

  return {
    isGitRepo: true,
    branch,
    head,
    hasInitialCommit: Boolean(head),
    entries: parsed.entries,
    lines: parsed.lines,
  };
}

export function buildGitAudit(before, after) {
  if (!after) return null;
  if (!after.isGitRepo) {
    return { isGitRepo: false };
  }

  const beforeValid = Boolean(before && before.isGitRepo);
  const beforeEntries = beforeValid && before.entries instanceof Map ? before.entries : new Map();
  const afterEntries = after.entries instanceof Map ? after.entries : new Map();
  const afterLines = Array.isArray(after.lines) ? after.lines : [];

  const headBefore = beforeValid ? (before.head ?? null) : null;
  const headAfter = after.head ?? null;
  const headChanged = Boolean(beforeValid && headBefore !== headAfter);

  const touched = [];
  for (const [filePath, info] of afterEntries.entries()) {
    const prev = beforeEntries.get(filePath);
    if (!prev || prev.code !== info.code) {
      touched.push(filePath);
    }
  }
  for (const filePath of beforeEntries.keys()) {
    if (!afterEntries.has(filePath)) {
      touched.push(filePath);
    }
  }
  touched.sort();

  const touchedPaths = touched.slice(0, MAX_TOUCHED_PATHS);
  const touchedTruncated = Math.max(0, touched.length - touchedPaths.length);
  const statusShort = afterLines.slice(0, MAX_STATUS_LINES);
  const statusTruncated = Math.max(0, afterLines.length - statusShort.length);

  const audit = {
    isGitRepo: true,
    branch: after.branch || null,
    hasInitialCommit: Boolean(after.hasInitialCommit),
    headBefore,
    headAfter,
    headChanged,
    preExistingDirtyCount: beforeEntries.size,
    dirtyCount: afterEntries.size,
    touchedPaths,
    statusShort,
  };
  if (touchedTruncated > 0) audit.touchedTruncated = touchedTruncated;
  if (statusTruncated > 0) audit.statusTruncated = statusTruncated;
  return audit;
}
