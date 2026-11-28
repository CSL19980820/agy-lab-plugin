# AGY Lab Unified Model Hub & Codex Routing

When the user mentions `@agy-lab`, `/agy-lab`, or asks to manage/invoke third-party OpenAI-compatible models, Sign in with ChatGPT (SIWC), or Codex CLI models inside AGY Lab:

- **MCP Server**: `ServerName="agy-lab_lab"` via `call_mcp_tool`:
  - **Workbench UI**: Call `agylab_open_workbench` (also accessible full-page from the left sidebar or side pane "+" menu as **AGY Lab**).
  - **Unified Models & Picker**: `agylab_list_connections`, `agylab_codex_sync` (no-login local Codex CLI), `agylab_siwc_auth` (official Sign in with ChatGPT OAuth), `agylab_discover_models`, `agylab_save_connections`, `agylab_update_connection` (`enabledInPicker` / `isDefault`), `agylab_remove_connection`, `agylab_test_connection`.
  - **Chat & Compare**: `agylab_chat`, `agylab_compare`, `agylab_sessions`.
  - **Codex Engineering Threads**: `agylab_codex_run`, `agylab_codex_review`, `agylab_codex_steer`, `agylab_codex_interrupt`, `agylab_codex_status`, `agylab_codex_approve`, `agylab_codex_threads`, `agylab_codex_manage` (check git baseline, enforce file ownership, independently verify `gitAudit`/`git diff`/tests).
  - **Version Updates**: `agylab_check_update`.
- **Delegation**: Delegate multi-model reviews or isolated Codex engineering runs via `invoke_subagent(TypeName="agy-lab")`.
- **Security Redline**: Never pass `.env`, credentials, tokens, or real customer PII to external third-party models; prefer `env:VAR_NAME`, DPAPI encryption, or Sign in with ChatGPT / local Codex CLI.
