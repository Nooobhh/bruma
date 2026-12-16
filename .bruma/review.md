bruma 是用户的 Agent 中台，也是交付流程本身：合并就自动发布到中台和 Mac 执行方。改坏了，交付自己也可能跟着坏，修复版本就发不出去。下面这些出错就是事故，重点看：

- 自举：执行方、交付（`mac/executor/delivery.ts`、`mac.ts`）、`scripts/deploy.sh`、`/health` 和 `bruma health` 改坏了，下一次发布可能发不出去。要看坏了能不能自己发现、能不能换回上一版、通知能不能照样送到用户
- 目录边界：`server/`（中台、收件服务）和 `mac/`（执行方、hook、命令）互不引用，两边都用的放 `shared/`；`test/boundaries.spec.ts` 查
- 核心域 `server/core/`：只新增字段或规则，原有测试断言不改，新测试写在 `test/server/core-additions.spec.ts`
- 拦截规则 `mac/hooks/guard.mjs`、同步 `mac/hooks/sync.mjs`：只用 Node 自带模块；出错一律放行、不出声；同步脚本标准输出一个字都不能写；新拦截要在 `test/mac/guard.test.mjs` 补拦和放的例子，误伤比漏拦更伤
- 两份要一致的名单：`FREE_DOCS`（guard.mjs）和 `DOCS`（delivery.ts）、`DELIVERY_FILES`（guard.mjs）和 project.ts 的文件名，改一边要改另一边
- 通知：文本用 Markdown、各部分之间空一行；能归到项目的第一行用 `shared/notice.ts` 的 `tag`；结果按工单只发一次；改了通知格式或 `answer`、`request` 的输出要同步改 `skills/bruma/SKILL.md`
- 账本：等着研判、等着领、等着投递的都要从账本现查，不在内存里排队，重启不能丢
- 测试：codex、gh、shell、Alma 一律用假的，不起真的 codex、不碰真的 GitHub、不往真的 Alma 发通知；测试产物只写临时目录
- `bin/bruma.mjs` 直接跑 `server/`、`mac/`、`shared/` 下的 `.ts`：不能用构造函数参数属性、enum 这类要编译的写法
- boxci：不传密钥、不部署；改了生成的远端脚本，测试要真的用 bash 跑一遍
- 中台只听本机、没有口令，不能改成对外监听
- launchd 起的 Bruma.app 和执行方 PATH 只有 /usr/bin:/bin:/usr/sbin:/sbin，执行方新用到的命令要在 `mac.ts` 的 `PATH` 里
