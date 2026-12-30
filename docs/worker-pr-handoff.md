# 独立 Worker：从登记到交付

Bruma 的唯一开发主线是 macOS 独立 Worker。Bruma.app 守护本机进程，Coding Agent 提交分支并创建 PR，Worker 执行项目允许的步骤。配置启用和争议裁决由人决定。

## 登记与确认

1. 按 [README](../README.zh-CN.md) 安装，在 Bruma.app 的「项目」页登记 Git 仓库。只登记不交付。要起草 CI 配置，可在新项目中运行 `bruma project register --description "项目说明" --integration ci --draft`。
2. 在主仓库被 Git 忽略的 `.bruma/project.yml` 补齐配置，去掉 `status: draft`。用 `git check-ignore -v .bruma/project.yml` 核对忽略规则。若配置已被跟踪，先停下核对，不把本机配置混进 PR。
3. 在本机验证命令和报告。用户核对仓库、接入范围、执行位置、命令与关键路径后，在 Bruma.app 点击「确认启用」或亲自在终端运行 `bruma project confirm`。批准记录绑定仓库、接入范围和配置哈希，变更后需重新确认。
4. `bruma health` 查在线情况和版本，`bruma project list` 查登记和配置状态，`bruma worker cicd status` 查总开关、任务和停因。只有已登记、确认启用 CI 或 CD 且总开关开启的项目才进入自动调度。

接入需要指向 GitHub 的 `origin` 和有写权限的 `gh` 账号。仓库不属于当前账号时还需用户确认归属。关闭总开关不会撤销已发出的操作。

## CI 配置示例

以下示例假设项目使用 Node.js 内置测试器，测试无需安装额外依赖。`test` 只跑项目测试，`eval` 只跑生成的评估文件。只使用 `boxci`、不自动交付时设 `integration: none`。

```yaml
description: 示例项目，使用 Node.js 内置测试器
integration: ci
lanes:
  critical: ["src/auth/**"]
  confirm: ["migrations/**"]
ci:
  stages:
    test: 'node --test test/*.test.mjs'
    eval: 'node --test --test-reporter=junit .bruma/tests/*.mjs > "$OUT/eval.xml"'
  check: test
  evaluate:
    stage: eval
    dir: .bruma/tests
    junit: eval.xml
```

- `ci.check` 与 `ci.evaluate.stage` 必须指向不同的已定义阶段。可用 `ci.evaluate.examples` 指定默认分支上已有的参考文件。JUnit 报告放在 `$OUT` 顶层，测试失败也要写出报告并保留非零退出码。Mac 解析报告需要 `/usr/bin/xmllint`。
- `boxci` 读取已提交的 HEAD，默认在本机临时目录执行。worktree 用 `boxci run --config <主仓>/.bruma/project.yml test`。指定 `ci.box` 后，只有整轮阶段均在 `ci.local` 中才留在本机，否则整轮送到指定机器。
- 使用同一缓存目录（默认 `~/.cache/boxci`）的本机任务一次只跑一轮。手动运行和 Worker 触发的任务跨项目排队，等待提示会列出占用项目和进程号。macOS 上进程退出即释放锁，不要手动删除 `local.lock`。
- 在 Bruma.app 的「设置 → 评估模型」填写 API 地址、模型名和密钥，下一次评估生效。密钥在 `~/.local/share/bruma/secrets.json`（明文 `0600`）。模型会收到项目说明、PR 标题与正文、代码差异、文件路径和参考材料，不获得工具。输入和命令不得包含密钥；临时目录不是沙箱。

### Go 项目如何输出 JUnit

用 `go test -count=1 -json` 跑评估包，保存退出码，再用项目自备的转换器写 JUnit，最后返回原退出码。转换器应在两份快照上都可用。

每个评估文件只放一个顶层 `TestXxx`。JUnit `testcase` 的 `name` 用顶层函数名，`classname` 用仓库相对文件路径。把子测试输出归入父用例，保留断言、文件和行号；跳过标为 `skipped`，编译失败保留原诊断并标为 `error`，不要把所有失败都标成断言错误。

## 从 PR 到评估结果

Agent 推送功能分支，创建或复用同仓、面向默认分支的正式 PR。`bruma ship owner/repo#123` 请求立即处理已有 PR；不加 `--wait` 时，收到交接回执不代表交付成功。Worker 也会定期扫描。已安装的 Hook 会拦截接入项目中 Agent 自行合并或直推默认分支的操作；Worker 仍独立核验仓库、配置、PR 和开关。

启用 CI 时，纯文档通常免检，小改动通常只跑普通检查。`lanes.critical` 和 `lanes.confirm` 命中时不享受这些豁免。完整流程通过普通检查后，由单一评估模型生成行为测试，Worker 在默认分支基线和候选合并快照上运行同一组用例，比较逐例结果。缺失报告或无法核实原件不等于通过。

`bruma/check` 失败时，先看 PR 评论里的失败摘要和复现命令。完整日志保存在运行 Worker 的 Mac 上，保存成功时评论会列出路径。默认目录是 `~/.local/share/bruma/check-logs/`，自定义配置时在 `executor.json` 同级的 `check-logs/`，保留最近 50 份。日志可能含敏感输出，分享前只摘取必要内容并脱敏。

| 状态 | 下一步 |
| --- | --- |
| `repair` | 按 PR 评论里的基线、头提交和命令，在临时检出中复现。评估断言打回必须改代码；普通检查失败可用 `bruma retry owner/repo#123 [--wait]` 显式重跑同头提交。评估原件位于 `refs/bruma/eval/<PR>`。 |
| `manual` | 用 `bruma pending` 核对待裁决项。用户在 Bruma.app 处理，或运行 `bruma approve <裁决编号>`，拒绝时加 `--reject`。 |
| `retry` | 自动瞬时故障等待 Worker 重试；用户也可对普通检查失败或评估执行错误运行 `bruma retry owner/repo#123 [--wait]`。评估断言打回、待裁决、人工确认和合并失败不接受重试。 |
| `verify`（手动合并补发） | GitHub 手动合并后缺少独立 `bruma/merge` 意图时，Worker 默认不补发历史 PR。用户核对任务和完整合入 SHA 后，可在 Bruma.app 点击「确认补发」，或运行 `bruma backfill owner/repo --commit <完整合入 SHA> [--wait]`。Worker 只接受当前默认分支最新、非纯文档、仍未发布的 `default` 环境提交，并重新核对配置 revision；Agent 不代用户确认。 |

评估预期与公开契约冲突时，先在 `refs/bruma/eval/<PR>` 原件引用中核对本轮元数据文件 `.bruma-evaluation.json`，并确认它记录的 base、head 与 PR 失败评论一致。准备脱敏证据文件，说明契约出处、最小输入、实际和预期输出及复现命令，再按失败评论中的原件提交、测试 ID 与失败信息发起争议：

```bash
bruma dispute owner/repo#123 --head '<失败的 PR 头提交>' \\
  --eval-ref refs/bruma/eval/123 --test-id '<文件路径::用例名>' \\
  --kind '<用例类型>' --scenario '<场景>' --expect '<测试预期>' \\
  --failure '<失败输出>' --evidence-file '<脱敏证据文件路径>'
bruma pending
```

争议证据会写入 GitHub PR 评论，提交前脱敏。评论不是批准渠道；等用户在 Bruma.app 或运行 `bruma approve` 裁决。

## 合并与发布

`integration: ci` 不合并、不发布。`cd` 允许合并和配置的发布，不执行 Bruma CI。`full` 同时启用 CI 与 CD。`lanes.confirm` 命中时，合并前还需要本机人工裁决。走 `docs` 免检的 PR 合并后不发布，`bruma health` 的版本可能仍是上一次发布的提交。

例如，已安装 Bruma.app 的用户要通过 Bruma 仓库更新本机 Worker，可在上面的配置中将 `integration` 改为 `full`，再加入以下配置并重新确认。其他项目请使用自己的发布命令。

```yaml
cd:
  merge: squash
  publish: ./scripts/deploy-local.sh
  health: bruma health
```

`cd.publish` 在 Mac 上的目标检出中执行，`BRUMA_COMMIT` 是目标提交。`cd.health` 应输出一行含 `version` 的 JSON。未配置探活时，命令成功不代表版本已核验。发布不交给 `boxci`。

`deploy-local.sh` 更新 `~/.local/share/bruma/release/`、软链、Hook 和已安装的 Bruma.app，不负责首次安装。用 `bruma health` 核对在线状态和目标版本。
