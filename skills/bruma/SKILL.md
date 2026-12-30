---
name: bruma
description: >-
  在已登记到 Bruma 独立 Worker 的仓库中开发时使用，尤其是用户要求补全项目配置、交付 PR、排查交付停因、处理评估打回或提出测试争议时。
---

# Bruma 独立 Worker 交接

你是仓库里的 Coding Agent。你负责代码、验证和 PR；Worker 按项目配置交付；只有用户能启用配置和裁决。

## 先看本机状态

```bash
bruma health
bruma project list
bruma worker cicd status
```

核对 Worker 在线、登记路径与 `origin` 对应、项目已确认启用 CI 或 CD、总开关开启。不能从远端文件或分支名推断已接管。条件不满足时报告具体停因和已有 PR 链接，不替用户开开关、合并或部署。

## 用户要求补全配置时

只改主仓库中被 Git 忽略的 `.bruma/project.yml`。用 `git check-ignore -v .bruma/project.yml` 核实；已跟踪或路径不确定时停下。配置不进业务 PR，不写密钥，不扩大用户选定的 `integration` 范围。

1. 对照实际项目命令和公开入口，按需填写 `lanes.critical` 和合并前需人工确认的 `lanes.confirm`。不要为了通过当前 PR 放宽规则。
2. 启用 CI 时在 `ci.stages` 分开定义普通检查和评估。`ci.check` 指向普通检查；`ci.evaluate` 指定 `stage`、用例目录 `dir` 和 `$OUT` 顶层的 `junit` 文件名。评估阶段只跑该目录。只开 CD 时核对合并和发布命令，不试发。
3. 骨架补齐后去掉 `status: draft`。在本机临时检出试跑：普通检查用 `boxci run test`（换成项目实际阶段）；评估用最小样例验证能生成可解析的 JUnit，成功与失败用例能定位，失败时退出码非零。`boxci` 只看已提交的 HEAD，样例只在临时检出提交，不推送。worktree 显式加 `--config <主仓>/.bruma/project.yml`，核对执行位置后再跑。
4. 把仓库、接入范围、关键路径、命令和运行位置、JUnit 验证结果、发布影响及未验项报给用户。等用户在 Bruma.app 点「确认启用」或亲自运行 `bruma project confirm` 锁定配置哈希。配置变化需重新确认。**不得代为激活、修改批准记录或绕过检查。**

## 交接已有 PR

在功能分支验证、提交、检查敏感信息后推送。先查同一分支的 PR；已有就复用，否则用 `gh pr create` 创建指向默认分支的正式 PR，写清预期行为和验证结果。用实际仓库和编号替换示例：

```bash
bruma ship owner/repo#123
bruma retry owner/repo#123 --wait
bruma backfill owner/repo --commit <完整合入 SHA> --wait
bruma worker cicd status
```

`ship` 只交接已有 PR。`retry` 仅供用户显式重跑同头提交的普通检查失败或评估执行错误，不改代码；评估断言打回、争议待裁决、人工确认和合并失败均不可重试。对于 GitHub 手动合并、缺少 `bruma/merge` 意图而停在 `verify` 的当前合入，只有用户明确确认后才能补发：可在 Bruma.app 点击「确认补发」，或运行 `bruma backfill owner/repo --commit <完整合入 SHA> [--wait]`。命令严格绑定仓库、默认分支、合入 SHA、`default` 环境和配置 revision；不是当前默认分支提交、已有发布记录、纯文档提交或配置已变化都会拒绝。Agent 不得代用户确认补发。回报 PR 链接和实际状态，不把入队说成已完成。只开 CI 不会合并，只有 CD 不跑 Bruma CI。需要授权或被 Hook 拦下时，带上提示停下，不绕行。**绝不自行合并 PR 或直推默认分支。**

## 收到打回

先看 PR 评论中的 base、head、原件提交、失败用例 ID 和复现命令。普通检查失败就复现该检查；评估失败按以下步骤处理：

1. 在临时检出合成评论对应的 base 与 head，确认不是过期结果。运行 `git fetch origin refs/bruma/eval/123`（替换编号），核对 `git rev-parse FETCH_HEAD` 与评论中的原件提交一致。
2. 用 `git show FETCH_HEAD:.bruma-evaluation.json` 核对用例。只按评论列出的失败文件执行 `git checkout FETCH_HEAD -- <失败文件>`，检查内容后在临时检出提交，再用 `boxci run <评估阶段> --config <主仓>/.bruma/project.yml` 复现。不要把原件提交推到作者分支。
3. 确认真实缺陷后，在原功能分支修行为根因。把修复带入临时检出，用原用例验证变绿，再推送原功能分支并跟进同一 PR。不删用例、不改断言、不用空提交反复碰运气。

## 评估预期有误

只有能指出公开契约与测试预期的具体冲突时才发起争议。逐例写一份临时证据文件：契约出处、最小输入、实际与预期输出、复现命令。**文件正文及参数会进入 GitHub PR 评论**，先脱敏。用本轮失败记录和原件中的真实值替换下列占位符：

```bash
bruma dispute owner/repo#123 --head '<失败的 PR 头提交>' \
  --eval-ref refs/bruma/eval/123 --test-id '<文件路径::用例名>' \
  --kind '<用例类型>' --scenario '<场景>' --expect '<测试预期>' \
  --failure '<失败输出>' --evidence-file '<证据文件路径>'
bruma pending
```

报告争议、PR 链接和裁决编号，等待用户在 Bruma.app 或通过 `bruma approve` 裁决。**Agent 不代人批准或拒绝。**
