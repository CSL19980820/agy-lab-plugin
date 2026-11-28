import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DAEMON_VERSION = "0.3.0";

export function getRuntimeDir() {
  return (
    process.env.AGY_LAB_CODEX_RUNTIME_DIR ||
    path.join(
      process.env.AGY_LAB_DATA_DIR || path.join(os.homedir(), ".gemini", "agy-lab-data"),
      "codex-runtime"
    )
  );
}

function getInfoPath() {
  return path.join(getRuntimeDir(), "daemon.json");
}

function getLockPath() {
  return path.join(getRuntimeDir(), "daemon.lock");
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export async function getDaemonInfo() {
  try {
    const raw = await fsp.readFile(getInfoPath(), "utf8");
    const info = JSON.parse(raw);
    if (!info || !Number.isInteger(info.port) || typeof info.token !== "string") {
      return null;
    }
    return info;
  } catch {
    return null;
  }
}

async function probeHealth(info, timeoutMs = 1500) {
  if (!info?.port) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data?.ok) return data;
    return null;
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function acquireLock(lockPath, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const fh = await fsp.open(lockPath, "wx");
      await fh.writeFile(JSON.stringify({ pid: process.pid, ts: Date.now() }), "utf8");
      await fh.close();
      return true;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;

      // Check if an already-running daemon became healthy while waiting
      const info = await getDaemonInfo();
      if (info && isPidAlive(info.pid) && (await probeHealth(info, 800))) {
        return false;
      }

      // Clean stale lock if owner died or lock is older than 15s
      try {
        const raw = await fsp.readFile(lockPath, "utf8");
        const lockData = JSON.parse(raw);
        const age = Date.now() - (lockData?.ts || 0);
        if (age > 15000 || (lockData?.pid && !isPidAlive(lockData.pid))) {
          await fsp.unlink(lockPath).catch(() => {});
          continue;
        }
      } catch {
        // Lock file may have just been removed or partially written
      }
      await sleep(100);
    }
  }
  throw new Error("Timed out waiting for codex daemon lock");
}

function spawnDetachedDaemon(runtimeDir) {
  const daemonPath = path.join(__dirname, "daemon.mjs");
  const logPath = path.join(runtimeDir, "daemon.log");
  const logFd = fs.openSync(logPath, "a");
  try {
    const child = spawn(process.execPath, [daemonPath], {
      detached: true,
      windowsHide: true,
      shell: false,
      stdio: ["ignore", logFd, logFd],
      env: { ...process.env },
    });
    child.unref();
    return child.pid;
  } finally {
    fs.closeSync(logFd);
  }
}

let inFlightEnsure = null;

export async function ensureDaemon() {
  if (inFlightEnsure) return inFlightEnsure;
  inFlightEnsure = ensureDaemonImpl();
  try {
    return await inFlightEnsure;
  } finally {
    inFlightEnsure = null;
  }
}

async function ensureDaemonImpl() {
  const existing = await getDaemonInfo();
  if (existing && isPidAlive(existing.pid)) {
    const health = await probeHealth(existing);
    if (health) return existing;
  }

  const runtimeDir = getRuntimeDir();
  await fsp.mkdir(runtimeDir, { recursive: true });
  const lockPath = getLockPath();

  const acquired = await acquireLock(lockPath);
  if (!acquired) {
    const info = await getDaemonInfo();
    if (info && (await probeHealth(info))) return info;
  }

  try {
    const recheck = await getDaemonInfo();
    if (recheck && isPidAlive(recheck.pid) && (await probeHealth(recheck))) {
      return recheck;
    }

    const spawnedPid = spawnDetachedDaemon(runtimeDir);
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const info = await getDaemonInfo();
      if (info && info.pid === spawnedPid && (await probeHealth(info, 1000))) {
        return info;
      }
      if (info && isPidAlive(info.pid) && (await probeHealth(info, 1000))) {
        return info;
      }
      await sleep(100);
    }
    throw new Error("Timed out waiting for codex daemon /health");
  } finally {
    if (acquired) {
      await fsp.unlink(lockPath).catch(() => {});
    }
  }
}

function inferTimeoutMs(reqPath, body, explicitTimeoutMs) {
  if (Number.isFinite(explicitTimeoutMs) && explicitTimeoutMs > 0) return explicitTimeoutMs;
  let maxMs = 30000;
  if (body && Number.isFinite(body.timeoutMs)) {
    maxMs = Math.max(maxMs, body.timeoutMs + 15000);
  }
  const waitMatch = /[?&]waitMs=(\d+)/.exec(reqPath);
  if (waitMatch) {
    maxMs = Math.max(maxMs, Number.parseInt(waitMatch[1], 10) + 10000);
  }
  return maxMs;
}

export async function daemonRequest(method, reqPath, body = undefined, options = {}) {
  const timeoutMs = inferTimeoutMs(reqPath, body, options.timeoutMs);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const info = await ensureDaemon();
    const url = `http://127.0.0.1:${info.port}${reqPath.startsWith("/") ? reqPath : `/${reqPath}`}`;
    const headers = { "x-codex-token": info.token };
    let serializedBody;
    if (body !== undefined) {
      headers["content-type"] = "application/json; charset=utf-8";
      serializedBody = JSON.stringify(body);
    }

    let res;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: serializedBody,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (attempt === 0 && err?.name !== "TimeoutError") {
        // Daemon may have exited right before request; re-probe/restart once.
        continue;
      }
      throw err;
    }

    const text = await res.text();
    let parsed;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = { raw: text };
    }

    if (!res.ok) {
      const err = new Error(parsed?.error || `Daemon HTTP ${res.status} on ${method} ${reqPath}`);
      err.status = res.status;
      err.body = parsed;
      throw err;
    }
    return parsed;
  }
  throw new Error(`Failed daemon request: ${method} ${reqPath}`);
}

export async function shutdownDaemon() {
  const info = await getDaemonInfo();
  if (!info || !isPidAlive(info.pid)) return false;
  const health = await probeHealth(info, 1000);
  if (!health) return false;
  try {
    await fetch(`http://127.0.0.1:${info.port}/api/shutdown`, {
      method: "POST",
      headers: {
        "x-codex-token": info.token,
        "content-type": "application/json; charset=utf-8",
      },
      body: "{}",
      signal: AbortSignal.timeout(3000),
    });
    return true;
  } catch {
    return false;
  }
}
