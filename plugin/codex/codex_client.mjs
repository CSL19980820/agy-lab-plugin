import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";

function fileExistsSync(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function getCodexFallbackCandidates(
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir()
) {
  const candidates = [];
  if (platform === "win32") {
    if (homeDir) {
      candidates.push(path.win32.join(homeDir, ".local", "bin", "codex.exe"));
    }
    if (env?.LOCALAPPDATA) {
      candidates.push(path.win32.join(env.LOCALAPPDATA, "Programs", "OpenAI", "Codex", "bin", "codex.exe"));
    }
    if (homeDir) {
      candidates.push(path.win32.join(homeDir, ".codex", "packages", "standalone", "current", "bin", "codex.exe"));
    }
    if (env?.APPDATA) {
      candidates.push(path.win32.join(env.APPDATA, "npm", "codex.cmd"));
    }
  } else if (homeDir) {
    candidates.push(path.posix.join(homeDir, ".local", "bin", "codex"));
    candidates.push(path.posix.join(homeDir, ".codex", "packages", "standalone", "current", "bin", "codex"));
  }
  return candidates;
}

export function resolveCodexCommand(codexPath, options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const homeDir = options.homeDir || os.homedir();
  const exists = options.exists || fileExistsSync;
  const raw = String(codexPath || env.CODEX_BIN || "codex").trim() || "codex";
  const hasSep = /[\\/]/.test(raw);

  if (platform !== "win32") {
    if (!hasSep) {
      const pathEntries = (env.PATH || "").split(":").filter(Boolean);
      for (const dir of pathEntries) {
        const candidate = path.posix.join(dir, raw);
        if (exists(candidate)) {
          return { command: candidate, prefixArgs: [] };
        }
      }
      if (raw === "codex") {
        for (const candidate of getCodexFallbackCandidates(platform, env, homeDir)) {
          if (exists(candidate)) {
            return { command: candidate, prefixArgs: [] };
          }
        }
      }
    }
    return { command: raw, prefixArgs: [] };
  }

  const ext = path.win32.extname(raw).toLowerCase();
  let resolved = raw;
  let foundInPath = false;

  if (!hasSep && !ext) {
    const pathEntries = (env.PATH || "").split(";").filter(Boolean);
    const pathext = (env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
      .split(";")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);
    const orderedExts = [
      ".exe",
      ".com",
      ...pathext.filter((e) => e !== ".exe" && e !== ".com"),
    ];

    outer: for (const dir of pathEntries) {
      for (const candidateExt of orderedExts) {
        const candidate = path.win32.join(dir, `${raw}${candidateExt}`);
        if (exists(candidate)) {
          resolved = candidate;
          foundInPath = true;
          break outer;
        }
      }
      const exactCandidate = path.win32.join(dir, raw);
      if (exists(exactCandidate)) {
        resolved = exactCandidate;
        foundInPath = true;
        break;
      }
    }

    if (!foundInPath && raw.toLowerCase() === "codex") {
      for (const candidate of getCodexFallbackCandidates(platform, env, homeDir)) {
        if (exists(candidate)) {
          resolved = candidate;
          break;
        }
      }
    }
  } else if (!ext) {
    for (const candidateExt of [".exe", ".cmd", ".bat"]) {
      if (exists(`${raw}${candidateExt}`)) {
        resolved = `${raw}${candidateExt}`;
        break;
      }
    }
  }

  const finalExt = path.win32.extname(resolved).toLowerCase();
  if (finalExt === ".cmd" || finalExt === ".bat") {
    const comspec = env.ComSpec || "cmd.exe";
    return { command: comspec, prefixArgs: ["/d", "/s", "/c", resolved] };
  }
  return { command: resolved, prefixArgs: [] };
}

function normalizeFsOrUriPath(input) {
  const s = String(input ?? "").trim();
  if (!s.startsWith("file://")) return s;
  try {
    const parsed = new URL(s);
    let p = decodeURIComponent(parsed.pathname || "");
    if (/^\/[A-Za-z]:\//.test(p)) {
      p = p.slice(1);
    }
    return p;
  } catch {
    return s.replace(/^file:\/\/\/?/, "");
  }
}

export function formatTextInput(text) {
  return [{ type: "text", text: String(text ?? ""), text_elements: [] }];
}

export function buildUserInputs({ prompt, images, mentions } = {}) {
  const inputs = [];
  if (typeof prompt === "string" && prompt.trim()) {
    inputs.push({ type: "text", text: prompt, text_elements: [] });
  }
  if (Array.isArray(images)) {
    for (const img of images) {
      if (typeof img !== "string" || !img.trim()) continue;
      const trimmed = img.trim();
      if (/^(https?:|data:)/i.test(trimmed)) {
        inputs.push({ type: "image", url: trimmed });
      } else {
        inputs.push({ type: "localImage", path: normalizeFsOrUriPath(trimmed) });
      }
    }
  }
  if (Array.isArray(mentions)) {
    for (const entry of mentions) {
      if (!entry) continue;
      const rawPath = typeof entry === "string" ? entry : entry.path;
      if (typeof rawPath !== "string" || !rawPath.trim()) continue;
      const fsPath = normalizeFsOrUriPath(rawPath);
      const name =
        (typeof entry === "object" && typeof entry.name === "string" && entry.name.trim()) ||
        path.basename(fsPath) ||
        fsPath;
      inputs.push({ type: "mention", name, path: fsPath });
    }
  }
  return inputs;
}

export function normalizeSandboxMode(sandbox) {
  if (!sandbox) return null;
  if (typeof sandbox === "string") {
    switch (sandbox) {
      case "read-only":
      case "readOnly":
        return "read-only";
      case "workspace-write":
      case "workspaceWrite":
        return "workspace-write";
      case "danger-full-access":
      case "dangerFullAccess":
        return "danger-full-access";
      case "external-sandbox":
      case "externalSandbox":
        return "external-sandbox";
      default:
        return sandbox;
    }
  }
  if (typeof sandbox === "object" && typeof sandbox.type === "string") {
    return normalizeSandboxMode(sandbox.type);
  }
  return null;
}

export function toSandboxPolicy(sandbox, options = {}) {
  const hasRoots = Array.isArray(options.writableRoots) && options.writableRoots.length > 0;
  const hasNet = options.networkAccess !== undefined;
  if (!sandbox && !hasRoots && !hasNet) return undefined;
  if (typeof sandbox === "object" && sandbox.type) return sandbox;

  const effective = sandbox || "workspace-write";
  switch (effective) {
    case "read-only":
      return { type: "readOnly", networkAccess: Boolean(options.networkAccess ?? false) };
    case "workspace-write": {
      const seen = new Set();
      const writableRoots = [];
      for (const candidate of [options.cwd, ...(options.writableRoots || [])]) {
        if (typeof candidate !== "string" || !candidate.trim()) continue;
        const abs = path.resolve(normalizeFsOrUriPath(candidate));
        if (!seen.has(abs)) {
          seen.add(abs);
          writableRoots.push(abs);
        }
      }
      return {
        type: "workspaceWrite",
        writableRoots,
        networkAccess: Boolean(options.networkAccess ?? false),
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      };
    }
    case "danger-full-access":
      return { type: "dangerFullAccess" };
    default:
      return undefined;
  }
}

export class CodexClient extends EventEmitter {
  #codexPath;
  #clientInfo;
  #capabilities;
  #requestTimeoutMs;
  #proc = null;
  #nextId = 0;
  #pending = new Map();
  #stdoutBuffer = "";
  #stderrTail = [];
  #startPromise = null;
  #stopping = false;
  ready = false;

  constructor(options = {}) {
    super();
    this.#codexPath = options.codexPath || process.env.CODEX_BIN || "codex";
    this.#clientInfo = options.clientInfo || {
      name: "antigravity-codex-plugin",
      version: "0.3.0",
    };
    this.#capabilities = options.capabilities || { experimentalApi: true };
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 30000;
  }

  isRunning() {
    return Boolean(this.#proc && !this.#proc.killed && this.#proc.exitCode === null);
  }

  async start() {
    if (this.ready && this.isRunning()) return true;
    if (this.#startPromise) return this.#startPromise;
    this.#startPromise = this.#spawnAndInit();
    try {
      return await this.#startPromise;
    } finally {
      this.#startPromise = null;
    }
  }

  async #spawnAndInit() {
    this.#stopping = false;
    this.ready = false;
    this.#stdoutBuffer = "";
    this.#stderrTail = [];

    const { command, prefixArgs } = resolveCodexCommand(this.#codexPath);
    const proc = spawn(command, [...prefixArgs, "app-server", "--listen", "stdio://"], {
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.#proc = proc;

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => this.#onStdoutData(chunk));

    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk) => {
      const lines = chunk.split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        this.#stderrTail.push(line);
        if (this.#stderrTail.length > 50) this.#stderrTail.shift();
        this.emit("stderr", line);
      }
    });

    proc.on("error", (err) => {
      this.#rejectAllPending(err);
      this.ready = false;
      this.emit("transportError", err);
    });

    proc.on("exit", (code, signal) => {
      const detail = this.#stderrTail.length
        ? ` (${this.#stderrTail.slice(-5).join(" | ")})`
        : "";
      this.#rejectAllPending(
        new Error(`codex app-server exited (code=${code}, signal=${signal})${detail}`)
      );
      if (this.#proc === proc) this.#proc = null;
      this.ready = false;
      this.emit("exit", { code, signal, stderr: [...this.#stderrTail] });
    });

    const initResult = await this.#sendRawRequest(
      "initialize",
      {
        clientInfo: this.#clientInfo,
        capabilities: this.#capabilities,
      },
      this.#requestTimeoutMs
    );

    this.notify("initialized");
    this.ready = true;
    this.emit("ready", initResult);
    return initResult;
  }

  async stop() {
    this.#stopping = true;
    this.ready = false;
    const proc = this.#proc;
    this.#proc = null;
    this.#rejectAllPending(new Error("CodexClient stopped"));
    if (!proc) return;
    try {
      proc.stdin.end();
    } catch {
      // ignore
    }
    await new Promise((resolve) => {
      if (proc.exitCode !== null) return resolve();
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 1500);
      timer.unref();
      proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        proc.kill();
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }

  async request(method, params, options = {}) {
    if (!this.ready || !this.isRunning()) {
      if (this.#stopping) throw new Error("CodexClient is stopped");
      await this.start();
    }
    return this.#sendRawRequest(method, params, options.timeoutMs ?? this.#requestTimeoutMs);
  }

  #sendRawRequest(method, params, timeoutMs) {
    if (!this.#proc || !this.#proc.stdin.writable) {
      return Promise.reject(new Error("codex app-server stdin is not writable"));
    }
    const id = ++this.#nextId;
    const payload = params === undefined ? { id, method } : { id, method, params };
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.#pending.delete(id);
              reject(new Error(`Codex RPC timeout (${timeoutMs}ms) for ${method}`));
            }, timeoutMs)
          : null;
      if (timer) timer.unref();
      this.#pending.set(id, { method, resolve, reject, timer });
      try {
        this.#proc.stdin.write(JSON.stringify(payload) + "\n");
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.#pending.delete(id);
        reject(err);
      }
    });
  }

  notify(method, params) {
    if (!this.#proc || !this.#proc.stdin.writable) return false;
    const payload = params === undefined ? { method } : { method, params };
    this.#proc.stdin.write(JSON.stringify(payload) + "\n");
    return true;
  }

  respond(id, result) {
    if (!this.#proc || !this.#proc.stdin.writable) {
      throw new Error("codex app-server stdin is not writable");
    }
    this.#proc.stdin.write(JSON.stringify({ id, result }) + "\n");
  }

  respondError(id, code, message, data) {
    if (!this.#proc || !this.#proc.stdin.writable) {
      throw new Error("codex app-server stdin is not writable");
    }
    const error = data === undefined ? { code, message } : { code, message, data };
    this.#proc.stdin.write(JSON.stringify({ id, error }) + "\n");
  }

  #onStdoutData(chunk) {
    this.#stdoutBuffer += chunk;
    let idx;
    while ((idx = this.#stdoutBuffer.indexOf("\n")) !== -1) {
      const rawLine = this.#stdoutBuffer.slice(0, idx).replace(/\r$/, "");
      this.#stdoutBuffer = this.#stdoutBuffer.slice(idx + 1);
      if (!rawLine.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(rawLine);
      } catch (err) {
        this.emit("parseError", { line: rawLine, error: err });
        continue;
      }
      this.#dispatchMessage(msg);
    }
  }

  #dispatchMessage(msg) {
    if (msg && msg.id !== undefined && !msg.method) {
      const entry = this.#pending.get(msg.id);
      if (!entry) return;
      this.#pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || `Codex RPC error in ${entry.method}`);
        err.code = msg.error.code;
        err.data = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg && msg.id !== undefined && typeof msg.method === "string") {
      this.emit("serverRequest", { id: msg.id, method: msg.method, params: msg.params ?? {}, raw: msg });
      return;
    }

    if (msg && typeof msg.method === "string") {
      this.emit("notification", { method: msg.method, params: msg.params ?? {}, raw: msg });
    }
  }

  #rejectAllPending(err) {
    for (const [id, entry] of this.#pending.entries()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
      this.#pending.delete(id);
    }
  }

  threadStart(params = {}) {
    return this.request("thread/start", params);
  }
  threadResume(params) {
    return this.request("thread/resume", params);
  }
  threadFork(params) {
    return this.request("thread/fork", params);
  }
  threadCompactStart(params) {
    return this.request("thread/compact/start", params);
  }
  threadArchive(params) {
    return this.request("thread/archive", params);
  }
  threadUnarchive(params) {
    return this.request("thread/unarchive", params);
  }
  threadSetName(params) {
    return this.request("thread/name/set", params);
  }
  threadTurnsList(params) {
    return this.request("thread/turns/list", params);
  }
  threadList(params = {}) {
    return this.request("thread/list", params);
  }
  threadRead(params) {
    return this.request("thread/read", params);
  }
  turnStart(params) {
    return this.request("turn/start", params);
  }
  reviewStart(params) {
    return this.request("review/start", params);
  }
  turnSteer(params) {
    return this.request("turn/steer", params);
  }
  turnInterrupt(params) {
    return this.request("turn/interrupt", params);
  }
  modelList(params = {}) {
    return this.request("model/list", params);
  }
}
