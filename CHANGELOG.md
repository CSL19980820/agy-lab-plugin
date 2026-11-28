# Changelog

All notable changes to the **AGY Lab** Antigravity Plugin are documented here.
This project adheres to [Semantic Versioning](https://semver.org/).

## [0.3.1] - 2026-11-28

### Fixed
- **Toggle Switch Event Collision**: Scoped global click delegation to `button[data-action]` and moved checkbox toggles to `data-change` with optimistic UI updates so enabling/disabling models works instantaneously and persists reliably.

### Changed
- **Minimal Native Settings UI**: Removed verbose gray instructional paragraphs in favor of clean scannable cards (`model + channel pill + switch`).
- **In-Plugin Orchestrator Settings**: Added persistent AGY Lab planner/executor model selection (`agylab_set_orchestrator`) dynamically bound to enabled models.
- **Explicit Open-Source Attribution**: Bundled `NOTICE.md` and in-app credits for `Fanch-hui/agy-lab`, `INK-Q/agy-fast`, and `RMvdesi/obsidian-prism`.

## [0.3.0] - 2026-11-28

### Added
- **Unified 3-Engine Model Hub**:
  - **Path 1 — Codex CLI (No-login local)**: Absorbed `codex app-server` daemon, model discovery (`agylab_codex_sync`), direct Codex CLI chat/comparison, and full engineering delegation (`agylab_codex_run`, `agylab_codex_review`, `agylab_codex_steer`, `agylab_codex_interrupt`, `agylab_codex_status`, `agylab_codex_approve`, `agylab_codex_threads`, `agylab_codex_manage`) with automatic Git audit.
  - **Path 2 — Sign in with ChatGPT (SIWC)**: Promoted OpenAI official OAuth (`chatgpt.tokens.use.direct`) to a top-level provider with dedicated MCP tool `agylab_siwc_auth`.
  - **Path 3 — OpenAI-Compatible & Local Endpoints**: Preserved DPAPI (`CurrentUser`) encrypted storage and `env:VAR_NAME` support.
- **Model Picker Toggle (`enabledInPicker`)**: Per-model switch to include/exclude any Codex CLI, ChatGPT SIWC, or compatible model from AGY Lab's picker, comparator, and default routing pool.
- **Native Settings-Style MCP App Workbench (`agylab_open_workbench`)**: Full-page left-sidebar entrypoint (`global`) and side pane tab (`aux_pane`) built with `@modelcontextprotocol/ext-apps` + `esbuild`, matching Antigravity's native Settings visual style and live theme variables.
- **Passive Zero-Idle Auto-Relay Sidecar**: Replaced duplicate web sidecar with `sidecars/relay` (`has_web_ui: false`) that relays background Codex turns without eagerly spawning `codex.exe`.
- **Versioning & GitHub Update Flow**: Added `plugin/version.cjs`, `agylab_check_update`, in-app update checker, remote bootstrap support in `install.ps1`/`install.sh`, and GitHub CI + tag-triggered Release workflows.

## [0.2.0] - 2026-11-28

### Added
- Initial standalone zero-Electron Antigravity Plugin packaging of `Fanch-hui/agy-lab` with Windows DPAPI encryption, MCP server (`agy-lab_lab`), skill, agent, PreInvocation hook, and Sidecar pane.
