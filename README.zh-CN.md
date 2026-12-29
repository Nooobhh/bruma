<p align="center"><img src="mac/app/frontend/bruma.svg" width="96" alt=""></p>
<h1 align="center">bruma</h1>
<p align="center"><b>在 macOS 本机运行的 Worker：登记项目、评估 Pull Request，并执行你启用的 CI/CD。</b></p>
<p align="center"><a href="#快速开始">快速开始</a> · <a href="docs/worker-pr-handoff.md">Worker 流程</a> · <a href="https://github.com/Nooobhh/bruma/releases">版本</a> · <a href="README.md">English</a> · 简体中文</p>

## 适合谁

你在 Mac 上使用 Claude Code、Codex 等 coding agent，希望由一个本机 Worker 让项目交付流程保持可控：

- **Agent 正常开发。** 可以提交、推送功能分支，并创建或复用 Pull Request。
- **项目在本机选择接入。** Bruma 登记仓库，并把 CI/CD 配置放进被 Git 忽略的 `.bruma/` 目录。
- **交付以证据为准。** 一个评估模型生成行为测试，Worker 在基线和合并快照上运行测试后才继续。
- **Worker 留在本机。** 独立模式不需要中台、SSH 通道或 Alma；模型 API Key 不写入仓库。

旧的中台模式仍保留在代码中，之后另行重构；它不是当前独立 Worker 的工作流程。

## 快速开始

**1 · 安装。** 需要 Node 22.18 或更高版本。构建 Bruma.app 还需要 Go 1.26 或更高版本和 Xcode Command Line Tools。

```bash
npm install
ln -s "$PWD/bin/bruma.mjs" ~/.local/bin/bruma
ln -s "$PWD/bin/boxci.mjs" ~/.local/bin/boxci
```

**2 · 运行独立 Worker。** 首次安装默认使用 standalone 模式，并把 Bruma.app 设为登录时启动。

```bash
bruma app install
bruma health
bruma project list
bruma worker cicd status
```

**3 · 登记项目。** 在 Bruma.app 的「项目」页选择本地 Git 仓库，也可以在仓库里运行：

```bash
bruma project register --description "一句话说明项目"
```

登记会创建 `.bruma/project.yml`，并确保 `.bruma/` 被 Git 忽略。仅登记不会自动开启 CI/CD。

## 项目交付

在 Bruma.app 中选择 CI、CD 或两者。自动交付必须同时满足：

1. 项目已登记到本机 Worker；
2. 项目开启 CI 或 CD；
3. Worker 的全局 CI/CD 总开关已开启。

目标交接流程是：

```text
coding agent → 提交并推送分支 → 创建或复用 PR
    → 把已有 PR 交给 Bruma
    → Worker 评估并执行项目配置的 CI/CD
    → 只有项目允许时才合并和发布
```

已有 PR 通过下面的命令交给 Worker：

```bash
bruma ship owner/repo#123
```

Worker 会重新核验项目登记、仓库身份、项目配置、PR 状态和总开关，然后才执行。评估失败或需要人工决定时，PR 会停下等待修改或人工处理。

约定的职责边界和后续实现计划见[独立 Worker 流程文档](docs/worker-pr-handoff.md)。

## Mac 应用和面板

```bash
node bin/bruma.mjs app install
node bin/bruma.mjs health
```

Bruma.app 安装在 `~/Applications/Bruma.app`，并在登录时启动。主窗口展示 Worker 状态、已登记项目、CI/CD 总开关、排队任务和错误。关闭窗口不会停止 Worker。

## Hook 状态

Hook 接入单独开发，目标只包括：

- 放行普通提交、分支推送和创建 PR；
- 项目符合 Bruma 自动交付条件时，拦截 Agent 直接合并 PR 和直接推送默认分支；
- 提示 Agent 把已有 PR 交给 Worker。

在 Hook 实现并安装之前，不要假设 Agent 侧的合并操作已经被拦截。

## CI 和评估

项目 CI 配置写在被忽略的 `.bruma/project.yml` 中，可以定义本机或远程阶段、普通检查阶段和评估阶段。评估模型只接收 PR 上下文和选定的参考材料，不获得工具或项目密钥。Worker 在基线和合并快照上运行生成的测试并记录证据。

模型凭据保存在 `~/.local/share/bruma/secrets.json`（明文，权限 `0600`），不放进项目目录。`.gitignore` 只能阻止 Git 跟踪，不能隔离同一用户下的其他进程。

## boxci

`boxci` 可以把项目已提交的测试和构建阶段送到专用机器运行，不负责部署，也不上传密钥。

```bash
boxci run test build
boxci status
```

## 旧中台模式

仓库仍保留旧的中台、工单、通知和远程部署代码，之后会单独重构。独立 Worker 安装不依赖这套模式，本文也不再把它作为默认流程。

## 许可证

MIT
