---
name: retro
description: >-
  复盘一段时间的开发时使用：用户说“复盘”“为什么老出问题”“PR 怎么这么慢”“最近返工多”，或定时任务让你复盘。
---

# 复盘

## 1. 收集数据（按项目，默认最近 30 天，用户指定范围就按他的）

- PR：`gh pr list --state all --search "created:>=<日期>" --limit 200 --json number,title,createdAt,mergedAt,closedAt,isDraft,labels,additions,deletions`
- 交付各步的时间：接入 bruma 交付的项目，看提交状态 `bruma/review`、`bruma/check`、`bruma/publish`
  （`gh api repos/<owner>/<repo>/commits/<sha>/statuses`）
- 返工的信号：
  - 被打回（“打回待修”标签、转成草稿）、revert 提交
  - 同一文件短时间内反复改、feat 之后紧跟着 fix
  - `fix:` 提交（老项目还有 CHANGELOG 的 Fixed 条目）、ROADMAP `## Bug` 段的增删

## 2. 慢在哪

- 每个 PR 拆成几段：开发（第一个提交到开 PR）、等待、审查、检查、合并、发布。
- 找出最慢的几个 PR 和最慢的环节，分清是一次性的还是结构性的（比如每次发布都要从 InstaBox 往回拉大包）。
- 每个慢点给优化方案和预计能省多少时间。

## 3. 共同根因

- 不只统计发生了什么：把问题按根因归组，重点看出现两次以上的模式。
- 用 root-cause 的方法往下挖：是需求没对齐、测试缺了、某个接口容易误用、环境不一致，还是流程本身绕。

## 4. 沉淀

每个共性问题选最靠下、最可靠的落点：

1. 改设计，让它不可能再发生
2. 加检查：lint、类型、测试、执行点拦截
3. 加验证或自动化
4. 写进项目 CLAUDE.md 或技能

只能落到第 4 层的，说明为什么没法变成代码。

## 5. 输出

- 报告写进 `docs/specs/retro-<日期>.md`（开发文档，不进 git）：时间范围、数据、最慢环节、共同根因、沉淀建议。
- 建议按投入产出排序，交给用户挑；挑中的进 ROADMAP 的 `## Backlog`。
