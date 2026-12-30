<p align="center"><img src="mac/app/frontend/bruma.svg" width="96" alt=""></p>
<h1 align="center">bruma</h1>
<p align="center"><b>在 macOS 本机检查和交付 GitHub Pull Request 的轻量 Worker。</b></p>
<p align="center"><a href="#快速开始">快速开始</a> · <a href="docs/worker-pr-handoff.md">Worker 流程</a> · <a href="https://github.com/Nooobhh/bruma/releases">版本</a> · <a href="README.md">English</a> · 简体中文</p>

## 适合谁

如果你在 Mac 上用 coding agent 开发，可以逐个仓库决定是否自动检查、合并或发布。Agent 负责开 PR，本机独立 Worker 只执行你启用的步骤。

完整评估时，一个模型编写行为测试，Worker 把同一组用例分别跑在默认分支和候选合并快照上。你可以对照结果、复现失败，不用把生成的测试提交到作者分支。

## 快速开始

**1 · 从源码安装。** 需要 macOS、Node.js 22.18+、Go 1.26+、Git 和 Xcode Command Line Tools。接入 GitHub 交付前，使用有仓库写权限的账号登录 GitHub CLI（`gh`）。

```bash
npm ci
mkdir -p ~/.local/bin
ln -s "$PWD/bin/bruma.mjs" ~/.local/bin/bruma
ln -s "$PWD/bin/boxci.mjs" ~/.local/bin/boxci
export PATH="$HOME/.local/bin:$PATH"
bruma app install
bruma health
```

Bruma.app 安装在 `~/Applications/Bruma.app`，登录时自动启动。关窗不会停止 Worker。需要 Agent 侧命令检查时，另运行 `bruma hooks install`。

**2 · 登记仓库。** 在 Bruma.app 的「项目」页选择仓库，或在新项目中运行：

```bash
bruma project register --description "一句话说明项目"
bruma project list
bruma worker cicd status
```

仅登记不会开启交付。在主仓库被 Git 忽略的 `.bruma/project.yml` 中配置阶段。需要评估时，在 Bruma.app 设置模型地址、名称和密钥。核对命令和路径后，在应用中确认启用或亲自运行 `bruma project confirm`。已批准的配置发生变更后需重新确认。

**3 · 交接已有 PR。** Worker 在线、项目已确认启用 CI 或 CD 且总开关开启时，创建或复用面向默认分支的 PR。Worker 会定期扫描符合条件的 PR。要立即请求处理，运行：

```bash
bruma ship owner/repo#123
bruma worker cicd status
bruma pending
```

## PR 会执行哪些步骤？

| 项目设置 | Worker 行为 |
| --- | --- |
| `none` | 不自动交付，仍可手动运行 `boxci`。 |
| `ci` | 按项目 `lanes` 选择检查和评估，不合并、不发布。 |
| `cd` | 允许合并和按配置发布，不跑 Bruma CI。 |
| `full` | 当前改动所需的 CI 通过后才进入 CD。 |

`lanes.critical` 强制走完整流程；`lanes.confirm` 还要求合并前由人确认。生成的测试有误时，可用 `bruma dispute` 提交证据。待裁决项只由人在 Bruma.app 或通过 `bruma approve` 处理。

`bruma/check` 失败时，PR 评论会列出摘要、复现命令和可用的本机日志路径。普通检查失败或评估执行出错时，可用 `bruma retry` 重跑，不能用它绕过断言失败。手动合并的提交仍是默认分支最新提交且符合补发条件时，只能由用户本人在 Bruma.app 或通过 `bruma backfill` 确认补发。

详见[配置与失败处理指南](docs/worker-pr-handoff.md)和 [Coding Agent 技能](skills/bruma/SKILL.md)。旧版中台文档保存在 [`archive/hub-v1` 归档标签](https://github.com/Nooobhh/bruma/tree/archive/hub-v1)中。

## 命令在哪里执行

`boxci` 默认在本机临时目录运行已提交的代码。共用缓存目录的本机任务跨项目排队，手动运行和 Worker 触发的任务也不并行。将 `ci.box` 设为 InstaBox 机器名可启用远端 CI；整轮阶段都在 `ci.local` 中时仍在本机执行。发布命令从 Mac 执行，不放进 `boxci`。

```bash
boxci run test
boxci status
```

在关联的 worktree 中使用 `boxci run --config <主仓>/.bruma/project.yml test`，将占位符换成实际路径。

## 开发

运行 `npm run typecheck && npm test` 检查 TypeScript 和 Node.js，再运行 `cd mac/app && go test ./internal/bruma && go vet .` 检查应用。本机 `test` 阶段已包含这些命令时，改用一次 `boxci run test` 即可。

## 安全与隐私

- 模型收到 PR 上下文、代码差异、仓库路径和选定样例，不获得工具。测试证据和争议内容可能在 GitHub 上公开。
- 模型密钥保存在 `~/.local/share/bruma/secrets.json`（明文，权限 `0600`）。Git 忽略规则和临时目录都无法隔离同一用户的进程。
- 只运行可信代码。远端 CI 会把源码发到指定机器。不要在阶段命令、输入或日志中放凭据。

## 许可证

[MIT](LICENSE)
