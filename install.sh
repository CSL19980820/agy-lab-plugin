#!/usr/bin/env bash
set -euo pipefail

# AGY Lab Antigravity Plugin Installer for macOS / Linux
# Local:  ./install.sh [install|update|check-update|doctor|uninstall]
# Remote: curl -fsSL https://raw.githubusercontent.com/CSL19980820/agy-lab-plugin/main/install.sh | bash

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js >= 22 is required." >&2
  exit 1
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "${NODE_MAJOR}" -lt 22 ]; then
  echo "Error: Node.js >= 22 is required (found $(node -v))." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
if [ -n "${SCRIPT_DIR}" ] && [ -f "${SCRIPT_DIR}/scripts/install-plugin.mjs" ]; then
  if [ "$#" -eq 0 ]; then
    exec node "${SCRIPT_DIR}/scripts/install-plugin.mjs" install
  else
    exec node "${SCRIPT_DIR}/scripts/install-plugin.mjs" "$@"
  fi
fi

REPO_URL="${AGY_LAB_REPO_URL:-https://github.com/${AGY_LAB_REPO:-CSL19980820/agy-lab-plugin}.git}"
SRC_DIR="${HOME}/.gemini/agy-lab-src"

if [ -d "${SRC_DIR}/.git" ]; then
  git -C "${SRC_DIR}" pull --ff-only
else
  git clone --depth 1 "${REPO_URL}" "${SRC_DIR}"
fi

if [ ! -f "${SRC_DIR}/plugin/dist/workbench.html" ]; then
  npm --prefix "${SRC_DIR}" ci --omit=optional || npm --prefix "${SRC_DIR}" install
fi

if [ "$#" -eq 0 ]; then
  exec node "${SRC_DIR}/scripts/install-plugin.mjs" install
else
  exec node "${SRC_DIR}/scripts/install-plugin.mjs" "$@"
fi
