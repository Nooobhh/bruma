---
name: docs-contract
description: >-
  写或改项目文档（CLAUDE.md、README.md、ROADMAP.md）时使用：新建项目、写或改 README、写 ROADMAP 条目、改项目 CLAUDE.md、
  发版切版本、问版本号怎么升，或四件套自审提醒让你自审时。
---

# 四件套写作细则

四件套各管什么、信息落到哪，看 ~/CLAUDE.md「文档契约」；这里是细则。

## 篇幅

四件套每次会话都会被读，写短。

| 文件 | 单条目上限 | 视角 |
|---|---|---|
| `ROADMAP.md` 当前主线 | 一句话主题，不带版本号 | 高层路线，细节链到 spec |
| `ROADMAP.md` Backlog | ≤ 3 行：优先级 + 一句话描述 + 触发线索 | 详情链到 spec |
| `CLAUDE.md` | 单条 ≤ 150 字符，超长就拆分或挪到 README | 给 agent 扫读的指令 |
| `README.md` | 单段超过 30 行就拆到 `docs/` 子文档 | 给人入门 |

## 不写过程

ROADMAP 和提交标题里不写：流程编号、审查意见、改了几行、测试夹具细节、提交号列表、反思。
这些写进 `docs/specs/`、PR 描述或提交正文。提交标题会拼成版本说明，写使用者感知到的变化，不是实施回顾。

- 好：`fix(cron): stop leaving orphan processes on SIGTERM`
- 坏：标题里塞进根因分析、测试结果和修复过程

## 版本号（SemVer 2.0.0，由提交算）

版本说明不再写 CHANGELOG：由提交标题（见下面「提交和 PR 标题」）拼成，写进 tag 和 GitHub Release。

| 段 | 什么时候 +1 | 提交怎么写 |
|---|---|---|
| MAJOR | 用户说了才升 | 那次的提交正文里顶格写一行 `Release-As: x.y.z`（不放在代码块里） |
| MINOR | 兼容的新功能，或不兼容的改动；PATCH 清零 | `feat: …`；不兼容的在 type 后加 `!` |
| PATCH | 兼容的修复、性能、回退 | `fix: …`、`perf: …`、`revert: …` |

- docs、chore、test、refactor、build、ci 不出版本；使用者感觉得到的改动别用这几个 type
- **接了交付的项目，版本由交付自动切，一次交付一个版本**：合并后看上一个 `vX.Y.Z` tag 以来的提交，改 manifest、打带说明的 tag、建 Release。
  你不改 manifest 的版本号、不打 tag、不建 Release
- GitHub Release 一律由交付建（每个版本一个，内容是版本说明）；项目推 tag 打包的流程只往已有的 Release 传文件（`gh release upload`），不自己建
- 一个版本 2 处是同一个号：manifest（`package.json` 等；纯脚本项目可以没有）、git tag `vX.Y.Z`
- 没接交付的项目：用户说“切版本”时手动改 manifest、打 tag
- 例外：CHANGELOG 是给使用者看的产品内容的项目（比如应用内的更新说明、发布清单）照旧往 `[Unreleased]` 写，版本块由它的 `delivery.version` 命令或发版脚本归
- 版本号不写进 CLAUDE.md、ROADMAP；不发版的项目就不用版本号

## README（照 yetone 的项目写）

英文 `README.md` 为主，`README.zh-CN.md` 是同一份的中文版：两份结构一致，改一份同步另一份。样板看 GitHub `yetone` 下的 magpie、cumora、alma-relay。

```markdown
<p align="center"><img src="docs/assets/icon.png" width="96" alt=""></p>
<h1 align="center">project-name</h1>
<p align="center"><b>One sentence: what it does, for whom.</b></p>
<p align="center">badges · <a href="#quick-start">Quick start</a> · <a href="docs/">Docs</a> · English · <a href="README.zh-CN.md">简体中文</a></p>

screenshot or demo

## Is it for you?          谁用、解决什么，和别的做法比好在哪
## Quick start             **1 · Install.** … **2 · Configure.** … **3 · Run.** …
## <Feature>               每个能力一节，从使用者看
## How it fits together    一张图加几句
## Development             Run locally / Tests / Repo layout
## Security / Privacy      什么离开本机、密钥放哪
## License
```

- 写使用者能做什么，不写内部流程；用不上的节（图标、截图、License）不写，不留空节
- 不进 README：服务器名和内网地址、个人路径、给 agent 的规则（那是 CLAUDE.md 的事）

## 提交和 PR 标题

- 一律英文，写成 Conventional Commits：`<type>(<scope>): <summary>`，scope 可省；type 用 feat、fix、perf、refactor、docs、test、build、ci、chore、revert，不兼容的在 type 后加 `!`
- summary 写使用者看得到的变化，比如 `feat: show usage by project`、`fix(sync): keep the cursor after a restart`；正文也用英文，写为什么改
- PR 标题同样写（合并时压成这一个提交）；PR 说明、给用户的通知照旧中文
- 拦截查 `git commit -m` 的标题，ship 合入、开 PR 前查标题；规则只有一份，在 bruma 的 `mac/hooks/guard.mjs`（`titleProblem`）

## 跨文件一致

四件套、manifest、git tag 对同一个项目有重复表述，要互相对齐：

- 项目名：四件套标题 ≡ GitHub 仓库名 ≡ 目录名
- 一句话简介：CLAUDE.md 开头的 `> ` 行和 README 的标语不矛盾
- 命令：CLAUDE.md 的命令是 README 命令的子集（CLAUDE 简、README 全）

## 新项目铺四件套

新项目先在仓库根目录跑 `gh repo create <目录名> --private --source . --remote origin` 建好私有仓库（建在 gh 登录的账号下），照下面铺骨架，第一个提交推到 main。用户定了要接入交付的，改用 `bruma init --description "<一句话>"`：它建仓库、照下面铺好骨架，两份 README 和 `.gitignore` 跟交付配置一起推成 main 上的第一个提交；你接着补内容。

- CLAUDE.md、ROADMAP 的一级标题是项目名，第二行是 `> 一句话简介`；README 照上面的模板。
- CLAUDE.md 不写项目类型、状态、版本号这类元数据，只写给 agent 的指令。

- ROADMAP 四段：`## 当前主线` / `## Backlog` / `## Bug` / `## 长期目标`。
- CLAUDE.md、ROADMAP.md、`docs/specs` 只留本机：`.gitignore` 忽略它们。`docs/specs` 不带末尾斜杠：执行方把它软链进工单 worktree，带斜杠的规则匹配不到软链。
- 在 GitHub 上自己的账号下建私有仓库，`origin` 指向它；开发进度同步按这个认项目。

## 引用优先级

1. 四件套是项目的权威说法。
2. 四件套点名的文档（比如当前主线点名的 `docs/specs/<方案>.md`）次之。
3. 其余没被点名、又超过 7 天没动的文档当草稿或历史，不拿来做决策依据。
4. 用户点名要看的才读。
