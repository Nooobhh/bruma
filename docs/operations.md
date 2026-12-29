# 运行与运维

> README 讲 bruma 是什么、怎么用；这里是各部分怎么运行、出了问题去哪看。配置写法见 [hub.md](hub.md)。
>
> **当前默认流程是 macOS 独立 Worker。** 先看 [独立 Worker 交接方案](worker-pr-handoff.md)。本文后面的中台、远程部署和旧交付章节只供后续维护旧代码，不是独立 Worker 的安装或开发前提。

## 核心域：事件到工单的规则

`server/core/` 是中台的规则部分：一条事件怎么查重、怎么研判、什么时候建工单、怎么派工、报告和订阅怎么流转。它不碰存储、网络和具体的执行方，这些通过接口接在外面。

除了事件、研判、工单、派工这些通用的规则，它还管：工单的项目与执行方式、执行信息（主机、会话、分支）、带选项的待决定、待决定的默认选项（到点按默认继续）。它带着自己的 MIT 许可声明（[server/core/LICENSE](../server/core/LICENSE)）。

## 中台雏形：把核心域接起来

`server/hub/` 是核心域外面的那一圈：把你在 Alma 里说的话变成事件，按单人版规则准入，先让 Jev 筛掉有把握不是要做的事，剩下的由大模型判断接不接、属于哪个项目、怎么执行，把活排给执行方来领，把回执、待决定和结果排进发件箱。

[test/server/scenario-1.spec.ts](../test/server/scenario-1.spec.ts) 按“手机提需求到上线”的顺序把整条链路走了一遍，可以当作流程说明来读。

机器事件从收件服务来，按来源分开，比如服务的告警和站外探活（站点打不开）。中台每分钟去拉一次，按 hub.yml 里的来源表判哪些故障该开单修；放开了的告警项（`ALERTS_TICKETS`）开无头工单、修好走交付上线，其余只记账（`bruma alerts` 看）。见 [docs/hub.md](hub.md) 的“告警”。

## 中台常驻运行

`bruma serve` 启动一个一直开着的进程，账本存在 SQLite 里，重启后接得上。Alma 交需求和回答、执行方听广播领活和回报，都通过 `bruma` 命令跟它说话；配置在 `~/.config/bruma/hub.yml`。

命令示例、配置写法、研判（Jev 和大模型）的接入和现在的限制见 [docs/hub.md](hub.md)，完整命令见 `bruma --help`。

## Mac 上的执行方：Bruma.app

点菜单栏的雁群图标展开面板，按 Esc 或点外面收起。点「打开 Bruma」进入主窗口的概览、项目和交付页。窗口显示时每 15 秒刷新一次，右上角也可手动刷新。关闭主窗口后执行方继续运行。右键点图标可查看执行方和应用日志，或选择「退出 Bruma」停止执行方。

独立模式读取常驻 Worker 最近发现的项目、配置问题和调度中的 PR 与发布任务。「项目」页的总开关和 `bruma worker cicd on`、`off` 共用本机设置。中台模式展示本机登记的项目和分配给本机的未结束工单。带有 PR 链接的任务可点开查看。

首次 `bruma app install` 默认 `--mode standalone`。只守护本机执行方，不启通道、不接工单、不调用 Alma。菜单绿灯表示在线且 CI/CD 调度可用，黄灯表示总闸关闭、扫描中或发现异常，红灯表示失联。`bruma health` 读 `executor.json` 旁的 `worker-health.json`：进程 PID、实例、加载批次、版本、心跳、最近一次本机发现的时间、登记数和错误。每 5 秒写一次，超过 15 秒或进程已退出就不算在线。

旧安装（只有 `hub`、没有 `mode`）仍用中台。安装时按 launchd 的 PID 核对应用启动时写下的 `app-mode.json`，不靠磁盘设置猜运行模式。没有记录的旧版仅在设置不变、构建指纹属于已知的纯中台版本，且 `lsof` 确认该 PID 运行的正是这份程序时，才原地升级并按中台模式验收。核实不了就不发重载信号，也不向中台探活。要切换模式或无法核实时，先确认没有在途任务，运行 `bruma app remove`，再 `bruma app install --mode standalone` 或 `bruma app install --mode hub`，不要热改设置。

独立安装只更新已经存在的 hook 脚本，不替你挂新 hook。已加载旧脚本的后台进程不受文件替换影响；从旧版切换前要等它们退出。新版补发每批发送前都核对模式；已发出的请求不能撤回，成功确认的批次照常清理，未发的留在本机。要安装或整理挂载再运行 `bruma hooks install`；独立模式只保留本机交接和检查，不挂 Alma、不自动唤醒、不上传进度或补发旧记录。公开仓库推送保护仍会在装 hook 时查 GitHub。

**本机项目。** 独立 Worker 启动时读取手动登记清单，此后每轮结束约 90 秒复查清单。首次升级时从 `projectsRoot`（默认 `~/Project`）下两层非隐藏主仓库补录已有 `.bruma/project.yml` 或 `.bruma/project.yml.disabled` 的项目，写入 `project-paths/.migrated` 后不再扫描项目根。项目页和概览只显示已登记或已注销的项目；点击「登记新项目」后，macOS 原生目录选择器每次打开都读取「设置 → 项目目录 → 默认项目目录」（`projectsRoot`，默认 `~/Project`），保存后无需重启。支持绝对路径、`~`、`~/…` 和相对主目录的路径；指定位置不存在或不是目录时回到用户主目录。选定目录后只检查该仓库，不遍历磁盘；取消选择不会写入配置，保存登记时才修改项目配置。`bruma project list` 可查看 Worker 范围内的发现状态。按 `git remote get-url origin` 给出的实际拉取地址（首条 URL，展开 `insteadOf`）核对 GitHub 仓库身份。相同 `owner/repo` 的副本可以仅登记，但不能接入 CI/CD；接入后每轮会重查仓库身份、登记状态和配置。`project list` 本身不联网：项目行取本机 `origin/HEAD`，没有就显示未知；标为 GitHub 的分支和提交来自常驻进程最近一次核实。

```sh
bruma project register --description "一句话说明项目"  # 在仓库或其 worktree 内运行，也可以显式给目录
bruma project register --description "项目说明" --integration ci --check test # 登记并接入 CI 的 test 阶段
bruma project register --description "项目说明" --integration cd --publish ./deploy.sh # 登记并接入 CD
bruma project unregister                              # 改名为 project.yml.disabled
bruma project register                                # 校验后原样恢复
bruma worker cicd status                              # on / off 改总开关，默认开
bruma ship owner/repo#123                             # 把已登记项目的 PR 交给常驻 Worker 处理
bruma pending                                          # 查看等待本机裁决的任务
```

首次登记只写主仓库的 `.bruma/project.yml`，不建远端、不推送。独立模式安装 hook 或登记时会给 Git 全局忽略追加 `.bruma/`；这也影响其他仓库，切回中台不会自动移除。私有项目配置必须未被 Git 跟踪，并确保整个 `.bruma/` 被忽略。共享的 `.bruma/review.md` 可以随代码跟踪。两份配置并存、配置损坏时先备份并人工修复。
登记时将主仓库真实路径写入本机 `executor.json` 旁的 `project-paths/`。注销保留路径和 `.disabled` 配置，可从列表恢复。独立模式的构建、提交标题和 worktree 位置规则只约束已登记项目。

仅登记不联网。登记 CI/CD（含骨架）或确认启用时，用本机 `gh` 查询当前账号和目标仓库的写权限。无写权限时先 fork 并切换 origin，或选 `none`。有写权限但仓库属于其他人或组织时，在 Bruma.app 二次确认，或核对目标后在命令末尾加 `--confirm-external-owner`。确认启用后，批准记录保存在 `approved-configs.json`，定时准入不重复查询权限。

- 已有 `.bruma/delivery.yml`：用 `bruma project migrate --description "一句话说明项目"`，校验后备份到 `.bruma/delivery.yml.bak`，保留原件。目标或备份冲突不会覆盖。
- Git 已跟踪 `.bruma/project.yml` 或 `.bruma/delivery.yml`：核对后给迁移命令加 `--untrack`，只取消对应配置的跟踪，检查 `git diff --cached`；不会提交或清除历史。已有 `project.yml` 只备份到 `project.yml.bak` 并原样保留，不需要再给说明。
- boxci 只读取 `.bruma/project.yml`。只想运行测试或构建时，设 `integration: none`，把阶段写入 `ci.stages`。
- `ci` 写 boxci 的 `stages`、`box`、`local` 等，`cd` 写交付配置。旧的顶层阶段和 `delivery` 仍可读，同一能力不要新旧混写。`ci.check`、`ci.evaluate.stage` 必须引用已定义的阶段，也兼容原来的 `cd` 或 `delivery` 位置，不要重复声明。总开关在 `executor.json` 旁的 `worker.json`，关闭不影响本机项目管理和心跳。

**独立任务发现。** 只有总开关开启且已登记的项目配置了 CI 或 CD，常驻进程才通过 `gh` 只读查询 GitHub。启动、重新开启和恢复登记都会触发补扫。核实仓库和默认分支后校正本机 `origin/HEAD`，不 fetch、不切换分支；核实失败会报错，不猜 `main`。分页查目标分支的同仓 PR 和提交状态，跳过 fork、工单和没有“打回待修”标签的草稿。

`bruma worker cicd status` 显示任务和停因，`--json` 中的 `health.tasks` 包含目标提交与步骤进度。配置了发布时，只看默认分支上跳过已确认文档和版本提交后的最新候选。缺少可信发布结果的历史提交停在 `verify`（待核对），不会逐个补发。心跳不是交付凭证，重启从 GitHub 重新核对。`bruma worker cicd off` 或注销项目后，已发出的操作可以收尾，但不会启动下一项写入，也不自动回滚。重开或恢复登记后先对账。

<a id="standalone-ci"></a>
### 独立 CI

在主仓库 `.bruma/project.yml` 配置。例如，使用 Node 内置测试器，普通检查只跑项目自己的测试，评估命令只跑评估目录：

```yaml
description: 示例项目
ci:
  stages:
    test: 'node --test test/*.test.mjs'
    eval: 'node --test --test-reporter=junit .bruma/tests/*.test.mjs > "$OUT/eval.xml"'
  check: test
  evaluate:
    stage: eval
    dir: .bruma/tests
    examples: [test/example.test.mjs]
    junit: $OUT/eval.xml
```

- `check` 未指定时只认 `test`，没有就暂停。`examples` 可省，写了就要在默认分支上存在。在 Bruma.app 的「设置 → 评估模型」里填写 API 地址、模型名和 API Key，独立模式从下一次评估起生效，不中断已发出的请求。应用把密钥以明文保存在 `~/.local/share/bruma/secrets.json`（权限 `0600`），独立执行方每次评估时直接读取，不写入项目或环境变量。文件权限不能隔离同一用户的其他进程。升级后不读取或迁移旧密钥存储，若此前只在那里保存过密钥，请重新填写一次。独立 Worker 只用一个模型生成行为测试，失败不切换模型，也没有批评环节。模型只收到 PR 目标、代码差异、仓库路径、项目描述和选定参考材料，不给工具。缺少模型或评估配置不算评估通过。
- 执行方 fetch 最新默认分支和 PR，在分离检出里合成待测提交。BoxCI 的 `--config` 指向主仓库，输入是临时 HEAD 的归档。默认在当前 Worker 的临时目录执行所有阶段（省略 `ci.box`，或写 `worker`、`local`）。临时目录不是沙箱，项目代码和模型生成的测试都会在本机运行。命令和环境变量中不要放密钥。评估报告放在 `$OUT` 顶层，Mac 需要 `/usr/bin/xmllint`。
- 需要远端执行时写 `ci.box: 4c8g`（换成实际 InstaBox 机器名）。可用 `ci.local: [test]` 让轻阶段留在本机；一轮只要有一个阶段不在列表里，整轮上机器。`--box <机器名>` 强制远端，`--box worker` 或 `--box local` 强制本机，均覆盖项目设置；`BOXCI_BOX` 不再选择机器。
- `bruma/check` 记普通检查，`bruma/eval/…` 记逐例结果，`bruma/review` 记结论；状态在 PR 头提交上，绑定默认分支提交和配置版本。PR 评论列出对照结果和失败复现方法。原件放在 `refs/bruma/eval/<编号>`，不推作者分支、不改草稿或标签。需要 GitHub 状态、评论和创建该引用的权限。
- 基线或配置变化重新测。`repair` 等作者推新 head；同一基线和配置下只复跑上次失败的评估文件，普通检查仍重跑。复测仍失败或有逐项争议时停在 `manual`，不自动裁决。缺原件或无法核实本轮报告时不放行，机器暂不可用时 `retry` 等下一轮。

#### Go 评估：把 `go test -json` 转成 JUnit

下面示例假设 `go.mod` 在 `backend/`，评估目录只放生成的 `*_test.go`。在项目描述里写清包名。每个文件只有一个顶层 `TestXxx`，与 `cases[].name` 完全一致，不加构建限制，不跳过。示例中的 `scripts/go-junit.py` 是项目自备的转换脚本（不是 Bruma 内置命令），须在基线和合并快照中都可用，也可以在同一步用 Python heredoc 内联。

```yaml
description: Go 服务，评估测试使用 package bruma_eval_test
ci:
  box: 4c8g
  stages:
    test: 'cd backend && go test ./...'
    eval:
      - |
        status=0
        (cd backend && go test -count=1 -json ./bruma_eval) > "$OUT/eval.json" 2> "$OUT/eval.stderr" || status=$?
        python3 -I scripts/go-junit.py "$OUT" "$status"
        exit "$status"
  check: test
  evaluate:
    stage: eval
    dir: backend/bruma_eval
    junit: eval.xml
```

转换脚本从第一个参数指定的目录读 `eval.json`、`eval.stderr`，按以下约定写 `eval.xml`。即使 Go 返回非零，也要先写报告，再原样返回 Go 的退出码。

- 按 `Test` 的第一个 `/` 前的名字收集 `output`。只为顶层 `pass`、`fail`、`skip` 写 `<testcase>`，`name` 用顶层函数名，`classname` 用定义它的仓库相对文件路径。`t.Run` 子测试不单列；把失败输出连同子测试输出放入父用例 `<failure>` 正文，并同步写到 stderr。保留 `_test.go:行号:`、got/want 或 testify 原文，不把所有异常硬标为 `AssertionError`。
- `skip` 写 `<skipped/>`，不能省略或记为成功。`build-output` 和 Go 的 stderr 同步写入运行日志。遇到 `build-fail` 或退出非零且没有测试结果时，写 `<testcase classname="backend/bruma_eval" name="build"><error message="build failed">编译器原文</error></testcase>`。用 XML 库转义输出，保留文件、行列和包路径。
- 只有合并快照通过且基线编译诊断能逐条对应到评估文件、本模块内本次新增的包或声明时，才把缺失项作为通过的对照证据。其他编译错误、跳过和无法确认的失败不能这样放行。

<a id="standalone-cd"></a>
### 独立 CD

**开启前先确认权限和命令。** 在主仓库的 `.bruma/project.yml` 写 `cd: { merge: squash }` 就允许自动合并符合条件的正式 PR（也可选 `merge` 或 `rebase`）。旧 `delivery` 配置同样生效。只开 CD 不跑 Bruma CI；同时开 CI 时，必须有当前 base、head、配置和评估原件对应的检查、逐例结果与结论。只开 CI 不会合并或发布。

- 在项目的 `.bruma/project.yml` 写 `lanes: { confirm: ["migrations/**", "scripts/deploy.sh"] }`。`lanes.confirm` 默认空，路径写法同 `lanes.critical`。两者命中都走完整流程，即使只改文档也不豁免；`confirm` 还会在合并前停在 `manual`，等待本机批准。独立 Worker 不再读取全局 `confirmPaths`，升级时请将需要的规则写进各项目并重新确认配置。GitHub 只展示依据和结论，评论不能批准。目标变化、超时或重启后，未合并的 PR 不沿用旧批准。从当前分支推送并创建 PR 后，`bruma ship owner/repo#123` 通过 Worker 的同一任务队列触发指定 PR；`bruma pending` 查看待裁决项。本机 `approve`、争议提交和裁决命令尚未接入，相关任务停在 `manual`。
- 同仓串行。合并前复核目标，`bruma/merge` 在 PR 头提交记录意图，实际合入以 GitHub PR、合入树和基线为准。配置 `cd.publish` 或 `cd.version` 才进入版本步骤，按提交决定是否切版，生成版本时推送 tag 并创建 GitHub Release。自定义 `version` 命令用 `BRUMA_VERSION` 改版本文件。需要相应的合并、推送、Release 和提交状态权限。
- `cd.publish` 是在 Mac 目标检出里执行的发布命令，`BRUMA_COMMIT` 是实际目标 SHA。`cd.health` 应输出一行含 `version` 的 JSON，版本须能与目标提交比较。已包含目标就不发；发布前版本不明也不发。未配置 `health` 时只报告“发布命令成功，未核验”。这些命令在本机执行，临时检出不是沙箱；不要把发布放进 BoxCI。
- 合入提交的 `bruma/version` 记目标，`bruma/publish` 依次记录意图、命令结果和核验结果。中断或结果不明只核对、不重发；明确失败间隔至少 10 分钟，最多执行 3 次。退出码 3 表示还有人工步骤，不自动重试。没有默认的自部署、探活或回滚命令。

**只升级这台 Mac 上的 Bruma：** 已安装独立 Worker 且 `bruma health` 能报出当前提交时，可在 Bruma 项目的本机 `cd` 配置中加入：

```yaml
cd:
  merge: squash
  publish: ./scripts/deploy-local.sh
  health: bruma health
```

脚本从目标检出同步到 `~/.local/share/bruma/release`，写入 `VERSION`，按锁文件更新依赖，刷新已有软链并重装 Hook。不读 `deploy.env`，不走 SSH 或中台。没有 LaunchAgent 时跳过应用安装；已有应用热换失败时，若有 `release.prev`，恢复上一版并重装旧 Hook 和应用，发布仍报失败。独立模式的 `bruma health` 输出含 `version` 的单行 JSON，离线退出码为 1，不能作为发布成功的依据。

**中台模式：**

执行方由 Bruma.app（`mac/app/`）跑着：Bruma.app 常驻 Mac 菜单栏，登录就起，崩了由 launchd 拉起（LaunchAgent `io.github.nooobhh.bruma`）；中台模式下它守着可选的 SSH 通道（本机 4517 转到中台）和执行方（`node bin/executor.mjs`），哪个退出了就重起。中台模式下，Bruma 每 10 秒查询一次中台。点开雁群图标可看面板上的状态灯，右键菜单的第一行会显示当前状态。绿色表示执行方在线，黄色表示中台可达、执行方还在连接，红色表示连不上中台。退出后用 `bruma app install` 或从 Finder 打开再起。

Bruma.app 只由 launchd 起：从 Finder、终端打开的会交给 launchd 起它管的那个，自己退出，所以不会有两个 Bruma.app、两个执行方。发布时执行方收到 SIGHUP 在进程里换上新代码，手上的交付接着跑完再退出、由 Bruma.app 重起；`mac/app` 变了才重新构建 Bruma.app，新构建的先自检一次（起来、画一次菜单栏就退出）才换上，它等执行方换完代码自己退出，launchd 用新的拉起。Bruma.app 起来时读设置（`executor.json`），在跑时 `app install` 不改它：要换（`--tunnel`、`--worker` 等）得重起 Bruma.app，执行方手上的活会断，所以先挑个没活的时候 `app remove`，再带新参数装；node 沿用上次装时的。执行方以前装在 Alma 的插件里，Alma 会让闲着的插件休眠、执行方跟着停，所以搬了出来，插件已经删了。

执行方挂着中台的广播，有活就领，在项目里开 worktree（`~/bruma-work/<工单前8位>`，分支 `bruma/<前8位>`）。要持续对话的活交给 herdr 开会话；一轮能做完的无头活直接起 `codex exec`（免审批、无沙箱，没人在场）。agent 自己用 `bruma report` 回报；你的回答转回原会话（无头的用 `codex exec resume` 接着做）；停了却没回报，它会报一条让你去看。新目录的信任确认由它替你选“信任”，只限它自己建的目录。

herdr 会话由执行方直接用 herdr-core 的 `hc` 命令开，不经 Alma。会话带两个标签：`herdr.space` 让它归到项目的工作区，Alma 和手机上才看得到、接管得了；`bruma.ticket` 记着是哪张工单。开完执行方会向 Alma 核对一次，Alma 列不出来就通知你。中台派的会话由中台跟（agent 回报、停了没回报替它报、要拍板走待决定），不让 Alma 再跟一遍；工单结束半小时后执行方收掉它的会话，要接着做用开发线上记的续接命令；之后每小时那遍清理会清掉它的 worktree 和 `bruma/<前8位>` 分支，只清做完了的（PR 已合并、或一个提交也没有，工作区干净），没合并的改动留着，没清成的下一遍接着清。

bruma 用到的 Alma 本机接口和文件（统筹的登记、herdr 会话列表、会话休眠、发通知用的定时任务、线程所在的项目目录）都没有文档，Alma 又更新得勤。Alma 每换一个版本，执行方把这些接口只读地调一遍：都认得只在 `~/.local/share/bruma/alma.json` 记一笔；有认不得的（要连着两次，免得 Alma 刚启动答不上）就通知你，并以一条需求递给中台开单修，和你交办一样经研判。会改东西的接口（叫醒会话、归档对话、建定时任务）不在这里查。另外 Alma 换过版本、且距上次审计满 7 天，执行方递一张调研需求给中台：对照 bruma 的依赖（这些写接口、`alma` 命令行、Alma 管 herdr 会话的做法、hook）读新版的更新说明和代码，报告写进主检出的 `docs/specs/alma-audit-<版本>.md`，不改代码；头一回只把当时的版本记成起点，没开成单会告诉你。

CI/CD 和 coding agent 分开：agent 只管开发到开出 PR。只有已接入 Bruma 交付的项目由执行方每 90 秒查一次并自动处理非草稿 PR。项目可以先独立开发并稳定测试，之后再逐个接入。已接入项目的交付依次是：boxci 检查、Codex 审查、批评意见、合并、切版本、发布和线上核对。打回会转成草稿并把意见交回原会话，推送修复后自动重新交付。

**上线后告诉派活方。** 多步任务用 Alma 的统筹派：herdr 里的一个会话（Claude Code、Codex）用 `alma lead spawn` 开子会话，派活方从 Alma 的统筹登记里查；往别的 herdr 会话里发话派活（`alma herdr send/run`、`hc send`）时执行点拦截顺手记下谁派的，`hc run` 起的子会话 herdr 自己记了父终端。干活的会话 `bruma ship` 时认出派活的是谁，记下这次提交。交付有了结果，执行方用 `hc send` 发回派活的会话：一个会话的提交全部上线、它没在干活，发一条汇总；某次提交最终没成（审查三轮不过、发布试满、PR 被关）马上说；提交 2 小时还没上线说一次卡在哪。审查打回不发，照旧交回干活的会话。派活会话停在选择题上就下一分钟再发，它不在了转告你。派出去的会话每停下一轮，它最后说的话转给派活方（统筹的子会话由 Alma 报给统筹）。派出去的会话要派活方点头才能提交：还有要你定的事就不交付，派活方按推荐定（重要的问你），全部确定后回一句以“提交”开头的话，它照着改完才能 `bruma ship`，否则 ship 拦下。执行方自己给中台工单开的会话没起来，关掉重开，一共开 3 次，还不行告诉你。统筹做完的子会话自己收尾：统筹标了做完（`alma lead archive`）、它没在干活、没有提交在等交付，满 30 分钟执行方归档它在 Alma 侧栏的对话（归档列表里能重开、接着原来的对话；agent 已经退出的直接关掉，要接着做用 `bruma resume`），派到别的电脑的、Alma 对话当的子会话不管。Alma 派的由 Alma 自己跟，中台派的走工单，都不记；你收到的交付通知不变。记录都在本机 `~/.local/share/bruma/handoff/`，不查 GitHub（超时那一下除外）。

```bash
bruma app install --mode hub  # 构建、装进 ~/Applications、登录自启；设置在 ~/.local/share/bruma/executor.json
bruma app remove       # 停掉、不再自启（执行方和通道一起停）
```

用 Claude Code 还是 Codex 按中台配置里的规则定，见 [docs/hub.md](hub.md)。日志在 `~/.local/share/bruma/executor.log`，Bruma.app 自己的（子进程退出重起、状态变化）在 `app.log`。

### Mac 上的个人设置

独立模式的项目设置只保留「默认项目目录」，用于手动登记时选择起始位置，不限制登记范围。保存设置时会移除下例中的 `owners`、`exclude`、`production`、`confirmPaths`、`evaluationBox`。高风险路径请迁至各项目 `.bruma/project.yml` 的 `lanes.confirm`，执行机器改用 `ci.box`（默认本机）。

中台模式仍可配置哪些仓库算你的开发项目、哪些机器是线上，写在同一份 `~/.local/share/bruma/executor.json` 里（`bruma app install` 写的那份，装好后手动加这几项；没装 Bruma.app 也可以自己建）。执行方、拦截和同步的 hook、`bruma init` 都读它，没写的按默认：

```json
{
  "projectsRoot": "~/Project",
  "owners": ["your-github-name"],
  "exclude": ["work"],
  "production": ["prod-1"],
  "evaluate": [
    { "env": "EVAL_MODEL_KEY", "model": "independent-review-model" }
  ],
  "evaluationBox": "worker",
  "confirmPaths": []
}
```

- `projectsRoot`：默认 `~/Project`。两种模式下，设置和 `--projects-root` 的相对路径都从当前用户的 `HOME` 算，不随命令所在目录变化；`code` 与 `~/code` 等价，软链按目标目录认。显式安装参数写为绝对路径；升级不改写已有相对值。若旧设置依赖某个工作目录，请改用绝对路径。
- `owners`：不限制独立 Worker 登记或接入。中台模式下，origin 在这些账号下的仓库才算你的（同步、接交付、提交标题要英文）；不写就是 GitHub 上的都算。`bruma init` 把新仓库建在 gh 登录的账号下，写了 owners 的话这个账号要在里面，不在就不建、由你定建在哪。
- `exclude`：不影响独立 Worker 登记或 Hook。中台模式下，项目根下不算开发项目的目录（相对项目根或绝对路径），不同步、不接交付、拦截也不管它的提交和编译。
- `production`：线上机器的 SSH 主机名，中台派的工单会话连不得；不写就不拦。
- `evaluate`：只配置一个评估模型。为兼容旧配置仍使用数组，只读取第一项，保存设置时只保留这一项。`model` 是网关模型名，`env` 是本机密钥文件中的键名。密钥优先使用 `secrets.json`，缺失时依次回退到同名环境变量、`~/.config/bruma/jev.env`；文件格式损坏会报错。API 地址优先使用 `modelBaseURL`，清空后依次回退到环境变量和 `jev.env` 的 `JEV_BASE_URL`。

**何时需要重启。** 独立模式下，默认项目目录、CI/CD 总开关、模型地址、模型名和 API Key 保存后无需重启。任务工作目录（`workRoot`）仅中台模式使用。切换运行模式、更改 Worker 或主机名称，或在中台模式下修改配置或保存密钥，需重启 Bruma.app。将设置改回启动值会取消提示（中台已保存密钥除外）。点击「立即重启」会停止子进程，由 launchd 重新拉起应用；有排队或执行中的任务时会先确认，建议等任务结束。

- `evaluationBox`：中台模式的评估执行目标，默认 `worker`。
- `confirmPaths`：旧中台的确认路径。独立 Worker 使用项目的 `lanes.confirm`。

hook 每次现读，改了马上生效；执行方起来时读，改了要重起 Bruma.app 才认。

仅中台模式保留审查意见的批评环节。批评模型写在 `~/.config/bruma/jev.env`（或环境变量）：`CRITIC_MODEL` 不写是 `claude-sonnet-5-5`；`CRITIC_FALLBACK` 是主模型没线路时换用的，不写就不换。两个都要和审查用的 Codex 不是同一家。

## 通知和回答

配置里写了 `notify: apprise`，中台把通知交给收件服务，由那台的 apprise（配置 `bruma`）发出去，飞书群里收到的是卡片；不经 Mac 和 Alma，合盖、Alma 没开都照样收得到。再配上飞书应用机器人（见 [docs/hub.md](hub.md) 的“配置”），带选项的待决定由它发成按钮卡片，点一下就交回中台，卡片当场变成“已选”；没配、或者没带选项的，回答还是经 Alma：把通知里的编号和选项告诉它。

配置里写了 `notify: alma`，中台有待决定或结果要告诉你时，会在 Alma 里建一个一次性定时任务，让 Alma 在主对话里把通知原样说一遍，说完再把任务删掉。这是实测下来唯一会推到手机的方式；你正在用 Mac 时 Alma 不推手机，消息只出现在主对话里。

你在主对话里直接回一个选项，Alma 按 [skills/bruma/SKILL.md](../skills/bruma/SKILL.md) 的说明运行 `bruma answer` 交回中台。中台只认第一次回答，而且必须是给出的选项之一。“已接单”和“拿不准没接”在你交需求的当时就有结论，由 `bruma request` 当场带回，不另发通知。

`notify: alma` 要中台和 Alma 在同一台机器上；中台在服务器上时用 `notify: apprise`，经收件服务发到飞书。

Alma 改写了通知、那一轮出错或迟迟没说，都记在中台的输出里；没发出去的通知留在中台的发件箱（`bruma outbox`），稍后重试。

## Alma 直接做的事：只登记，不绕一圈

你交办的事 Alma 自己接手去做，不用先交给中台再等它派回同一台 Mac。非开发的事（后台任务、子 Agent）它派出去之前 `bruma track "<你的原话>"` 登记成一张已经在做的单，结果回到主对话时用 `bruma report` 报结局；当场在对话里做完的事不登记。这类单中台只记账：不研判、不派给执行方、不另发通知（结果 Alma 自己在对话里说）。

开发的活 Alma 交给 herdr，不用登记：会话的进度由 agent 上的 hook 自动记在开发线上（见下），开出的 PR 照“非草稿 PR 自动交付”走。

你明说“交给中台”时才走 `bruma request`，由中台研判后派给执行方。机器来的事件也走这条路。

## 执行点拦截：规矩写进 hook，不靠提示词

“整仓编译放 InstaBox”“接入交付的仓库不自己合并”这类规矩，只写在提示词里会被忘掉。`bruma hooks install` 在 Claude Code、Codex、Alma 跑 shell 命令之前加一道检查（`mac/hooks/guard.mjs`）：

- **整仓编译和全量测试**：只有指定远端 `box` 时才拦 `npm test`、`npm run build` 等未声明在 `local` 的阶段。Go、Rust 整仓和镜像构建仍单独拦截；项目默认本机时可用 `boxci run <阶段> --box <机器名>`。只测一个包或文件的照常在本机跑；设置里排除的目录不管。
- **接入交付的仓库**：拦 `gh pr merge`、调合并接口、推到 main；会话不自己开 PR，草稿也不开（中台派的工单分支除外）：你说提交时由 `bruma ship` 开。只改 README.md、README.zh-CN.md 的提交可以直推 main；只改文档的分支不让单独开 PR，跑 `bruma ship` 直接合入。没接入交付的仓库照旧。
- **worktree 的位置**：`~/Project` 下把 worktree 建在仓库旁边的（`git worktree add ../<仓库>-<主题>`）拦下，让它建到仓库里面的 `.worktrees/<主题>`。建在旁边的话 `~/Project` 里越堆越多、boxci 把它当成另一个项目、Claude 还要重新问信不信任这个目录；建在仓库里沿用项目的信任。临时目录、执行方的工作目录不管。
- **多步任务用统筹**：Alma 看板停用了，在看板上开工（`alma board new/add/run/send`、挪进进行中）拦下，指向统筹。统筹模式开着才能开子会话：从没开过的先 `alma lead start`；你关了统筹模式的会话就自己做，开新的子会话、自己 `alma lead start` 重开都拦下（已有的子会话照常转话、等、标做完），要再派由你从标签页菜单打开。一个统筹同时在干活的子会话最多 3 个（刚开两分钟内的也算），统筹开的子会话不再往下派：同时跑太多会话会拖垮 herdr。
- **中台派的 herdr 会话**：拦 `alma herdr follow` 去跟它们（看会话上有没有 `bruma.ticket` 标签）。Alma 自己开的会话照常跟。

它防的是忘，不防故意绕（写进脚本再跑的命令看不到）；自己出错一律放行，拦过什么记在 `~/.local/share/bruma/guard.log`。只管 agent，不管你自己在终端敲的命令。你确实要让某个 agent 放开时，启动它前设 `BRUMA_GUARD=off`。

Codex 的 hook 要信任一次才生效：在 codex 里输入 `/hooks` 信任 bruma 那一条（没信任时它会悄悄跳过）；执行方起的无头 codex 自带跳过信任的参数。Alma 拦下时看不到原因，所以改写成一条打印原因的命令交给它。

你说“提交”时 agent 跑 `bruma ship`：它按项目 `lanes` 的规则算这次改动走哪条路。只改文档的直接合入；没碰关键路径的小改动（默认不超过 30 行、3 个文件）检查通过后直接合入，不开 PR、不审查，要上线的照常发布；其余的当场开 PR 走完整流程（说明由 agent 写好用 `--body-file` 带上）。干活期间没有 PR，只有提交的那一刻、要走完整流程的才有。规则和写法见 [docs/hub.md](hub.md) 的“改动走哪条路”。指定远端机器的项目可写 `local: [test]`，让轻量检查留在本机。

绕过去的事后兜底：执行方每次查 GitHub 时，顺带查最近两天有没有没走审查就合进 main 的 PR、没走 PR 直接推进 main 的提交，有就经 Alma 告诉你。

```bash
bruma hooks install    # 挂上；改了拦截规则重装一次
bruma hooks remove     # 摘下
```

同一条命令还给 Claude Code 挂一个四件套自审提醒（`mac/hooks/docs-check.mjs`）：改了 `~/Project` 下的 CLAUDE.md、README（含 README.zh-CN.md）、ROADMAP，提醒它按 docs-contract 技能自审；同一个文件一个会话只提醒一次。

公开仓库还多一道推送前查私有词（`mac/hooks/private-words.mjs`）：公开仓库里分支一推、PR 一开就公开了，所以在推送那一刻查，不等合并。词表是本机的 `~/.config/bruma/private-words.txt`，一行一个（空行和 `#` 开头的不算），不分大小写、按子串找。

- **装在哪**：`bruma hooks install` 问 GitHub 你账号下哪些仓库是公开的，往项目根下这些仓库的 `.git/hooks/pre-push` 装一个包装；不再公开的摘掉。仓库已经有自己的 pre-push、或设了自己的 `core.hooksPath` 的不动，装的时候说一声。没有词表就不装（别人用 bruma 不受影响）。发布时会重跑 `hooks install`，新公开的仓库下次发布就装上。
- **查什么**：要推上去、远端还没有的提交：提交信息、加上的行、新文件的路径；附注标签查它的说明。删掉的行不查。有词就不推，说清是哪个提交、哪个文件、哪个词。
- **PR 的标题和说明**：不经 git 推送，`bruma ship` 在公开仓库开 PR 前用同一份词表查。
- **查不了就不推**：装了检查的仓库词表不见了、git 出错，都拦下。
- **管不到的**：直接写到 GitHub 上的文字，比如执行方贴的审查意见、工单会话自己开的 PR 说明。密钥交给 GitHub 对公开仓库的推送保护。

## 开发进度同步：你在哪个项目做到哪了

你在电脑前直接用 Claude Code、Codex 开发时，中台原本什么都不知道，要等开出 PR 才看得到。`bruma hooks install` 同时会在这两个 agent 上挂一个同步的 hook（`mac/hooks/sync.mjs`）：会话开始、你说一句话、一轮结束、会话结束时各记一次。会话是在终端、桌面版还是 herdr 里开的都一样，不依赖 Alma。

- **记什么**：项目、分支、目录、会话编号（续接时用）、每一轮你说的话和它最后一条回复；项目的记忆文件和 ROADMAP 的“当前主线”有变化时整份带上。
- **不记什么**：对话原文和工具输出不传。留下的两段话限长，像密钥的字段会遮掉（防不小心，不保证遮全）。
- **哪些项目**：只同步开发项目，即项目根下 `origin` 在你的 GitHub 账号下的仓库；没推上 GitHub 的、别人的仓库不同步；设置里排除的目录一律不同步（见下面“Mac 上的个人设置”）。
- **断线**：先写到本机磁盘再发，中台连不上（比如 Alma 没开、通道断了）就留着，下次触发时补发。出错不出声也不拦，记在 `~/.local/share/bruma/sync.log`。

中台把它们按“项目 + 分支”归成一条条开发线，只记账：不研判、不派工、不发通知，也不往这些会话里发话。

```bash
bruma lines            # 最近两周有动静的开发线，每条带最近一轮
bruma line acme  # 一个项目的各条线、最近几轮、续接命令、当前主线和记忆
```

输出最后一行写着数据截至什么时候：同步悄悄坏了的话，从这里看得出来。某个会话不想记，启动 agent 前设 `BRUMA_SYNC=off`。

### 离开电脑接着做

```bash
bruma resume acme                        # 在 herdr 里续上这个项目最近有动静的那条开发线
bruma resume acme --branch feat/billing  # 点名哪条分支
```

它在原目录用原会话编号把会话续上（`claude --resume`、`codex resume`），之前的对话都在；会话归到项目的工作区，Alma 和手机的 herdr 里就能接管。同一个会话续过还开着的话直接用它，不重复开。你在手机上对 Alma 说“接着做 acme”，它跑的就是这条命令。中台不会自己去续你的会话，只在你明说时才续。

### Alma 定时拉汇总

```bash
bruma digest          # 上次拉取之后的变化；拉一次记一次位置
bruma digest --peek   # 只看，不记
```

汇总由中台用代码拼，不经模型：哪些开发线有动静、最近一句说了什么、哪些项目的当前主线和记忆变了（记忆只说是哪几条，不带内容）。按上次拉到的位置给增量，Mac 合盖错过一次，下次一并补上；没有变化时只有一行。Alma 的定时任务每天拉两次，读完不给你发消息。

## 部署

中台常驻一台服务器，用 systemd 托管、只听本机，账本和发件箱都在那里。Alma 在 Mac 上，是你的个人 Agent，手机连它。Mac 上的 Bruma.app 做两件事：起一条 `ssh -L 4517` 通道连中台；跑执行方（领活、开 herdr 会话或无头跑 Codex、交付）。

Mac 合盖时手机进不来；机器来的事件照样进中台，派的活在中台排着，Mac 回来再领；通知由中台经收件服务直接发，不等 Mac。

中台对外收发的那一头是另一台机器上的收件服务：中台那台不对外开门，也可能连不上 Telegram。收件服务那台跑两样：收件服务（`server/inbox/`，各来源把事件推给它，它存一份再交给 apprise，中台来拉；中台的通知也经它交给 apprise）和 apprise（往飞书、Telegram 等渠道发通知）。安装和接口见 [docs/hub.md](hub.md) 的“收件服务”。

```bash
bruma app install --tunnel hub-host     # Mac：经 SSH 连中台
```

中台的 `hub.yml` 写 `notify: apprise`，通知经收件服务发到飞书群；写 `none` 时通知只排在发件箱里，没有谁去发。

中台、收件服务各放哪台，写在跑发布的那台 Mac 的 `~/.config/bruma/deploy.env`（每行 KEY=VALUE；没有它发布脚本不发，不按默认猜）：

```bash
BRUMA_HUB=hub-server          # 中台放哪台：ssh 主机名
BRUMA_HUB_DIR=bruma-hub       # 代码放那台的哪个目录，相对的在家目录下，默认 bruma-hub
BRUMA_INBOX=inbox-server      # 收件服务放哪台：ssh 主机名；不装写 none（不收外部告警，通知也不经它发）
BRUMA_INBOX_DIR=bruma-inbox   # 默认 bruma-inbox
# BRUMA_HUB_PREV、BRUMA_INBOX_PREV：上一版留哪，默认 <目录>.prev
```

两个角色可以放同一台，各用各的目录和上一版（默认就是分开的；配成共用一个，发布脚本不发：共用的话版本号也共用，中台会当成自己已是新版、不重启）。头一次往一台服务器上放：写好 deploy.env，跑一次发布把代码同步过去（那台还没装成服务时只同步代码，照常往下发），再到那台的代码目录里装服务：`deploy/server/setup.sh hub`（先写好那台的 `~/.config/bruma/hub.yml`）、`deploy/server/setup.sh inbox`（见 [docs/hub.md](hub.md) 的“收件服务”）。机器之间只走 SSH，中台不对外开门。

bruma 自己也走交付：PR 合并后，`scripts/deploy.sh` 按 deploy.env 把合并后的代码发到收件服务、中台（起不来就换回上一版）和 Mac 的发布目录 `~/.local/share/bruma/release/`。服务器上的服务只在它用到的代码变了才重启（收件服务看 `server/inbox/`、`bin/inbox.mjs`；中台看 `server/`、`shared/`、`bin/bruma.mjs` 和依赖，切版本只改版本号不算），没变的照样同步代码、换上新的版本号；读不到线上的版本时照常重启。Mac 上的执行方、`bruma` 和 `boxci` 命令、技能软链、hook 都从发布目录取，开发目录里改到一半的代码不会跑起来。中台的 `/health` 带自己和连着的执行方的版本，`bruma health` 两边都换上这次合并才算上线。

执行方坏了、交付发不出修复时，手动发布一个好的提交：

```bash
git checkout <好的提交> && BRUMA_COMMIT=$(git rev-parse HEAD) ./scripts/deploy.sh
```

## 安装

```bash
npm install
ln -s "$PWD/bin/boxci.mjs" ~/.local/bin/boxci
ln -s "$PWD/bin/bruma.mjs" ~/.local/bin/bruma
ln -s "$PWD/skills/boxci" ~/.claude/skills/boxci
ln -s "$PWD/skills/bruma" ~/.claude/skills/bruma   # 装在 Alma 那台（Mac）
```

第一次发布（`scripts/deploy.sh`）会把这些软链改指发布目录，之后由交付更新。

boxci 需要本机已登录的 `instabox` 命令；通知需要本机在运行的 Alma 和 `alma` 命令；整个项目需要 Node 22.18 以上。

## 命令一览

- `npm test`：单元测试（boxci、核心域、中台），不联网
- `npm run typecheck`：`server/`、`mac/`、`shared/` 下 TypeScript 的类型检查
- `boxci run <阶段>...`、`boxci status`：见上
- `bruma serve`、`bruma --help`：中台常驻进程和它的命令行，见 [docs/hub.md](hub.md)
- `bruma app install`：装上 Bruma.app，首次默认本机独立；连中台用 `--mode hub`
- `bruma ship`：提交改动，按规则走免检、直通或完整流程（`--dry` 只算不做）
- `bruma track`、`bruma report`：Alma 自己接手的事登记和回报，见上
- `bruma hooks install`、`bruma hooks remove`：执行点拦截、开发进度同步和四件套自审提醒，见上
- `bruma lines`、`bruma line <项目>`：开发线，见上
- `bruma resume <项目>`：在 herdr 里续上原会话；`bruma digest`：给 Alma 的增量汇总，见上
