#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
const { checkForUpdates, getVersionInfo } = require("../plugin/version.cjs");

const DEFAULT_TARGET = path.join(os.homedir(), ".gemini", "config", "plugins", "agy-lab");
const DEFAULT_DATA_DIR = path.join(os.homedir(), ".gemini", "agy-lab-data");

const BUNDLE_ENTRIES = [
  "mcp_config.json",
  "hooks.json",
  "LICENSE",
  "NOTICE.md",
  "CHANGELOG.md",
  "assets",
  "rules",
  "skills",
  "agents",
  "hooks",
  "plugin",
  "sidecars",
  "lab",
  "plugin.json",
];

function parseArgs(argv) {
  const args = { cmd: "install", target: DEFAULT_TARGET, purgeData: false, repoSlug: "", remote: false };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--target" && argv[i + 1]) args.target = path.resolve(argv[++i]);
    else if (token === "--repo" && argv[i + 1]) args.repoSlug = argv[++i];
    else if (token === "--remote") args.remote = true;
    else if (token === "--purge-data") args.purgeData = true;
    else if (token === "-h" || token === "--help") args.cmd = "help";
    else if (!token.startsWith("-")) positional.push(token);
  }
  if (positional[0]) args.cmd = positional[0];
  return args;
}

function ensureWorkbenchBuilt() {
  const bundle = path.join(REPO_ROOT, "plugin", "dist", "workbench.html");
  const buildScript = path.join(REPO_ROOT, "ui", "build.mjs");
  if (fs.existsSync(buildScript)) {
    const res = spawnSync(process.execPath, [buildScript], {
      cwd: REPO_ROOT,
      stdio: "inherit",
      windowsHide: true,
    });
    if (res.status !== 0) {
      throw new Error("Failed to build MCP App workbench bundle (ui/build.mjs).");
    }
  }
  if (!fs.existsSync(bundle)) {
    throw new Error(`Missing built MCP App bundle: ${bundle}`);
  }
}

function copyEntry(srcRoot, dstRoot, relPath) {
  const src = path.join(srcRoot, relPath);
  const dst = path.join(dstRoot, relPath);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing required plugin asset: ${relPath}`);
  }
  fs.cpSync(src, dst, { recursive: true, force: true });
}

function installPlugin(target) {
  if (path.resolve(target) === path.resolve(REPO_ROOT)) {
    throw new Error("Target directory must differ from source repository.");
  }
  ensureWorkbenchBuilt();
  fs.mkdirSync(target, { recursive: true });

  // Disable/clean obsolete v0.2 sidecar UI folder so MCP App owns the sole AGY Lab UI entrypoints
  const legacyPane = path.join(target, "sidecars", "lab_pane");
  if (fs.existsSync(legacyPane)) {
    const legacyManifest = path.join(legacyPane, "sidecar.json");
    if (fs.existsSync(legacyManifest)) {
      fs.rmSync(legacyManifest, { force: true });
    }
    try {
      fs.rmSync(legacyPane, { recursive: true, force: true });
    } catch (err) {
      if (err?.code === "EBUSY" || err?.code === "EPERM") {
        console.warn("[agy-lab] Note: legacy sidecars/lab_pane disabled (sidecar.json removed); directory is locked by running host and can be removed after restart.");
      } else {
        throw err;
      }
    }
  }

  for (const rel of BUNDLE_ENTRIES) {
    copyEntry(REPO_ROOT, target, rel);
  }
  const pluginReadme = path.join(REPO_ROOT, "README.plugin.md");
  if (fs.existsSync(pluginReadme)) {
    fs.copyFileSync(pluginReadme, path.join(target, "README.md"));
  }

  const info = getVersionInfo();
  console.log(`[agy-lab] Installed AGY Lab v${info.version} to: ${target}`);
  console.log(`[agy-lab] Persistent user data directory: ${DEFAULT_DATA_DIR}`);
}

function doctorPlugin(target) {
  const checks = [];
  const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });

  const manifestPath = path.join(target, "plugin.json");
  const exists = fs.existsSync(manifestPath);
  check("plugin.json", exists, exists ? manifestPath : "Not installed");

  if (exists) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    check("manifest.name", manifest.name === "agy-lab", `name=${manifest.name}, version=${manifest.version}`);
    for (const rel of [
      "mcp_config.json",
      "hooks.json",
      "assets/logo.svg",
      "rules/AGENTS.md",
      "skills/agy-lab/SKILL.md",
      "agents/agy-lab.md",
      "hooks/pre_invocation.mjs",
      "plugin/mcp-server.mjs",
      "plugin/dist/workbench.html",
      "plugin/codex-adapter.mjs",
      "plugin/codex/daemon.mjs",
      "sidecars/relay/sidecar.json",
      "sidecars/relay/main.mjs",
      "lab/provider.cjs",
      "lab/siwc.cjs",
    ]) {
      const p = path.join(target, rel);
      check(`file:${rel}`, fs.existsSync(p), fs.existsSync(p) ? "ok" : "missing");
    }

    const mcpTest = spawnSync(
      process.execPath,
      [path.join(target, "plugin", "mcp-server.mjs"), "--call", "agylab_open_workbench", "{}"],
      { encoding: "utf8", windowsHide: true, timeout: 15000 },
    );
    let mcpDetail = mcpTest.stderr?.trim() || `exit=${mcpTest.status}`;
    let mcpOk = false;
    if (mcpTest.status === 0) {
      try {
        const parsed = JSON.parse(mcpTest.stdout);
        mcpOk = Boolean(parsed?.status?.crypto?.backend && parsed?.version?.version);
        mcpDetail = `v${parsed.version.version}, crypto=${parsed.status.crypto.backend}, codex=${parsed.codex?.available ? parsed.codex.cli?.version : "not-found"}, models=${parsed.connections?.length ?? 0}`;
      } catch (err) {
        mcpDetail = `invalid JSON: ${err.message}`;
      }
    }
    check("mcp-server smoke", mcpOk, mcpDetail);
  }

  let allOk = true;
  for (const c of checks) {
    if (!c.ok) allOk = false;
    console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name.padEnd(32)}  ${c.detail}`);
  }
  if (!allOk) process.exit(1);
}

async function runCheckUpdate(target, repoSlug) {
  let installedVersion = getVersionInfo().version;
  const manifestPath = path.join(target, "plugin.json");
  if (fs.existsSync(manifestPath)) {
    try {
      installedVersion = JSON.parse(fs.readFileSync(manifestPath, "utf8")).version || installedVersion;
    } catch { /* ignore */ }
  }
  const result = await checkForUpdates({ currentVersion: installedVersion, repoSlug });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exit(1);
}

function uninstallPlugin(target, purgeData) {
  if (fs.existsSync(target)) {
    fs.rmSync(target, { recursive: true, force: true });
    console.log(`[agy-lab] Removed plugin directory: ${target}`);
  } else {
    console.log(`[agy-lab] Plugin directory not present: ${target}`);
  }
  if (purgeData && fs.existsSync(DEFAULT_DATA_DIR)) {
    fs.rmSync(DEFAULT_DATA_DIR, { recursive: true, force: true });
    console.log(`[agy-lab] Purged user data directory: ${DEFAULT_DATA_DIR}`);
  } else {
    console.log(`[agy-lab] User data preserved at: ${DEFAULT_DATA_DIR}`);
  }
}

function printHelp() {
  console.log(
    "Usage: node scripts/install-plugin.mjs <install|update|check-update|status|doctor|uninstall> [--target <dir>] [--repo <owner/repo>] [--purge-data]",
  );
}

const args = parseArgs(process.argv.slice(2));
switch (args.cmd) {
  case "install":
  case "update":
    installPlugin(args.target);
    doctorPlugin(args.target);
    break;
  case "check-update":
    await runCheckUpdate(args.target, args.repoSlug);
    break;
  case "status":
  case "doctor":
    doctorPlugin(args.target);
    break;
  case "uninstall":
    uninstallPlugin(args.target, args.purgeData);
    break;
  default:
    printHelp();
    break;
}
