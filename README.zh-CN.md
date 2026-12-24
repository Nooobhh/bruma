<p align="center"><img src="mac/app/frontend/bruma.svg" width="96" alt=""></p>
<h1 align="center">bruma</h1>
<p align="center"><b>个人 Agent 中台：接需求和告警，把活派给 coding agent，把做完的交付上线，只在需要你拍板时找你。</b></p>
<p align="center"><a href="#快速开始">快速开始</a> · <a href="docs/hub.md">文档</a> · <a href="https://github.com/Nooobhh/bruma/releases">版本</a> · <a href="README.md">English</a> · 简体中文</p>

## 适合谁

你同时用 coding agent（Claude Code、Codex）做好几个项目，平时在手机上跟个人 Agent（Alma）说话。bruma 是夹在中间的那一层：

- **事情只说一遍。** 聊天里提的需求、服务发来的告警都变成工单；接不接、归哪个项目、怎么做，由中台判断。
- **agent 只管开发。** 检查、审查、合并、切版本、发布是一条固定的流水线，不靠每个 agent 临场发挥。
- **规矩写进 hook，不靠提示词。** “别在笔记本上整仓编译”“别自己合并 PR”在命令执行的地方拦。
- **每个项目做到哪了不用问**，也能在手机上接着任何一个会话做。

它是给一个人、一台 Mac 加一台小服务器用的，不是托管服务。

## 快速开始

**1 · 安装。** 需要 Node 22.18 或更高版本。构建 Bruma.app 还需要 Go 1.26 或更高版本和 Xcode 命令行工具。

```bash
npm install
ln -s "$PWD/bin/bruma.mjs" ~/.local/bin/bruma
ln -s "$PWD/bin/boxci.mjs" ~/.local/bin/boxci
```

**Mac 本机独立运行。** 首次 `bruma app install` 默认启动本机执行方，不需要中台、SSH 通道或 Alma。在 Bruma.app 的「项目」页点击「登记新项目」，选择 Git 仓库目录；原生目录选择器默认从用户主目录 `~/` 开始，Worker 只检查选中的仓库。登记只留本机。`bruma project list` 查看已登记项目。`bruma health` 显示进程、版本和心跳；`bruma worker cicd status` 显示任务和停下的原因。

[CI](docs/operations.md#standalone-ci) 检查合并快照，用模型生成的测试对照基线与合并结果，向 GitHub 写证据，不改作者分支。[CD](docs/operations.md#standalone-cd) 可以自动合并和发布。只开 CD 不跑 Bruma CI；两者都开时，检查和评估证据必须与当前目标匹配才能交付。先推送分支并从 GitHub 网页创建 PR，再运行 `bruma ship <owner/repo#PR>` 交给已登记项目的 Worker 排队处理。本机裁决命令尚未接入，需要裁决的任务会暂停。升级沿用原模式。以下步骤使用中台模式。

**2 · 配置。** 独立模式下，在 Bruma.app 点击「登记新项目」并选择项目目录，再选择仅登记、接入 CI、接入 CD 或两者都接入。目录选择器默认从 `~/` 开始，Worker 只检查选中的仓库。中台模式下，用一句项目说明登记项目。项目登记与自动化交付仍彼此独立：

```bash
bruma init --description "一句话说这个项目"   # 生成 .bruma/project.yml
```

**3 · 运行。**

```bash
bruma serve            # 中台（常驻；状态存在 SQLite 里）
bruma app install --mode hub  # 由 Bruma.app 跑执行方；远端中台加 --tunnel <主机>
bruma hooks install    # 给 Claude Code、Codex、Alma 挂上拦截、进度同步和文档自审的 hook
```

全部命令见 `bruma --help`。

## Mac 菜单栏和主窗口

在仓库根目录运行下面两条命令，即可用当前目录的源码安装或升级 Bruma.app，并检查运行状态。即使系统里的 `bruma` 命令指向旧版，这样也能装上当前版本。

```bash
node bin/bruma.mjs app install
node bin/bruma.mjs health
```

应用装到 `~/Applications/Bruma.app`，登录时自动启动。执行方从这份仓库加载代码，请保留该目录。首次安装默认独立运行，升级沿用原有模式和 SSH 通道设置。切换模式前，等手上的任务完成，再按 [Mac 安装说明](docs/operations.md) 操作。

点菜单栏的 Bruma 雁群图标，查看执行方状态、项目数和任务数。面板优先展示待处理的任务，最多列出四条。点「打开 Bruma」进入主窗口，关窗后执行方继续运行。右键点图标可以打开日志或退出。

独立模式下，「项目」只列出已登记或已注销的项目；点击「登记新项目」选择仓库并设置接入方式，原生目录选择器默认从 `~/` 开始。可以切换这台 Mac 的 CI/CD 总开关。「交付」列出 PR 和发布任务。中台模式下，这两页显示这台 Mac 的项目和分配给它的未结束工单。点击关联 PR 的任务可在 GitHub 打开它。

## 交一件事出去

跟 Alma 说你要什么。它跑 `bruma request`，中台研判：小模型先筛掉明显不是要做的事，大模型再判断接不接、归哪个项目、怎么做。结论当场回给你：接了，或者拿不准、为什么。

Mac 上的执行方领到工单，开一个 worktree，起 agent：要来回对话的活开 herdr 会话，一次做得完的直接无头跑 `codex exec`。agent 需要你定的事会发通知给你、带选项；在飞书上是带按钮的卡片。带默认选项的，3 小时没人答就按默认继续。

Alma 自己做的事只记账（`bruma track`、`bruma report`），不绕回中台。

## 说“提交”才交付

agent 干活期间没有 PR。你说“提交”时它跑 `bruma ship`，按项目的规则选一条路：

| 改动 | 走法 |
|---|---|
| 只改文档 | 直接合入 |
| 小改动、没碰关键路径（默认 30 行、3 个文件以内） | 检查通过后直接合入 |
| 其余 | 开 PR，走完整流程 |

PR 开出来以后，完整流程自己往下走：在远端机器上检查（boxci）→ 无头 Codex 只审 diff 里的代码（文档不审）→ 另一个模型把站不住的意见驳回 → 合并 → 按 Conventional Commits 标题切版本、打 tag、建 GitHub Release → 发布 → 读线上版本核对。审查没过的 PR 转成带标签的草稿，意见交回写它的那个会话；推了修复就自动转回正式 PR。

活是别的会话派出去的，全部上线后会告诉派活的那个会话。

## 规矩写进 hook，不靠提示词

`bruma hooks install` 在 Claude Code、Codex、Alma 执行每一条 shell 命令前加一道检查：

- 接了 boxci 的项目，不在笔记本上整仓编译、跑全量测试：用 `boxci run <阶段>`。
- 接了交付的仓库，不自己合并、不推默认分支（只改 README 的除外）、不手动开 PR：交给 `bruma ship`。
- 提交和 PR 标题用英文 [Conventional Commits](https://www.conventionalcommits.org)。
- worktree 建在仓库里面（`.worktrees/<主题>`），不建在旁边。

它防的是忘，不防存心绕过。它自己出错时一律放行，拦下的都记日志。你自己在终端敲的命令不管。

如果你在 `~/.config/bruma/private-words.txt` 里列了私有词（一行一个），同一条命令还会给你 GitHub 上公开的仓库装一道推送前检查：要推的新提交里，提交信息、加上的行、文件路径出现这些词就推不上去；`bruma ship` 开 PR 前也照样查标题和说明。分支和 PR 一推上去就公开了，所以在推送前查，不等合并。

## 每个项目做到哪了

同一次安装还挂上一个同步 hook。你每个 GitHub 项目里的 coding 会话都会报上项目、分支、你说的最后一句和 agent 最后的回复。对话原文和工具输出从不上传。

```bash
bruma lines                # 有动静的开发线，每条带最近一轮
bruma line my-app          # 一个项目：各条线、最近几轮、续接命令
bruma resume my-app        # 在 herdr 里接着最近的会话做，手机上也行
bruma digest               # 上次汇总以来的变化（代码拼的，不经模型）
```

## 告警

各服务把告警推给一个小的收件中转，中台从那里拉。每个来源的处置写在 hub.yml 的来源表里，决定每条告警是什么意思。你放开了的告警项会开一张无头工单，修好照样走交付上线；其余只记账（`bruma alerts`）。

## boxci

`boxci` 把项目已提交的代码送到远端的 InstaBox 机器上，跑 `.bruma/project.yml` 里列的阶段，再把结果和产物拉回来。它只跑测试和编译，不部署，也不上传密钥。用法见 [skills/boxci/SKILL.md](skills/boxci/SKILL.md)。

```bash
boxci run test build
boxci status
```

## 整体怎么连起来

```
 手机 ── Alma（Mac）── 需求 / 回答 ──▶ 中台（服务器，SQLite）
                                        ▲   研判、工单、发件箱
 各服务 ── 告警 ──▶ 收件中转 ── 拉取 ──┘
                       ▲
                       └── 通知 ── 飞书 / Telegram

 中台 ◀── SSH 通道 ── 执行方（Mac 菜单栏应用 Bruma.app）
                       ├─ herdr 会话 / codex exec ──▶ worktree ──▶ 提交 ──▶ bruma ship
                       └─ 已接入项目的交付：boxci 检查 → Codex 审查 → 批评 → 合并 → 发版 → 核对

本机 Worker（Bruma.app）── 本地项目配置 ──▶ GitHub PR ──▶ CI / CD
```

中台只听本机。Mac 经 SSH 通道连它，别的都不直接跟它说话。

## 开发

```bash
npm test             # node --test 跑 boxci、拦截、同步；vitest 跑核心域和中台。不联网。
npm run typecheck
cd mac/app && go vet ./... && go test ./...   # Bruma.app；也在 boxci run test 里
```

| 路径 | 是什么 |
|---|---|
| `server/core/` | 事件到工单的规则：查重、研判、工单、待决定、派工 |
| `server/hub/` | 中台进程：收件、研判模型、存储、HTTP、通知 |
| `server/inbox/` | 收件中转（只用 Node 自带模块） |
| `mac/executor/` | Mac 执行方和交付流水线 |
| `mac/hooks/` | hook：拦截、同步、四件套自审 |
| `mac/cli/` | `bruma ship`、`bruma init`、boxci |
| `mac/app/` | Bruma.app：守着本机 Worker 和可选的 SSH 通道，在菜单栏面板和主窗口展示项目与任务（Go、Wails） |
| `shared/` | 两边都用的几个小工具 |
| `bin/` | 入口：`bruma`、`boxci`、收件中转、执行方进程 |
| `deploy/server/` | 服务器上的服务文件、安装和收件中转的本机探活 |
| `skills/` | 给 agent 的说明（boxci、bruma、开发规范） |
| `scripts/deploy.sh` | 发布：中转、中台、再到 Mac |

`server/` 部署到服务器，`mac/` 只在 Mac 上跑，两边互不引用，都要用的放 `shared/`（`test/boundaries.spec.ts` 查）。

bruma 自己也走自己的交付。`bruma health` 列出中台和执行方的版本，两边都对上这次改动才算上线。各部分怎么运行、日志在哪、怎么手动发布，见 [docs/operations.md](docs/operations.md)。

## 安全 / 隐私

- 中台没有口令、只听本机；挪到有认证的东西后面之前别改。
- boxci 只上传已提交的代码：不带密钥，没有部署这一步。
- 审查在临时目录里只看 PR 的 diff，不碰你的检出。
- 同步 hook 只发限长的短文本，像密钥的字段会遮掉；遮掩是尽力而为。

## 许可

[MIT](LICENSE)。`server/core/` 带着自己的 MIT 许可声明，见 [server/core/LICENSE](server/core/LICENSE)。
