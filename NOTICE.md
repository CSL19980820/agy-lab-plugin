# 开源致谢与第三方声明 (NOTICE & Attribution)

本项目 **AGY Lab Plugin** 以开放、透明的原则致谢并明确标注所有直接复用、融合或借鉴参考的上游项目与开源组件。

## 1. 直接上游源码基础（Derived Work）

| 项目 | 仓库 | 许可证 | 复用与修改说明 |
| :--- | :--- | :--- | :--- |
| **Fanch-hui/agy-lab** | https://github.com/Fanch-hui/agy-lab | MIT (`Copyright (c) 2026 Fanch-hui`) | 本仓库直接派生自 `Fanch-hui/agy-lab`，完整保留其 Git 历史、原 `LICENSE` 文件及 `lab/` 核心协议层（OpenAI Chat Completions / Responses API 协议转换、模型发现 `model-discovery.cjs`、工具回环探测 `tool-probe.cjs`、推理强度与前缀稳定、OpenAI Sign in with ChatGPT `siwc.cjs` OAuth 实现），以及原有桌面副本构建脚本与测试。本插件版在此基础上新增零 Electron 插件运行时、官方 MCP App 工作台、Codex CLI 融合与版本更新机制。 |

## 2. 设计借鉴与社区致谢（Design Inspiration Only · 零源码复用）

| 项目 | 仓库 | 许可证 | 借鉴边界说明 |
| :--- | :--- | :--- | :--- |
| **INK-Q/agy-fast** | https://github.com/INK-Q/agy-fast | MIT | 借鉴其 Antigravity 原生插件结构组织、`install.ps1` / `doctor` / `update` 一键安装体检交互与跨平台远程引导设计；所有脚本均独立编写。 |
| **RMvdesi/obsidian-prism** | https://github.com/RMvdesi/obsidian-prism | GPL-3.0 | **仅界面交互与设置页分组卡片审美参考**（未复制其任何源码，也未使用其 CDP 宿主注入机制）。本插件工作台完全基于 Antigravity 官方 MCP Apps 协议与 `@modelcontextprotocol/ext-apps` 独立实现，与 MIT 许可证完全兼容。 |

## 3. 融合能力、官方协议与核心依赖

- **本地 Codex CLI 桥接模块（`plugin/codex/`）**：融合了本机 Antigravity Codex Bridge 插件的 `codex app-server` 守护进程通信与只读 Git 审计能力，对接官方 **OpenAI Codex CLI**。
- **OpenAI Sign in with ChatGPT (SIWC)**：遵循 OpenAI 官方 OAuth 2.0 / OIDC 与 `chatgpt.tokens.use.direct` 订阅共享协议。
- **Model Context Protocol Apps (`@modelcontextprotocol/ext-apps`)** & **esbuild**（MIT License）：用于官方 MCP App 宿主通信与单文件 HTML 构建。

## 4. 非官方免责声明

本项目为独立社区开源插件，与 Google LLC、Antigravity 或 OpenAI 无官方隶属、赞助或背书关系。各上游项目与外部服务均受其各自许可证及服务条款约束。
