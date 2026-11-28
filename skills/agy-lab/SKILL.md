---
name: agy-lab
description: Manage and invoke unified third-party models, official Sign in with ChatGPT (SIWC), and local Codex CLI (both as selectable models and full engineering threads) via the AGY Lab MCP server (agy-lab_lab) and native Settings-style MCP App workbench. Use when the user invokes @agy-lab, /agy-lab, wants to add/toggle models, sign in with ChatGPT, sync Codex CLI models, compare multiple models, or check for plugin updates.
---

# AGY Lab Plugin (v0.3.0)

AGY Lab unifies **three model backends** inside Antigravity with zero client patching:

1. **Path 1 — Codex CLI（免登录直连本机）**: Absorbs `codex app-server` (`~/.codex/config.toml`), syncing local Codex CLI models into the unified model pool (`agylab_codex_sync`) for chat/compare AND providing full engineering delegation (`agylab_codex_run`, `agylab_codex_review`, `agylab_codex_steer`, `agylab_codex_approve`, `agylab_codex_status`, `agylab_codex_manage`) with automatic `gitAudit`.
2. **Path 2 — Sign in with ChatGPT (SIWC)**: Uses OpenAI's official OAuth 2.0 `chatgpt.tokens.use.direct` scope (`agylab_siwc_auth`) to invoke OpenAI Responses API using the user's ChatGPT subscription allowance without an API key.
3. **Path 3 — OpenAI-Compatible API & Local Models**: Supports OpenAI, DeepSeek, OpenRouter, SiliconFlow, Ollama, LM Studio, and custom HTTPS/loopback endpoints with Windows DPAPI (`CurrentUser`) encryption or `env:VAR_NAME`.

## Opening the Settings-Style Workbench

- Call `call_mcp_tool(ServerName="agy-lab_lab", ToolName="agylab_open_workbench", Arguments={})` — or guide the user to click **AGY Lab** in the left sidebar (full-page view) or side pane `+` menu.
- Inside **模型配置**, each model has an **「加入模型选择」 (`enabledInPicker`)** switch controlling whether it appears in AGY Lab's picker, comparator, and default routing pool.

## Workflows

1. **No-login Codex CLI setup**: Call `agylab_codex_sync` to discover and add local Codex CLI models.
2. **Sign in with ChatGPT**: Call `agylab_siwc_auth(action="signin")`, then `agylab_discover_models(authType="siwc")` and `agylab_save_connections(providerType="siwc", models=...)`.
3. **Cross-engine chat / compare**: Call `agylab_chat` or `agylab_compare` mixing Codex CLI, ChatGPT SIWC, and OpenAI-compatible models side-by-side.
4. **Codex engineering delegation**: Check `git status --short` baseline, pass file ownership & forbid `git commit`/`git reset` in `developerInstructions`, inspect `gitAudit` & `git diff`, and run verification checks independently.
5. **Updates**: Call `agylab_check_update` or run `.\install.ps1 check-update` / `.\install.ps1 update`.
