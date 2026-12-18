# 中台常驻运行

`bruma serve` 启动一个一直开着的进程。账本存在 SQLite 里，进程重启后工单、待决定、没发出去的通知都接得上。别的程序通过 `bruma` 命令跟它说话：

```bash
bruma track "给 acme 加个按分组限速的开关" --project acme   # Alma 自己接手做，登记一声
bruma request "给 acme 加个按分组限速的开关"   # 你明说交给中台：研判后派给执行方
bruma listen --worker mac-1 --host mac               # 执行方挂着听广播
bruma claim --worker mac-1 --host mac                # 听到有活后来领
bruma report <工单> blocked "默认值没定" --question "默认开还是关" --option 默认开 --option 默认关
bruma answer <待决定编号> 默认关                      # Alma 交来你的回答
bruma tickets                                        # 看没结束的工单
bruma lines                                          # 看各项目的开发会话做到哪了（agent 的 hook 报上来的）
```

派单是广播：中台一有活就通知在线的执行方，执行方按自己所在的机器来领，一条活只给一个。刚连上的执行方会先收到之前错过的。完整命令见 `bruma --help`。

## 配置

配置写在 `~/.config/bruma/hub.yml`：

```yaml
owner: me                       # 你在 Alma 里的名字，只有你的话能发起工作
judge: { model: gpt-6-luna }   # 不写就是这个：Jev 初筛，再交给这个大模型判断；它限流、没线路时换备用的 deepseek-v4.1-flash-1017。联调时可写成固定答案：{ project: acme, mode: herdr }
notify: apprise                   # apprise：经收件服务交给 apprise 发（飞书群，要配好 alerts.env）；alma：本机的 Alma 说；none：只排在发件箱里，不发
# port: 4517
# db: ~/.local/share/bruma/hub.db
```

`notify: apprise` 时还可以接飞书应用机器人，待决定就发成按钮卡片，你在群里点一下就交回中台，不经 Alma：

- 应用（企业自建）开机器人能力和权限 `im:message:send_as_bot`、`im:chat:readonly`；回调配置选“使用长连接接收回调”、加 `card.action.trigger`，发布版本后把机器人拉进群。长连接要中台已经连着才保存得上。
- 凭据写在中台那台的 `~/.config/bruma/feishu.env`（每行 KEY=VALUE）：`FEISHU_APP_ID`、`FEISHU_APP_SECRET`；机器人在几个群里时再写 `FEISHU_CHAT=<群的 chat_id>`；告警开出来的单要把卡片发到另一个群，写 `FEISHU_ALERT_CHAT=<告警群的 chat_id>`（按钮还是只认 `FEISHU_CHAT` 那个群的群主）。改完重启中台。
- 按钮只认群主（你建的群就是你），别人点了只提示、不记；群主每次都现问飞书。卡片发不出去、或长连接没连着（点了回不来）时这条改发文字版，带编号，照样能跟 Alma 说。凭据写错了中台照常起来，只在日志里记一笔“飞书没接上”。没有选项的待决定、别的通知还是 apprise 发的文字卡片。
- 你自己开的 PR 由应用机器人在 `FEISHU_CHAT` 那个群里各开一张主卡：交付一开始就开，标题是项目、编号和现在到哪一步了（交付中：检查、审查第几轮、合并、发布……打回、上线），颜色跟着状态（蓝交付中、绿上线、橙出了问题会自己接着走、红要你动手、灰关掉了没合并），正文只有 PR 标题、分支、状态变的时间和链接。点进话题：头一条是这次合并的内容（PR 说明，太长截断），之后每轮的审查意见、合并上线的结果都回在这里，红的会 @你。中台派的工单的 PR 不开主卡。发不进话题时改发 apprise 的文字卡片。
- 审查 3 轮没过的那条带一个“放行合并”按钮：你点了，执行方在当时的头提交上把审查标成通过（说明写“已在飞书放行”），交付下一轮照常合并、发布；点之前又推了新提交，这次放行不算，新提交会另发一张带按钮的卡片。3 轮没过之后不再催“还没人改”，改成过 3 小时后每天提醒一次在等你放行，卡片上带同一个按钮（头一张没到你手上也还有下一次）。
- 同一个应用只有一个长连接客户端收得到点击（多个连着时随机给一个）：联调别拿正式应用在本机连。

项目不在这里登记。接入交付的项目在自己仓库里放 `.bruma/project.yml`（见下面“项目配置”），Mac 执行方扫项目根下（往下两层）origin 在你的 GitHub 账号下、放了它的仓库（项目根、账号、排除哪些目录见 [operations.md](operations.md) 的“Mac 上的个人设置”），把名称、说明、路径、仓库报给中台；有变化才报，重连中台时再报一次。研判“属于哪个项目”、执行方的工作目录、交付盯哪些仓库都用报上来的。hub.yml 里还写着的 `projects` 只补报上来没有的名字，迁移完就删掉。

## 项目配置

项目不必在开发早期接入交付。先保持项目自己的开发、测试和手动合并流程，等流程稳定后再逐个加入 `.bruma/project.yml`。接入前不要为了 Bruma 增加评估测试、JUnit 报告或发布配置。

接入交付的项目放一份 `.bruma/project.yml`，不论上不上线；接哪些由你手动挑（12-15 起不再所有项目都接）。接入时在仓库根目录跑 `bruma init --description "<一句话>"`：没有 git 就建，没有 origin 就在 GitHub 上（gh 登录的账号下）建私有仓库，写好这份配置；旧项目跑它会把 `.boxci.yml`、`.bruma/delivery.yml` 合进来（注释照留）后删掉。全新的项目（本机还没有提交、GitHub 上还是空仓库）它再铺好文档（已有的不动）：README.md、README.zh-CN.md 和 `.gitignore` 跟配置一起作为 main 上的第一个提交推上去，CLAUDE.md、ROADMAP.md 只留本机、写进 `.gitignore`；main 从一开始就是默认分支，之后开分支写代码、`bruma ship` 照常交付。别的情况它只动本地文件，提交和开 PR 留给你。

```yaml
description: acme 的 API 服务与管理后台   # 必填：研判靠它认出需求属于哪个项目
# name: acme-router         # 不写就是相对 ~/Project 的路径，和开发线的名字一样
# agent: codex                    # 这个项目的 herdr 会话默认用谁

# 编译和测试：和原来的 .boxci.yml 一样写，boxci run <阶段> 读这里（写法见 boxci 技能）
env: { PNPM: npx -y pnpm@10.34.3 }
stages:
  test: [npm test]
  build: [docker build -t acme-router:$VERSION .]
local: [test]                     # 这些阶段在本机跑（轻的：几秒到一两分钟、不吃内存）；不写就都上 InstaBox

# 改动判断：一次改动走哪条路（见下面“改动走哪条路”）。整段可以不写，用默认规则
lanes:
  critical: [src/billing/**, scripts/release.sh]   # 关键路径：碰了就走完整流程，改一行也是
  docs: [docs/**]                                  # 默认的文档（见下表）之外也算文档的路径
  small: { lines: 30, files: 3 }                   # 小改动的门槛（默认就是这个）；lines 写 0 表示这个项目不允许直通

delivery:                         # 不写就只审查和合并
  review: .bruma/review.md    # 审查要点，交给审查的 Codex
  check: test                     # 检查时 boxci run 的阶段，要在 stages 里有；不写就不检查
  merge: squash                   # squash、merge、rebase
  publish: ./scripts/deploy.sh    # 合并后在 Mac 上、在合并后的代码里跑；拿得到 BRUMA_COMMIT。不上线的项目不写
                                  # 退出码 3：自动能发的都发了、还有一步要人做（最后一行写是哪一步）——算上线、不重试，通知里带上那一行
  health: ssh hub-host curl -fsS http://127.0.0.1:4600/health   # 输出 JSON，含 version
  wait: 60                        # 发布后最多等多少秒线上版本对上
  version: ./scripts/set-version.sh   # 版本号还记在 package.json 之外的项目才写：切版本时跑它改这些文件，拿得到 BRUMA_VERSION
```

### 改动走哪条路

你说“提交”时，agent 把改动都提交好，跑 `bruma ship`。它按默认分支上 project.yml 的 `lanes` 算这次改动走哪条路（先看碰了哪里，再看改了多少），照着走，并说明为什么：

| 这次改动 | 走哪条路 | 做什么 |
|---|---|---|
| 只动了文档（根目录的 CLAUDE.md、ROADMAP.md、CHANGELOG.md，任何一层的 README，docs/ 下的 .md，和 `lanes.docs` 里的；docs/ 下别的文件、别处的 .md 照代码算） | 免检 | 直接合入默认分支，不检查、不审查、不发布 |
| 碰了 `lanes.critical` 里的路径，或 `.bruma/` 下的文件 | 完整流程 | 推分支、当场开 PR，交付检查、审查、合并、发布 |
| 其余代码，不超过门槛（默认 30 行、3 个文件；文档和测试文件不计） | 直通 | 合成一个提交、跟上最新的默认分支、跑 `delivery.check` 的检查，过了直接合入；不开 PR、不审查。要上线的由执行方接着发布、核对，上线了通知你 |
| 其余代码，超过门槛；有二进制文件（改了多少算不出来） | 完整流程 | 同上 |

- 规则读默认分支上的那份，改动不能给自己放宽；`bruma ship --dry` 只算不做，`--full` 点名走完整流程（PR 贴“完整流程”标签，照常审查）。
- 改动一律从 git 读：重命名是删旧的、加新的两条，所以把文件从关键路径里挪出去也算碰了关键路径。执行方读规则时出错（网络、GitHub 接口）不会退回默认规则，这一趟算出错、下一轮再来。
- 完整流程的 PR 由 ship 开：agent 把说明写进文件，跑 `bruma ship --body-file <文件>`（`--title` 不给就用第一个提交的标题；已有的 PR 用它现在的标题，`--title` 改得了）。没给说明时 ship 推好分支、退出码 3，写好再跑一次。分支上已经有草稿 PR 的（比如被打回的），ship 更新它的说明、转成正式。
- 标题要英文的 Conventional Commits（`feat: …`、`fix(scope): …`）：直接合入的看合进去的提交标题、完整流程看 PR 标题（合并时压成这个提交），不合规矩 ship 什么都不做，说清用 `--message` 或 `--title` 改。会话里 `git commit -m` 的标题由拦截先查一遍，工单开 PR 时拦截查 PR 标题。
- 代码改动超过 800 行（不算文档和测试，口径和上面的门槛一样）ship 先停下、什么都不推，退出码 5：一次审这么多看不全，1000 行以上的 PR 平均要审近 3 轮。按“能单独上线”拆成几次提交分别 ship；确实拆不开带 `--big "<为什么>"`，理由接在 PR 说明后面给审查看。
- 直通提交的发布：执行方从默认分支最新的提交往回找，只越过只改文档的提交；碰到核对不上的代码提交就停，不越过它去发更早的。
- ship 合入的提交上记着状态：`bruma/lane`（走的哪条路和原因），直通的还有 `bruma/check`（检查通过）。执行方认这笔记录：有它的不算绕过交付，直通的由它接着发布；没有记录的直推只认只改文档的（拦截放行直推的是两份 README）。这套流程防的是忘（忘了走流程就没有记录），不防故意伪造记录。
- 无人值守的工单照旧开 PR：小改动的 PR 检查通过后不审查，直接合并、发布（执行方在本机检出里用 git 算，和 ship 是同一份算法）。
- 新项目的关键路径：`bruma init` 在配置末尾留了一段说明（涉及钱和额度的、登录和权限、数据库结构变更、发布和部署、会影响已安装用户的更新配置）。接入的 agent 读一遍仓库照着列，你在接入的 PR 里过目；不上线、没有这几类的项目不用写。
- 测试文件默认认 `test/`、`tests/`、`__tests__/`、`*_test.go`、`*.test.*`、`*.spec.*`、`test_*.py`、`*_test.py`，可以用 `lanes.tests` 改。

### 用哪个 agent

```yaml
agents:
  herdr: claude                     # herdr 会话默认用谁：claude 或 codex
  review:                           # 交付时另起无头只读的 Codex 审查，按写代码的 agent 定深度
    claude: { effort: xhigh }
    codex:  { effort: high }
```

模型不在这里配：无头执行和审查的 Codex 一律用执行方那台机器上 Codex 自己的默认（`~/.codex/config.toml`）。模型名能不能用、走哪条路由是那台机器上的事（有的路由只认特定写法的名字），写了 `model` 或 `headless` 中台会报错说明。

项目里可以写 `agent: codex` 覆盖默认。你在需求里点名“用 codex”“让 Claude Code”时按你说的。都不写时：herdr 用 claude，审查 Claude 写的 xhigh、Codex 写的 high。

研判分两步：先问 Jev，它有把握（0.95 及以上）这不是要做的事就直接不接；其余都交给大模型，由它定接不接、哪个项目、怎么执行，并起工单标题。大模型自己说没把握时记“拿不准，没接”并告诉你原因；Jev 出错不挡路。大模型（默认 gpt-6-luna）限流、没线路、超时或答得读不懂时当场换备用的 deepseek-v4.1-flash-1017，两个都只是一时忙就等半分钟再各问一次，还不行这次就不判。两边的答案都记在决定的审计栏里，大模型那份带着是哪个模型判的。

Jev 和大模型都经同一个模型网关，接入信息写在 `~/.config/bruma/jev.env`（`JEV_BASE_URL`、`JEV_API_KEY`，每行 KEY=VALUE），或设成同名环境变量。`bruma judge "一句话"` 可以单独试一次两边各怎么判、各花多久。

## 告警

中台每分钟去收件服务拉一次告警和恢复，不开对外的入口（见下面“收件服务”）。收件服务里的事件按来源分开，只收来源表里的。来源表写在 hub.yml 的 `alerts` 里，不写就不收告警：

```yaml
alerts:
  router:                     # 来源名：推给收件服务时用的那个（/inbox/in/<来源>）
    name: 路由服务             # 工单里怎么称呼它
    tickets:                  # 会开单的告警项和单子归哪个项目
      error_rate: gateway
      backup_failed: ops
  probe:
    name: 站外探活
    tickets: { site_down: site }
```

处置表里的告警项，放开了的真开工单，其余只记账：记下每起故障“本来会开单”，不建工单、不发通知。表外的告警项只记账，表外的来源不收。告警项在各来源之间不能重名（准入规则只按告警项起名），写重了中台起不来。来源名进了事件的编号，改名会把账本里的旧告警当成新的再收一遍。

- 接入信息写在中台那台机器的 `~/.config/bruma/alerts.env`（`ALERTS_URL`、`ALERTS_TOKEN`，每行 KEY=VALUE），或设成同名环境变量；没写就不拉。
- 放开开单的告警项写 `ALERTS_TICKETS`（逗号隔开，只能是来源表 `tickets` 里的，写错一个字中台起不来），改了重启中台；没写就全部只记账。
- 接口的约定：`GET <ALERTS_URL>?since=<时间>`，带 `Authorization: Bearer <只读令牌>`，回 `{ "events": [...] }`，每条是一个 JSON 对象：`source`、`item`、`status`（firing 或 resolved）、`at`，可带 `subjects`、`title`、`body`、`level`；给出 `since` 这一刻和之后的全部事件。中台按内容去重，从账本里最新一条的时间接着拉，停多久都接得上。
- 判断不问模型，按来源表；同名的告警项按来源各算各的。
- 一起故障只算一张单：从第一条告警到这个来源这个告警项的对象全部恢复，中间的提醒和新坏的对象都并进去。中台看到之前就开始了的故障（放开之前就在的）不开单。
- 告警开的单无头交给 Codex，在项目里开工单分支、修好开 PR，走交付上线；要做的事是告警原文（标明只当资料）加几条规矩：不连线上机器（拦截会拦 ssh、scp、rsync 到设置里列的线上机器），改变线上行为的选择先问你，不是代码能修的报“做不了”。待决定和结果说到你的 Alma 主对话。
- `bruma alerts` 看开了的单（真开的带工单编号）、还没恢复的告警项、各项（带来源）收到几条。

## 收件服务

中台对外收发的那一头，放在一台对外开着门的机器上（在哪台写在发布那台 Mac 的 `deploy.env`，见 [docs/operations.md](operations.md) 的“部署”）；中台自己不对外开门。两样东西，都只听本机，对外经那台的反向代理：

- **收件服务**（`server/inbox/`，systemd `bruma-inbox`，端口 8010，只用 Node 自带模块）：
  - 来源推事件：`POST https://<收件服务的域名>/inbox/in/<来源>`，带 `Authorization: Bearer <推事件的令牌>`，内容是一个 JSON 对象（字段见上面“告警”）。先存一份，再交给 apprise 说；通知没发出去回 502，来源过会儿重发，重发来的不存第二份。
  - 中台拉事件：`GET https://<收件服务的域名>/inbox/events?since=<时间>`，带只读令牌，回 `{ "events": [...] }`，每条带 `source`。按收到的时间给、往前多给 10 分钟，一次最多 1000 条；事件留 30 天。
  - 中台发通知：`POST https://<收件服务的域名>/inbox/notify`，带中台的令牌（和拉事件同一把），内容 `{ "title": ..., "body": ... }`。交给 apprise 的 `bruma` 配置、按 Markdown 发（飞书里是卡片），不存；发不出去回 502，中台过会儿重发。中台写 `notify: apprise` 才用它，地址由 `alerts.env` 的 `ALERTS_URL` 推出来。
  - 两个令牌在那台的 `~/.config/bruma-inbox/env`，中台的那个（`INBOX_READ_TOKEN`）抄进中台那台的 `alerts.env`。
- **apprise**（官方的 Apprise API，比如 `caronc/apprise` 镜像，端口只绑本机 8000）：往飞书、Telegram 等渠道发。告警用 `alerts` 配置，中台通知用 `bruma` 配置，渠道分开配；要用别的配置名，在 `~/.config/bruma-inbox/env` 写 `APPRISE_URL`（告警）、`APPRISE_NOTIFY_URL`（中台通知）。

头一次安装：先跑一次发布把代码同步过去（那台还没装成服务时只同步代码），再到那台的代码目录里装服务。之后每次发布都核对版本，收件服务的代码变了才重启，起不来换回上一版：

```bash
ssh -t <收件服务那台> 'cd bruma-inbox && deploy/server/setup.sh inbox'
```

它生成两个令牌（已有就不动）、装 systemd 服务、加探活的 cron，可以重复跑。对外的入口自己配：推事件只放行来源机器，拉事件、发通知只放行中台，令牌由收件服务自己查。用 Caddy 的话，在站点里加：

```
@inbox {
	path /inbox/in/* /inbox/events /inbox/notify
}
handle @inbox {
	uri strip_prefix /inbox
	reverse_proxy 127.0.0.1:8010
}
```

再按来源、中台的出口 IP 用 `remote_ip` 收紧。

收件服务在告警的必经路上：那台的 cron 每分钟探它一次（`deploy/server/inbox-probe.sh`），连续 3 分钟没回应就不经它、直接让 apprise 告诉你；它停的那一会儿告警不丢，来源重发时补上。

## 交付

coding agent 只管开发到开出 PR，交付由 Mac 执行方单独跑。审查打回交给原会话的话要它修意见说的那条规则、不只修举的例子；某条意见是前几轮的又回来了（审查在意见里标 `repeat`），打回说明要求先写测试锁住这条规则再改，改不动就停下问你。它每 90 秒查一次这台机器上登记了 `repo`、main 上有交付配置的项目，**开着的非草稿 PR 都去交付**：检查、审查（意见经批评筛过才发回）、合并、发布、核对线上版本。草稿 PR 不碰，转成非草稿才算开发完。每一轮先用一次查询看所有项目有没有动静，只细查有动静的：有等着交付的 PR、刚推了提交或开了 PR、执行方刚起来（接着看 15 分钟）、发布没成等着重试的；其余的每小时细查一遍兜底，免得把 GitHub 账号每小时的接口额度用光。你自己的会话干活期间不开 PR（拦截规则拦下 `gh pr create`，草稿也拦）：改动提交在自己的分支上，你说“提交”“做完了”时它跑 `bruma ship --body-file`，要走完整流程的由 ship 当场开 PR，说明写这个会话的全部改动（审查拿它当验收标准），审查、检查、发布、核对只走这一次。

- 中台派的活（分支 `bruma/<工单>`）：agent 报做完时在摘要里附上 PR 链接，工单就跟着这个 PR，交付上线才结束；没过的意见发回原会话，它修好推送后再报一次做完。agent 还没报做完时开着的 PR 不动。
- 你自己开的 PR（Claude Code、Mac Alma 的 herdr）：结果和没过的意见经 Alma 告诉你，没过的意见同时交回开 PR 的会话（下面“打回交给谁”）；修好推送到同一分支，下一轮自动重审。
- 没过时 PR 转成草稿、贴上“打回待修”标签；推了新提交由交付转回正式、摘掉标签再走一遍。你自己开的草稿没有这个标签，不碰。打回 3 小时头提交还没变就经 Alma 提醒，之后每天一次（工单的 PR 由工单盯着）。

打回交给谁（你自己开的 PR）：拦截 hook 在会话执行 `git push`、`gh pr create` 时记下是哪个会话推的哪条分支（只记接入交付的仓库，存在本机 `~/.local/share/bruma/handoff/`）。打回时按“仓库 + 分支”找：

- Claude Code 的会话还在跑：交给它自己。每轮结束时 Stop hook 在后台起一个等打回的进程（`sync.mjs --wait`，带 `asyncRewake`）：这个会话推过接入交付的分支、最后一次推送不到 2 小时才等，每 30 秒看一次，只管停下到你下一次开口之间：打回到了就把意见交给它并叫醒它（停着但挂着后台任务也算停着）。你先开口的话，意见随你这句话带给它，等待进程到此为止，这一轮做完再起一个接着等。只在接下来一定会跑一轮时才算交到：会话开始（包括空闲时压缩完）不交。等待进程看到打回、等满不等了、被结束，都记进 `~/.local/share/bruma/sync.log`。还在跑却 10 分钟没交出去（离最后一次推送超过 2 小时就不等了），经 Alma 提醒你跟它说一句。
- Claude Code 的会话不在跑了（`claude agents --json` 里没有：桌面端内存紧张时会暂停空闲的会话，或者你关了它）：在 herdr 里 `claude --resume` 续上它来修，接着写同一份会话记录。会话还在跑时不在 herdr 里续，免得两边同时跑同一个会话。
- Codex 的会话：直接在 herdr 里续上。
- 找不到是谁推的（终端里手推的、别的机器推的）：在这条分支检出的目录（没检出就在工作目录下开 worktree）新开一个 Claude Code 会话来修；PR 不开着了就收掉它。

在 herdr 里续上的是你自己的会话，不会被收掉；回去接着聊之前先看一眼它在 herdr 里修到哪了。
- 头提交上审查、检查或合并失败过，就等新提交，不重跑；审查三轮不过交给你；检查机器暂时没空、交付出错，下一轮自动重试。
- 文档：README.md、README.zh-CN.md 的改动直接推 main，不开 PR、不算绕过交付。CLAUDE.md、ROADMAP.md 只留本机、不进 git（还没迁移的仓库改了跑 `bruma ship` 合入）；工单、打回修复开在仓库外的 worktree，执行方把它们和 `docs/specs` 从项目目录软链进去（只链 git 忽略的；`.gitignore` 里的 `docs/specs` 要不带末尾斜杠，带斜杠的匹配不到软链）。万一有只改文档的 PR，不检查、不审查，直接合并、不单独发布，通知写“已合并，跟下一次发布上线”；混着代码的 PR，审查只看代码，文档那几段不交给 Codex。只改项目配置（`.bruma/` 下的，可以带文档）的 PR 照常检查、审查，合并后也不单独发布：配置不是上线的东西。讨论和方案文档放 `docs/specs/`，不进 git。
- 版本号：合并后、发布前，看上一个版本以来合进默认分支的提交（英文 Conventional Commits）：有 `feat:` 或不兼容的（`feat!:`、正文里 `BREAKING CHANGE:`）升 MINOR，只有 `fix:`、`perf:`、`revert:` 升 PATCH，别的类型和不是这种写法的标题不出版本；MAJOR 不自动升，你说了才升，那次的提交正文里顶格写一行 `Release-As: x.y.z`（代码块里的示例不算，`BREAKING CHANGE:` 也一样）。上一个版本是 origin 上这次合并够得着的 `vX.Y.Z` tag 里最大的（不看本机的 tag：交付检出是本机仓库的 worktree，本机可能有上游的 tag）；上一版以来的提交都算、合并提交也算，一个 tag 都没有的算全部历史；版本号不比 `package.json` 写着的低（没打过 tag、手动改高了的从它往上升，预发布的 `1.2.3-beta.1` 比 1.2.3 小，下一个正式版可以就是 1.2.3），两样都没有的第一版是 0.1.0；上一回切好推上去的版本提交，重试时先认它；本机已有同名 tag（上游的）就不切，不覆盖；origin 上有 v 开头的 tag 却没有一个是 vX.Y.Z 的（fork-api 的 `v1.2.3-custom.1`），版本号归项目自己那套管，不切。版本说明由这些提交的标题按 Breaking changes、Features、Fixes、Performance、Reverts 分节拼成，写进带注释的 tag `vx.y.z`，再建同名的 GitHub Release，说明取 tag 上的（建不成不挡；重试发布时认出上一回切好的版本，也补建一次）。Release 一律由交付建（12-07 定）：项目自己推 tag 打包的流程要往同一个仓库的 Release 传安装包，用 `gh release upload` 或 action-gh-release 传到已有的 Release，不要 `gh release create`；发到别的仓库的（比如另建一个 `<项目>-releases` 放安装包）不受影响。`package.json`（连同 `package-lock.json`）改成同一个号时出一个版本提交“chore: release x.y.z”（12-06 前是“chore: 发布 x.y.z”，照样认），和 tag 一起推上默认分支，接着发布的就是它；没有要改的 tag 打在合并提交上。上线通知带上版本号。切不成（默认分支上已经有更新的提交、tag 已经在了、项目有 Cargo.toml、pyproject.toml 或 Wails 的 build/config.yml 却没写 `delivery.version`、`delivery.version` 的命令失败）不挡发布：这些提交留给下一次交付一起出版本，原因写在上线通知里。版本号还记在别处的项目（Cargo.toml、tauri.conf.json、锁文件）写 `delivery.version`：一条改这些文件的命令，在切版本的检出里跑，新版本号在 `BRUMA_VERSION` 里，它改过的已跟踪文件一起进版本提交；推 `v*` tag 就打包发版的项目靠它保证包里的版本号和 tag 一致，给用户看的更新说明也可以由它把 CHANGELOG 的 `[Unreleased]` 归成版本块（没有条目它就失败、这次不发版）。版本提交不算绕过交付，也不单独再发布一遍。CHANGELOG 不再由交付改。不上线的项目里 ship 直通合入的小改动暂时不切，跟下一个 PR 的交付一起归进版本。
- 合并后没上线（拉代码时网络断、发布失败或超时）：定时查时接着发布最新合并的那个，它上线了更早的就只核对版本；发布失败隔 10 分钟再试，最多 3 次，第一次和试满时经 Alma 告诉你。
- 合并后删掉 PR 的分支（只删本仓库里的），并把本机上那条分支和它的 worktree 也清掉：检出在 `.worktrees/` 里的把 worktree 挪进废纸篓（不直接删：里面被 .gitignore 忽略的 .env、本机配置删了找不回来），检出在主目录里的切回默认分支并跟上，再删本机分支。只清确实做完了的——有没提交的改动、合并后本机又多了提交、没有已合并 PR 的分支都不动。做完了、worktree 里却还有进程在用的（会话在里面跑的命令、后台等合并结果的循环、在这开的 herdr 会话）这一遍不清，留到下一遍，原因记在执行方日志里。每小时还会把各项目扫一遍，你在 GitHub 上手动合并的也清得到。`bruma ship` 直接合入的由它自己当场清，不查有没有进程在用：那是当场合并，没有在后台等合并结果的进程。中台派的工单分支在工单开着时不动；工单结束满半小时后，每小时那遍按同样的规矩清它的 worktree 和分支。

哪些项目接入：你手动挑，12-15 起不再所有开发项目都接。开发项目照旧都托管在 GitHub 上你账号下的私有仓库（交付靠 PR 触发、进度记在 GitHub）；没接入的不审查、不自动合并发布、不切版本，中台也不往它派工单，要用 boxci 的写根目录的 `.boxci.yml`。不上线的不写 `publish`，审查过了合并就算交付完。

交付配置写在 `.bruma/project.yml` 的 `delivery` 里（见上面“项目配置”）；仓库的默认分支上有这份文件就算接入交付。交付、扫描、拦截认的都是 GitHub 上设的默认分支：多数项目是 main；有的项目 main 留给上游仓库，默认分支另设一个（比如 `custom`），PR 就开到它、合并进它。还没迁的项目放的旧文件 `.bruma/delivery.yml` 照旧认，写法和 `delivery` 那一段一样。

进度以 GitHub 为准：审查和检查的结论记成提交状态 `bruma/review`、`bruma/check`，发布结果记在合并提交的 `bruma/publish` 上，审查意见记成 PR 评论。

接入一个项目：

1. 已经推过 GitHub 的，先扫一遍历史里的密钥和数据文件；在仓库根目录跑 `bruma init --description "<一句话>"`，没有 origin 的它会建好私有仓库
2. 全新的项目 init 已经把配置推上 main，跳过这一步。已有代码的：开 PR 提交 project.yml、审查要点、发布脚本；要上线的发布后线上要能读到版本（提交号）。这个 PR 交付不接（main 上还没有配置），由你合并；已接入交付的旧项目迁配置的 PR 照常交付
3. 不用改中台：合并后执行方下一轮扫描就把项目报上去。接入之前直接提交到 main 的不算绕过交付

不再接入：默认分支上删掉 `.bruma/project.yml`，用 boxci 的把 `name`、`box`、`env`、`stages`、`local` 挪进根目录的 `.boxci.yml`，由你直推到默认分支（拦截不让 agent 推）；中台 hub.yml 的 `projects` 里还写着它的也删掉，不然中台照旧把它当成登记了的项目。执行方下一轮扫描就不再报它。

## 现在的限制

只听本机，没有口令。
