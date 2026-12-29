// Bruma.app（mac/app，Mac 菜单栏应用）装到本机要的几份文件：`bruma app install` 用，发布脚本认 LaunchAgent 的路径判断装没装。
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

/** LaunchAgent 的标签，也是 Bruma.app 的应用标识（没有自己的域名，按 GitHub 地址反写）。 */
export const APP_LABEL = 'io.github.nooobhh.bruma'
/** LaunchAgent 的位置：发布脚本（scripts/deploy-local.sh）按它在不在判断装没装 Bruma.app、要不要给执行方换代码。 */
export const agentPath = home => join(home, 'Library', 'LaunchAgents', `${APP_LABEL}.plist`)
/** go 的构建参数（后面接 -o 和输出位置）；带 cgo 构建要的环境：Wails 在 Mac 上用系统的 AppKit。 */
export const BUILD_ARGS = ['build', '-tags', 'production', '-trimpath', '-buildvcs=false', '-ldflags=-w -s']
export const BUILD_ENV = { CGO_ENABLED: '1', CGO_CFLAGS: '-mmacosx-version-min=12.0', CGO_LDFLAGS: '-mmacosx-version-min=12.0', MACOSX_DEPLOYMENT_TARGET: '12.0' }

const escape = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const plist = body => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${body}
</dict>
</plist>
`

/** bootout 返回时应用可能还在等执行方退出，只有 print 返回 113 才能删 LaunchAgent。 */
export async function waitServiceStopped(launchctl, target, { intervalMs = 250, timeoutMs = 15_000 } = {}) {
  const deadline = performance.now() + timeoutMs
  for (;;) {
    const { status } = launchctl('print', target)
    if (status === 113) return
    const remaining = deadline - performance.now()
    if (status !== 0 || remaining <= 0) {
      const reason = status === 0 ? 'Bruma.app 没停掉（等待超时）' : `无法确认 Bruma.app 已停下（查询状态：${status}）`
      throw new Error(`${reason}，LaunchAgent 留着；看 launchctl print ${target}`)
    }
    await delay(Math.min(intervalMs, remaining))
  }
}

/** 登录就起；崩了（退出码不是 0）launchd 拉起，菜单里点“退出”（退出码 0）就不拉起。Bruma.app 退出时 launchd 收掉它进程组里剩下的子进程。 */
export function launchAgent({ program, log }) {
  return plist(`  <key>Label</key><string>${APP_LABEL}</string>
  <key>ProgramArguments</key><array><string>${escape(program)}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ProcessType</key><string>Interactive</string>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>StandardOutPath</key><string>${escape(log)}</string>
  <key>StandardErrorPath</key><string>${escape(log)}</string>`)
}

/** 只有菜单栏图标、没有 Dock 图标（LSUIElement）。 */
export function infoPlist() {
  return plist(`  <key>CFBundleName</key><string>Bruma</string>
  <key>CFBundleIdentifier</key><string>${APP_LABEL}</string>
  <key>CFBundleExecutable</key><string>Bruma</string>
  <key>CFBundleIconFile</key><string>Bruma.icns</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>LSUIElement</key><true/>`)
}

/** 只有中台模式的两版构建（6daaa85、9134841）还不会写启动记录。必须核对这个 PID 映射的就是装在这里的程序。 */
export function legacyHub(pid, bundle, installed, spawnSync) {
  if (!['907aa93dc893a00893818a73e76f5ae26c932e56f10212f1bcba331982032c18',
    'aa8974cc6624f6f2321364d3e357feaecdebd4f9802d5f5a92b02e3f470d4138'].includes(installed)) return false
  const exe = join(bundle, 'Contents', 'MacOS', 'Bruma')
  const result = spawnSync('/usr/sbin/lsof', ['-nP', '-a', '-p', pid, '-d', 'txt', '-Fp', exe], { encoding: 'utf8', timeout: 3000 })
  return result.status === 0 && result.stdout.split('\n').includes(`p${pid}`)
}

/** mac/app 源码连同构建参数、Info.plist 的指纹，记在装好的 Bruma.app 里：没变就不重新构建，Bruma.app 也不重起。 */
export function stamp(dir) {
  const hash = createHash('sha256').update(JSON.stringify([BUILD_ARGS, BUILD_ENV, infoPlist()]))
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort()
  for (const file of files) hash.update(`${relative(dir, file)}\0`).update(readFileSync(file)).update('\0')
  return hash.digest('hex')
}
