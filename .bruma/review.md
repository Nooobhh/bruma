Bruma 是本机独立 Worker，也负责自身的交付。重点检查：

- 自举：检查 `scripts/deploy-local.sh` 的更新、回滚和 `bruma health` 的版本核对
- 目录边界：`shared/` 不反向引用 `mac/` 和 `bin/`；`test/boundaries.spec.ts` 查
- 拦截规则 `mac/hooks/guard.mjs`、同步 `mac/hooks/sync.mjs`：只用 Node 自带模块；出错一律放行、不出声；同步脚本标准输出一个字都不能写；新拦截要在 `test/mac/guard.test.mjs` 补拦和放的例子，误伤比漏拦更伤
- 两份要一致的名单：`FREE_DOCS`（guard.mjs）和 `DOCS`（delivery.ts）、`DELIVERY_FILES`（guard.mjs）和 project.ts 的文件名，改一边要改另一边
- 测试：codex、gh、shell、Alma 一律用假的，不起真的 codex、不碰真的 GitHub、不往真的 Alma 发通知；测试产物只写临时目录
- `bin/bruma.mjs` 直接跑 `mac/`、`shared/` 下的 `.ts`：不能用构造函数参数属性、enum 这类要编译的写法
- boxci：不传密钥、不部署；改了生成的远端脚本，测试要真的用 bash 跑一遍
- launchd 起的 Bruma.app 和执行方 PATH 只有 /usr/bin:/bin:/usr/sbin:/sbin，执行方新用到的命令要在 `mac.ts` 的 `PATH` 里
