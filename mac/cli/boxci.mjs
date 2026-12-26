// boxci 的纯逻辑：读配置、排出要跑的步骤、生成在机器上执行的脚本、解析结果。不碰网络和 instabox。
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'

export class UsageError extends Error {}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/
// 这些变量由 boxci 自己提供，配置里不能覆盖
const RESERVED = ['SRC', 'OUT', 'COMMIT', 'VERSION', 'CI']

/** 项目配置：阶段写在它的 stages 里，和 .boxci.yml 的写法一样。 */
export const PROJECT_FILE = '.bruma/project.yml'
/** 项目里 boxci 读哪个文件：project.yml 写了 stages 就读它，否则读根目录的 .boxci.yml（没接入交付的项目、工作侧特批上 InstaBox 的项目用它：放了 project.yml 就算接了交付）。 */
export function configFile(root) {
  const project = join(root, PROJECT_FILE)
  return existsSync(project) && /^(?:stages|ci):/m.test(readFileSync(project, 'utf8')) ? project : join(root, '.boxci.yml')
}

export function loadConfig(path, revision) {
  let text
  try { text = readFileSync(path, 'utf8') } catch { throw new UsageError(`找不到配置文件 ${path}`) }
  if (revision && createHash('sha256').update(text).digest('hex') !== revision) throw new UsageError('检查配置已变化')
  let raw
  try { raw = parse(text) } catch (error) { throw new UsageError(`${path} 不是合法的 YAML：${error.message}`) }
  if (path.endsWith(PROJECT_FILE)) raw = boxciPart(raw)
  return validateConfig(raw, path)
}

/** project.yml 里归 boxci 管的那几项；别的项由中台和交付去查。 */
export function boxciPart(raw) {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw
  if (raw.ci !== undefined) {
    if (!raw.ci || typeof raw.ci !== 'object' || Array.isArray(raw.ci)) throw new UsageError('ci 必须是键值结构')
    const { check, evaluate, ...box } = raw.ci
    return { ...box, name: raw.name ?? box.name }
  }
  return Object.fromEntries(['name', 'box', 'env', 'stages', 'local'].filter(key => raw[key] !== undefined).map(key => [key, raw[key]]))
}

/** 校验并规整配置：{ name?, box?, env: {键: 字符串}, stages: {阶段: [命令]}, local: [在本机跑的阶段] }。 */
export function validateConfig(raw, where = '配置') {
  const fail = message => { throw new UsageError(`${where}：${message}`) }
  const isMap = value => typeof value === 'object' && value !== null && !Array.isArray(value)
  if (!isMap(raw)) fail('顶层必须是键值结构')
  for (const key of Object.keys(raw)) if (!['name', 'box', 'env', 'stages', 'local'].includes(key)) fail(`不认识的键 ${key}`)
  for (const key of ['name', 'box']) {
    if (raw[key] !== undefined && !(typeof raw[key] === 'string' && NAME.test(raw[key]))) fail(`${key} 只能用字母、数字、点、下划线和连字符`)
  }
  const env = {}
  if (raw.env !== undefined && !isMap(raw.env)) fail('env 必须是键值结构')
  for (const [key, value] of Object.entries(raw.env ?? {})) {
    if (!ENV_KEY.test(key)) fail(`env 的键 ${key} 不是合法的变量名`)
    if (RESERVED.includes(key)) fail(`env 不能覆盖 ${key}，它由 boxci 提供`)
    if (!['string', 'number', 'boolean'].includes(typeof value)) fail(`env.${key} 必须是一个简单的值`)
    env[key] = String(value)
  }
  if (!isMap(raw.stages) || !Object.keys(raw.stages).length) fail('stages 至少要有一个阶段')
  const stages = {}
  for (const [stage, value] of Object.entries(raw.stages)) {
    if (!NAME.test(stage)) fail(`阶段名 ${stage} 只能用字母、数字、点、下划线和连字符`)
    const commands = Array.isArray(value) ? value : [value]
    if (!commands.length || commands.some(command => typeof command !== 'string' || !command.trim())) fail(`阶段 ${stage} 的每一步都必须是一条非空命令`)
    stages[stage] = commands
  }
  // 轻的阶段（几秒到一两分钟、不吃内存）可以声明在本机跑，省掉唤醒机器和来回传的时间。
  const local = raw.local === undefined ? [] : Array.isArray(raw.local) ? raw.local : [raw.local]
  for (const stage of local) if (!Object.hasOwn(stages, stage)) fail(`local 里的 ${stage} 不是 stages 里的阶段`)
  return { ...(raw.name ? { name: raw.name } : {}), ...(raw.box ? { box: raw.box } : {}), env, stages, local }
}

export const nodeJUnit = /^(?:test ! -e [\w./-]+ && )*node --test --test-reporter=junit ([\w./*-]+)\s*>\s*"?\$OUT\/([\w.-]+)"?$/

// Node 的 JUnit 对顶层导入失败只写 test failed；把 JUnit 直接写入 OUT，同时把 spec 诊断送进 run.log。
export function evaluationCommand(command) {
  const match = nodeJUnit.exec(command.trim())
  if (!match) return command
  const prefix = command.slice(0, command.indexOf('node --test'))
  return `${prefix}node --test --test-reporter=junit --test-reporter-destination=\"$OUT/${match[2]}\" --test-reporter=spec --test-reporter-destination=stderr ${match[1]}`
}

/** 按给出的阶段顺序排出步骤；同一阶段写两次只跑一次。 */
export function planSteps(config, stageNames) {
  if (!stageNames.length) throw new UsageError(`要指定至少一个阶段，可选：${Object.keys(config.stages).join('、')}`)
  const steps = []
  for (const stage of [...new Set(stageNames)]) {
    const commands = config.stages[stage]
    if (!commands) throw new UsageError(`配置里没有阶段 ${stage}，可选：${Object.keys(config.stages).join('、')}`)
    commands.forEach((command, index) => steps.push({ stage, index: index + 1, command }))
  }
  return steps
}

const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`

/** 项目用到哪种技术栈（源码里有这些文件就算），它的缓存目录名里带哪些字。 */
const STACKS = [
  { files: ['go.mod'], words: 'go' },
  { files: ['package.json'], words: 'npm pnpm yarn node' },
  { files: ['pyproject.toml', 'requirements.txt'], words: 'pip uv python' },
  { files: ['Cargo.toml'], words: 'cargo rust' },
]
/** 机器上的缓存目录（相对家目录）：都能重新生成，删了只是下一次慢。 */
const CACHES = ['.cache/*', 'go/pkg', '.npm', '.local/share/pnpm', '.cargo/registry']
/** 磁盘剩余少于 need 就腾地方；一步失败时剩余少于 full，算是磁盘写满弄的，腾完再跑一次。 */
const ROOM = { needKb: 4 * 1024 * 1024, fullKb: 1024 * 1024 }

/**
 * 腾地方的那段脚本。按顺序清，够了就停：别的项目的产物 → 这个项目用不上的缓存 → 别的项目的源码和装好的依赖 → 这个项目用得上的缓存。
 * 这个项目用得上的排最后：清了它这一轮就得从头编，能不动就不动。自己的目录（$DIR）从不碰。
 * 同一档里先清最大的：一次腾出一大块，免得两种技术栈的项目轮流跑时每次都清掉对方刚装回来的小缓存。
 */
function roomLines({ root, needKb = ROOM.needKb, fullKb = ROOM.fullKb }) {
  return [
    `ROOT=${quote(root)} NEED_KB=${needKb} FULL_KB=${fullKb}`,
    'free_kb() { df -Pk "$DIR" | awk \'NR==2 {print $4}\'; }',
    'make_room() {',
    '  [ "$(free_kb)" -ge "$NEED_KB" ] && return 0',
    '  local words="" mine="" other="" cache word own line target',
    ...STACKS.map(stack => `  [ -n "$(find "$SRC" -maxdepth 3 \\( ${stack.files.map(file => `-name ${file}`).join(' -o ')} \\) -not -path '*/node_modules/*' -print -quit 2>/dev/null)" ] && words="$words ${stack.words}"`),
    `  for cache in ${CACHES.map(cache => `"$HOME"/${cache}`).join(' ')}; do`,
    '    [ -e "$cache" ] || continue',
    '    own=',
    '    for word in $words; do case "${cache#"$HOME"/}" in *"$word"*) own=1 ;; esac; done',
    '    line="$(du -sk "$cache" 2>/dev/null | cut -f1)"$\'\\t\'"$cache"$\'\\n\'',
    '    if [ -n "$own" ]; then mine="$mine$line"; else other="$other$line"; fi',
    '  done',
    '  { du -sk "$ROOT"/*/out 2>/dev/null | sort -rn | cut -f2-; printf \'%s\' "$other" | sort -rn | cut -f2-; du -sk "$ROOT"/* 2>/dev/null | sort -rn | cut -f2-; printf \'%s\' "$mine" | sort -rn | cut -f2-; } | while IFS= read -r target; do',
    '    [ "$(free_kb)" -ge "$NEED_KB" ] && break',
    '    case "$target" in "$DIR"|"$DIR"/*) continue ;; esac',
    '    [ -e "$target" ] || continue',
    '    echo "::boxci:: note 磁盘只剩 $(( $(free_kb) / 1024 )) MB，清掉 $target"',
    // Go 的模块缓存是只读的，先放开才删得掉。
    '    chmod -R u+w "$target" 2>/dev/null; rm -rf "$target"',
    '  done',
    '}',
  ]
}

/** 上传源码之前在机器上先腾一遍地方：盘满时源码都传不上去，等不到 run.sh 里的那一遍。看技术栈用的是上一轮留下的源码。 */
export function renderRoom({ dir, room }) {
  return [`DIR=${quote(dir)}`, 'SRC="$DIR/src"', 'mkdir -p "$DIR"', ...roomLines(room), 'make_room'].join('\n') + '\n'
}

/**
 * 生成在机器上执行的脚本。每一步在源码目录里用 `bash -eo pipefail -c` 执行，一步失败就停，
 * 每步的退出码和耗时追加到 <dir>/result.tsv，产物由命令自己写进 $OUT。
 * `room`（`{ root }`，各项目在机器上的总目录）只在机器上跑时给：磁盘快满了先腾地方。本机跑不给，绝不清本机的东西。
 */
export function renderScript({ dir, commit, version, env = {}, steps, room }) {
  const lines = [
    '#!/bin/bash',
    '# 由 boxci 生成，每次运行都会覆盖',
    'set -uo pipefail',
    `DIR=${quote(dir)}`,
    `export SRC="$DIR/src" OUT="$DIR/out" COMMIT=${quote(commit)} VERSION=${quote(version)} CI=1`,
    ...Object.entries(env).map(([key, value]) => `export ${key}=${quote(value)}`),
    'rm -rf "$OUT" && mkdir -p "$OUT" && : > "$DIR/result.tsv"',
    ...(room ? [...roomLines(room), 'make_room'] : []),
    'step() {',
    '  local stage=$1 index=$2 command start=$SECONDS code=0',
    '  command=$(cat)',
    '  echo "::boxci:: start $stage $index"',
    '  (cd "$SRC" && bash -eo pipefail -c "$command" </dev/null) || code=$?',
    ...(room ? [
      '  if [ "$code" -ne 0 ] && [ "$(free_kb)" -lt "$FULL_KB" ]; then',
      '    echo "::boxci:: note 这一步失败时磁盘只剩 $(( $(free_kb) / 1024 )) MB，腾出地方再跑一次"',
      '    make_room; code=0',
      '    (cd "$SRC" && bash -eo pipefail -c "$command" </dev/null) || code=$?',
      '  fi',
    ] : []),
    '  printf \'%s\\t%s\\t%s\\t%s\\n\' "$stage" "$index" "$code" "$((SECONDS - start))" >> "$DIR/result.tsv"',
    '  echo "::boxci:: end $stage $index $code $((SECONDS - start))"',
    '  [ "$code" -eq 0 ] || exit "$code"',
    '}',
  ]
  steps.forEach((step, position) => {
    const marker = `BOXCI_STEP_${position + 1}`
    if (step.command.split('\n').some(line => line.trim() === marker)) throw new UsageError(`命令里不能出现单独一行的 ${marker}`)
    lines.push(`step ${quote(step.stage)} ${step.index} <<'${marker}'`, step.command, marker)
  })
  return lines.join('\n') + '\n'
}

/** 解析 result.tsv：每行是 阶段、序号、退出码、秒数。 */
export function parseResult(text) {
  return text.split('\n').filter(Boolean).map(line => {
    const [stage, index, code, seconds] = line.split('\t')
    return { stage, index: Number(index), code: Number(code), seconds: Number(seconds) }
  })
}

/** 这一轮要跑的阶段是不是都声明了在本机跑；有一个没声明就整轮上机器（声明了本机的阶段在机器上跑也没问题）。 */
export function runsLocally(config, stageNames) {
  return stageNames.length > 0 && stageNames.every(stage => (config.local ?? []).includes(stage))
}

/** 把计划的步骤和实际结果对上：没跑到的步骤标成 skipped。全部跑完且退出码为 0 才算通过。 */
export function summarize(steps, results) {
  const rows = steps.map(step => {
    const hit = results.find(item => item.stage === step.stage && item.index === step.index)
    return { ...step, status: !hit ? 'skipped' : hit.code === 0 ? 'ok' : 'failed', ...(hit ? { code: hit.code, seconds: hit.seconds } : {}) }
  })
  return { ok: rows.every(row => row.status === 'ok'), steps: rows }
}
