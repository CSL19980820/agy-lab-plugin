# AGY Lab — Antigravity 统一模型与 Codex 融合插件 (`v0.3.0`)

基于 [Fanch-hui/agy-lab](https://github.com/Fanch-hui/agy-lab) 与 Codex CLI 桥接能力打造的标准 **Antigravity Plugin**，无需修改客户端二进制，原生兼容 Antigravity `2.36.0` 及后续版本。

## 核心能力

1. **双路径 OpenAI / Codex + 兼容端点三引擎合一**
   - **路径 1 · 免登录直连 Codex CLI**：自动探测本机 `codex` CLI 并复用 `~/.codex/config.toml`，一键同步 Codex 模型加入模型池，既可直接对话/多模型对比，也保留完整工程代理能力（改代码、代码审查、审批、自动 Git 审计）。
   - **路径 2 · 官方 Sign in with ChatGPT (SIWC)**：支持 OpenAI 官方 OAuth（`chatgpt.tokens.use.direct`）一键登录，免 API Key 直接用个人 ChatGPT 订阅额度调用 OpenAI Responses API。
   - **路径 3 · OpenAI 兼容 API / 本机模型**：OpenAI / DeepSeek / OpenRouter / 硅基流动 / Ollama / LM Studio，Windows 下默认 **DPAPI (CurrentUser)** 加密或 `env:变量名` 零落盘引用。
2. **模型选择池开关 (`enabledInPicker`)**
   - 每个模型支持独立开关「加入模型选择」与「设为默认」，精准控制出现在 AGY Lab 实验台、多模型对比器与 `@agy-lab` 路由池中的模型集合。
3. **官方 MCP App 设置中心风格工作台**
   - 注册官方 `global`（**左侧栏独立全屏页面**）与 `aux_pane`（**右侧栏 `+` 号 Tab**）双入口，自动适配 Antigravity 浅色/深色与 Obsidian Prism 主题。
4. **版本管理与他人一键更新**
   - 内置 SemVer 版本检测（工作台「更新与诊断」页或 `.\install.ps1 check-update`），支持 GitHub Releases 自动打包与远程一键安装/升级。

## 安装与更新

### 本地安装（Windows PowerShell）

```powershell
cd E:\my_space\agy-lab
.\install.ps1              # 构建 UI、安装插件并运行 doctor 自检
.\install.ps1 check-update # 检查 GitHub 最新版本
.\install.ps1 update       # 更新插件（保留 ~/.gemini/agy-lab-data 用户数据）
.\install.ps1 doctor       # 完整性与 MCP 冒烟检查
.\install.ps1 uninstall    # 卸载（加 --purge-data 同时清理用户数据）
```

### 远程一键安装 / 更新

```powershell
# Windows PowerShell
irm https://raw.githubusercontent.com/CSL19980820/agy-lab-plugin/main/install.ps1 | iex
```

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/CSL19980820/agy-lab-plugin/main/install.sh | bash
```

## 致谢与来源声明

- **直接上游源码**：[Fanch-hui/agy-lab](https://github.com/Fanch-hui/agy-lab)（MIT License，`Copyright (c) 2026 Fanch-hui`）— 提供 `lab/` 核心协议引擎、模型发现、工具回环探测与 Sign in with ChatGPT (`siwc.cjs`) 实现。
- **工程与安装体验借鉴**：[INK-Q/agy-fast](https://github.com/INK-Q/agy-fast)（MIT）— 借鉴标准插件结构、`install.ps1` 远程安装与 `doctor` 自检体验。
- **设置卡片视觉风格参考**：[RMvdesi/obsidian-prism](https://github.com/RMvdesi/obsidian-prism) — 仅界面风格参考，未复用任何源码或 CDP 注入实现。
- **Codex 引擎融合**：融合本地 Codex Bridge 守护进程与 Git 审计机制，对接官方 OpenAI Codex CLI (`codex app-server`)。
- 完整声明见 [NOTICE.md](NOTICE.md)。

## 能力边界说明

- 受 Antigravity 官方插件规范限制，插件无法修改 Antigravity 顶栏原生 Gemini 模型下拉框或向原生设置页注入 DOM；「加入模型选择」控制的是 **AGY Lab 统一模型选择池**，可通过左侧栏 **AGY Lab** 全屏入口、右侧 `+` 面板或 `@agy-lab` / `@codex` 随时调用。
