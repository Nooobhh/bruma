/**
 * `bruma init`：把项目根（默认 ~/Project）下的一个项目登记到中台。没有 git 就建，没有 origin 就在 GitHub 上建私有仓库（gh 登录的账号下），
 * 再写好 .bruma/project.yml；旧的 .boxci.yml、.bruma/delivery.yml 合进去后删掉。delivery 仅在项目明确配置时启用自动交付；stages 独立用于 boxci。
 * 新项目（本机还没有提交、GitHub 上一个分支都没有）再铺好文档：README 两份和 .gitignore 跟 project.yml 一起作为 main 上的第一个提交推上去，
 * CLAUDE.md、ROADMAP 只留本机（写进 .gitignore）。老项目只动本地文件，提交和开 PR 留给你。git、gh 由 `run` 来跑，测试里换成假的。
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import { LOCAL_DOCS } from '../executor/local-docs.ts'
import { excluded, ownedBy } from '../hooks/settings.mjs'
import { LEGACY_DELIVERY_FILE, PROJECT_FILE, composeProjectFile, parseProjectFile } from '../executor/project.ts'

export class InitError extends Error {}

/** 写在新配置末尾的说明：关键路径该列哪几类。全是注释，不影响解析；列的时候把 lanes 那几行的 # 去掉。 */
export const LANES_HINT = `# 改动走哪条路（写法见 bruma 的 docs/hub.md）。不写就用默认规则：只改文档的直接合入；
# 30 行、3 个文件以内的小改动检查通过后直接合入；其余走 PR。
# delivery 留空或不写时只登记项目、不启用自动交付；stages 和 local 仍可单独用于 boxci。
# 等项目开发、测试流程稳定后，再在 delivery 下写配置接入自动交付。
# 下面这些关键路径只有启用自动交付时才需要列进 critical；未启用时 lanes 不影响项目登记和 boxci。
#   涉及钱和额度的（计费、定价、充值、会员档位）；登录和权限；数据库结构变更（迁移脚本、schema）；
#   发布和部署（脚本、Dockerfile、compose、发版配置）；会影响已安装用户的更新配置
# lanes:
#   critical: [scripts/deploy.sh, "src/billing/**"]
#   docs: ["docs/**"]                # README、docs/ 下的 .md 之外也算文档的路径
#   small: { lines: 30, files: 3 }   # 小改动的门槛；lines 写 0 表示这个项目不允许直通
`

/** 新项目铺的文档（写法见 docs-contract 技能）：内容由接手的 agent 补。README 两份进 git，CLAUDE.md、ROADMAP 只留本机。 */
export function scaffold(name: string, description: string): Record<string, string> {
  const head = `# ${name}\n> ${description}\n`
  const title = `<h1 align="center">${name}</h1>\n`
  return {
    'README.md': `${title}<p align="center"><b><!-- One sentence: what it does, for whom. --></b></p>\n<p align="center">English · <a href="README.zh-CN.md">简体中文</a></p>\n\n<!-- 照 docs-contract 技能的 README 模板写，和 README.zh-CN.md 同一份结构 -->\n`,
    'README.zh-CN.md': `${title}<p align="center"><b>${description}</b></p>\n<p align="center"><a href="README.md">English</a> · 简体中文</p>\n`,
    'CLAUDE.md': `${head}\n> README ./README.md ｜ ROADMAP ./ROADMAP.md\n\n## Agent 行为约定\n- 继承全局 ~/CLAUDE.md 编码原则\n\n## 关键文件 / 命令\n<!-- 分类（入口 / 配置 / 测试 / 部署），每类 ≤ 5 条，单 bullet ≤ 150 字符 -->\n`,
    'ROADMAP.md': `${head}\n## 当前主线\n\n## Backlog\n<!-- 按优先级倒序，置顶 = 下一步。单条目 ≤ 3 行：「优先级 + 一句话描述 + 触发线索」-->\n\n## Bug\n<!-- 已知 bug：「一句话描述 + 复现条件」-->\n\n## 长期目标\n`,
  }
}
/** 只留本机、不进 git 的：CLAUDE.md、ROADMAP 和开发文档（~/CLAUDE.md 文档契约）。 */
const IGNORED = LOCAL_DOCS

export interface InitOptions {
  /** 在哪个目录跑的。 */
  cwd: string
  /** 开发项目都放在这里（设置里的 projectsRoot）。 */
  projectsRoot: string
  /** 你的 GitHub 账号，origin 要在它们下面；不给就是 GitHub 上的都行。 */
  owners?: string[]
  /** 项目根下不接的目录（相对它或绝对路径）。 */
  exclude?: string[]
  description?: string | undefined
  /** 跑 git、gh，返回标准输出；失败时抛错。 */
  run: (command: string, args: string[], cwd: string) => Promise<string>
}

export async function initProject(options: InitOptions): Promise<{ root: string; done: string[] }> {
  const { run } = options
  const projects = realpathSync(options.projectsRoot)
  const cwd = realpathSync(options.cwd)
  const inside = (dir: string, root: string) => dir === root || dir.startsWith(root + sep)
  const owners = options.owners ?? []
  if (!inside(cwd, projects) || cwd === projects || excluded(cwd, { projects, exclude: options.exclude ?? [] })) {
    throw new InitError(`bruma init 只给 ${options.projectsRoot} 下的开发项目用（设置里排除的目录不接）；现在在 ${options.cwd}`)
  }
  const done: string[] = []
  let root = await run('git', ['rev-parse', '--show-toplevel'], cwd).then(out => out.trim(), () => '')
  if (!root) {
    // 不在 git 仓库里：就在当前目录建，但不在项目根往下超过两层的地方建，免得建错地方。
    if (relative(projects, cwd).split(sep).length > 2) throw new InitError(`${cwd} 不在 git 仓库里，而且离 ${options.projectsRoot} 太深；到项目根目录再跑`)
    await run('git', ['init', '-q', '-b', 'main'], cwd)
    root = cwd
    done.push(`建了 git 仓库 ${root}`)
  }
  const name = basename(root)
  const committed = await run('git', ['rev-parse', '--verify', '-q', 'HEAD'], root).then(() => true, () => false)

  const remotes = (await run('git', ['remote'], root)).split('\n').map(item => item.trim())
  if (remotes.includes('origin')) {
    const origin = (await run('git', ['remote', 'get-url', 'origin'], root)).trim()
    if (!ownedBy(origin, owners)) throw new InitError(`origin 指向 ${origin}，不是${owners.length ? ` ${owners.join('、')} 下的` : ' GitHub 上的'}仓库：先把仓库挪过去或改掉 origin 再跑`)
    done.push(`origin 已经是 ${origin}`)
  } else {
    // 建在 gh 登录的账号下，不替你挑账号；它不在设置的 owners 里就不建：建到那里，下次 init、同步、扫描都不认它。
    if (owners.length) {
      const login = (await run('gh', ['api', 'user', '--jq', '.login'], root)).trim()
      if (!owners.some(item => item.toLowerCase() === login.toLowerCase())) {
        throw new InitError(`gh 登录的是 ${login}，不在设置的 owners（${owners.join('、')}）里：建在哪个账号下由你定，建好 origin 再跑 bruma init`)
      }
    }
    await run('gh', ['repo', 'create', name, '--private', '--source', root, '--remote', 'origin', ...(committed ? ['--push'] : [])], root)
    done.push(`在 GitHub 建了私有仓库 ${name}${committed ? '，已推上去' : ''}`)
  }

  const file = join(root, PROJECT_FILE)
  const had = existsSync(file)
  if (!had && !options.description?.trim()) throw new InitError(`要写 --description "<一句话说明这个项目是什么>"：中台研判靠它认出需求属于哪个项目`)
  // 新项目：本机还没有提交，GitHub 上也一个分支都没有。
  const fresh = !committed && !(await run('git', ['ls-remote', '--heads', 'origin'], root)).trim()
  if (had) done.push(`${PROJECT_FILE} 已经有了，没动`)
  else {
    const boxciFile = join(root, '.boxci.yml')
    const deliveryFile = join(root, LEGACY_DELIVERY_FILE)
    const read = (path: string) => existsSync(path) ? readFileSync(path, 'utf8') : undefined
    const text = composeProjectFile({ description: options.description!, boxci: read(boxciFile), delivery: read(deliveryFile) })
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${text.trimEnd()}\n\n${LANES_HINT}`)
    done.push(`写好了 ${PROJECT_FILE}`)
    // 关键路径由接入的 agent 读一遍仓库照着模板列，用户在接入的 PR 里过目（改 .bruma/ 一定走 PR）。要上线的项目没列的话提醒一句。
    done.push(/^\s+publish:/m.test(text)
      ? `这个项目要上线：照 ${PROJECT_FILE} 末尾的说明把关键路径列进 lanes.critical，至少列上发布脚本`
      : `照 ${PROJECT_FILE} 末尾的说明看看有没有该列进 lanes.critical 的关键路径；没有就不用写，按默认规则走`)
    for (const old of [boxciFile, deliveryFile]) {
      if (!existsSync(old)) continue
      rmSync(old)
      done.push(`${relative(root, old)} 已合进去并删掉`)
    }
  }
  if (!fresh) {
    if (!had) done.push('接下来：开分支提交、开 PR；只有 delivery 非空时才由用户合并接入配置，合并后执行方会把项目报给中台')
    return { root, done }
  }

  // 新项目：文档已有的不动，没有的铺上；.gitignore 补上只留本机的几项。
  const description = options.description?.trim() || parseProjectFile(readFileSync(file, 'utf8')).description
  const wrote: string[] = []
  for (const [path, text] of Object.entries(scaffold(name, description))) {
    if (existsSync(join(root, path))) continue
    writeFileSync(join(root, path), text)
    wrote.push(path)
  }
  const ignore = join(root, '.gitignore')
  const ignored = existsSync(ignore) ? readFileSync(ignore, 'utf8') : ''
  const missing = IGNORED.filter(entry => !ignored.split('\n').some(line => line.trim() === entry))
  if (missing.length) {
    writeFileSync(ignore, `${ignored}${ignored && !ignored.endsWith('\n') ? '\n' : ''}${missing.map(entry => `${entry}\n`).join('')}`)
    wrote.push('.gitignore')
  }
  // 还没有提交的分支只是个名字，git 默认可能叫 master：改成 main 再提交。
  const files = [PROJECT_FILE, '.gitignore', 'README.md', 'README.zh-CN.md']
  await run('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], root)
  await run('git', ['add', '--', ...files], root)
  await run('git', ['commit', '-q', '-m', 'chore: set up bruma', '--', ...files], root)
  try {
    await run('git', ['push', '-q', '-u', 'origin', 'main'], root)
  } catch (error) {
    throw new InitError(`main 上的第一个提交推不上去（${error instanceof Error ? error.message : error}）：好了以后在 ${root} 跑 git push -u origin main && git remote set-head origin main`)
  }
  // ship、拦截读本机的 origin/HEAD 认默认分支；空仓库克隆、刚建的仓库都没有它。
  await run('git', ['remote', 'set-head', 'origin', 'main'], root)
  done.push(`${wrote.length ? `铺好了 ${wrote.join('、')}，` : ''}${files.join('、')} 作为第一个提交推上了 main，GitHub 的默认分支就是 main`)
  done.push(`${LOCAL_DOCS.join('、')} 只留本机、不进 git（已写进 .gitignore）`)
  done.push('接下来：照 docs-contract 技能补文档的内容；写代码开分支做，用户说“提交”时跑 bruma ship')
  return { root, done }
}
