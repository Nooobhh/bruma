/**
 * 打回交接：PR 没过交付时，把意见交回开这个 PR 的会话。
 * - 推送记录：拦截 hook 看到 `git push`、`gh pr create` 时记下是哪个会话推的哪条分支（接入交付的仓库才记）。
 *   按“仓库 + 分支”记，和会话后来跑到哪个目录去无关。
 * - 打回记录：执行方交付没过时按 PR 记下意见和交给谁；同步 hook 在那个会话里你下一句话时把意见带给它，
 *   它停着时由它的等待进程（sync.mjs 的 rewake）叫醒它交给它，带过就记成已交；它没在跑，执行方就改在 herdr 里续上它。
 * - 等待进程：Claude Code 每轮结束起一个，一个会话只留最新的那个（`claimWaiter`）。
 * - 派活登记：拦截 hook 看到 herdr 里的会话往别的会话发话派活（`alma herdr send/run`、`hc send`）时，记下谁派的；统筹开的子会话不在这里记，派活方查 Alma 的统筹登记。
 * - 提交记录：`bruma ship` 在干活的会话里合入或开 PR 后，记下这次提交派活的是谁、最晚什么时候该上线。
 * - 停下记录：herdr 里的会话一轮停下时，同步 hook 记下它最后说的话，执行方转给派活方（里面常有要用户定的事）。
 * - 待发消息：执行方要发给派活会话的话，发不进去（它停在选择题上）就留着下一分钟再发。
 * - 收尾计时：统筹做完的子会话从什么时候起可以收了，满 30 分钟执行方归档它的对话。
 * 执行方（Bruma.app 跑的）和这些 hook 都在这台 Mac 上，用本机文件交接，不经中台。
 * 由 `bruma hooks install` 和 guard.mjs、sync.mjs 一起复制到 ~/.local/share/bruma/，所以只用 Node 自带的模块。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const handoffDir = (home = homedir()) => join(home, '.local', 'share', 'bruma', 'handoff')
const file = (dir, kind, key) => join(dir, kind, `${createHash('sha1').update(key.toLowerCase()).digest('hex').slice(0, 20)}.json`)
const read = path => { try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return undefined } }
/** 先写临时文件再改名：hook 和执行方可能同时读写。 */
function write(path, value) {
  mkdirSync(join(path, '..'), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600 })
  renameSync(temp, path)
}
const pushKey = (repo, branch) => `${repo}#${branch}`
const returnKey = (repo, number) => `${repo}#${number}`

/** 记下一次推送：`{ repo, branch, agent, session, transcript?, cwd, host, at }`。同一条分支只留最后推的那个会话。 */
export function notePush(record, dir = handoffDir()) {
  write(file(dir, 'pushes', pushKey(record.repo, record.branch)), record)
}
/** 最后往这条分支推代码的会话；没有记录返回 undefined。 */
export function pusher(repo, branch, dir = handoffDir()) {
  return read(file(dir, 'pushes', pushKey(repo, branch)))
}
/** 这个会话最后一次往接入交付的分支推送的时间（毫秒）；没推过、或推的分支后来被别的会话推过，返回 undefined。 */
export function lastPush(session, dir = handoffDir()) {
  const folder = join(dir, 'pushes')
  if (!existsSync(folder)) return undefined
  const times = readdirSync(folder).filter(name => name.endsWith('.json')).map(name => read(join(folder, name)))
    .filter(record => record?.session === session).map(record => Date.parse(record.at)).filter(Number.isFinite)
  return times.length ? Math.max(...times) : undefined
}

/** 等待进程起来时写下自己的记号；同一个会话之前的等待进程看到记号不是自己的就退。 */
export function claimWaiter(session, token, dir = handoffDir()) {
  write(file(dir, 'waiters', session), { token })
}
export function waiterOf(session, dir = handoffDir()) {
  return read(file(dir, 'waiters', session))?.token
}
/** 退出时还是自己的记号就删掉，被新的顶掉了就不动。 */
export function releaseWaiter(session, token, dir = handoffDir()) {
  if (waiterOf(session, dir) === token) rmSync(file(dir, 'waiters', session), { force: true })
}
/** 会话开始新的一轮（你开口）：上一轮停下时起的等待进程看到记号没了就退。 */
export function endWaiter(session, dir = handoffDir()) {
  rmSync(file(dir, 'waiters', session), { force: true })
}

/**
 * 记下一次打回：`{ repo, number, url, title, branch, stage, detail, at, owner?, route, told? }`。
 * `owner` 是开 PR 的会话（推送记录）；`route` 是交给它的办法：hook（等它下一轮）、resume（herdr 里续上）、fresh（新开会话）。
 */
export function saveReturn(record, dir = handoffDir()) {
  write(file(dir, 'returns', returnKey(record.repo, record.number)), record)
}
export function loadReturn(repo, number, dir = handoffDir()) {
  return read(file(dir, 'returns', returnKey(repo, number)))
}
export function dropReturn(repo, number, dir = handoffDir()) {
  rmSync(file(dir, 'returns', returnKey(repo, number)), { force: true })
}
export function listReturns(dir = handoffDir()) {
  return list(dir, 'returns')
}
function list(dir, kind) {
  const folder = join(dir, kind)
  if (!existsSync(folder)) return []
  return readdirSync(folder).filter(name => name.endsWith('.json')).map(name => read(join(folder, name))).filter(Boolean)
}
/** 记成已经交给会话了：`via` 是 hook（随你的话带过去）、rewake（等待进程叫醒它）、herdr。 */
export function markTold(record, via, at = new Date().toISOString(), dir = handoffDir()) {
  const told = { ...record, told: { via, at } }
  saveReturn(told, dir)
  return told
}
/** 等着在这个会话里交的打回。 */
export function waitingFor(session, dir = handoffDir()) {
  return listReturns(dir).filter(record => record.route === 'hook' && !record.told && record.owner?.session === session)
}

const STAGES = { review: '审查', check: '检查', merge: '合并' }
/** 交给 agent 的话：哪个 PR、意见、在哪修、修完怎么办。`where` 是要它去修的目录。 */
export function handoffText(record, where = record.owner?.cwd) {
  return [
    `你开的 PR ${record.url}（${record.repo}，分支 ${record.branch}）${STAGES[record.stage] ?? record.stage}没过，已经转成草稿：`,
    record.detail,
    `${where ? `到 ${where} 的` : '在'} ${record.branch} 分支上修，这是用户定好的交付流程，直接动手、不用等他确认：只提交和这几条有关的改动，推送到同一个分支。推上去后交付会自动把 PR 转回正式、重新审查，不用另开 PR，也不要自己合并。`
      + '意见里要用户拍板的（比如要他同意的对外承诺），先问他，不要替他写“已同意”。',
    '修这条意见说的问题，不只是它举的那个例子：先用一句话说清它违反的是哪条规则，把这条规则在这次改动里所有会被违反的地方一起改。'
      + '和这几条意见无关的不动；优先删代码、简化来解决，不加这条规则之外的防护、兜底或校验（多加的东西会引来下一轮意见）。'
      + '觉得哪条意见不该修（场景不现实、修了反而更复杂），不要默默照做，也不要自己当它不存在：停下来问用户。',
  ].join('\n\n')
}

/**
 * 记下一次派活：`{ key, dispatcher, agent, session, at }`。`key` 是派给谁：`terminal:<终端>`；`dispatcher` 是派活会话的 herdr 终端（`t37`）。
 * 同一个 key 只留最后派的。
 */
export function noteDispatch(record, dir = handoffDir()) {
  write(file(dir, 'dispatch', record.key), record)
}
export function dispatchOf(key, dir = handoffDir()) {
  return read(file(dir, 'dispatch', key))
}
export function listDispatches(dir = handoffDir()) {
  return list(dir, 'dispatch')
}
export function dropDispatch(key, dir = handoffDir()) {
  rmSync(file(dir, 'dispatch', key), { force: true })
}

/**
 * 一次提交：`{ id, repo, branch, pr?, url?, commit?, worker, dispatcher, at, deadline, state, … }`。
 * 开 PR 的 `id` 是“仓库#分支”，直接合入的是“仓库@提交号”；`state` 是 waiting、live、failed。
 */
export function saveShipment(record, dir = handoffDir()) {
  write(file(dir, 'ships', record.id), record)
}
export function shipmentOf(id, dir = handoffDir()) {
  return read(file(dir, 'ships', id))
}
export function listShipments(dir = handoffDir()) {
  return list(dir, 'ships')
}
export function dropShipment(id, dir = handoffDir()) {
  rmSync(file(dir, 'ships', id), { force: true })
}

/** herdr 里的会话一轮停下了：`{ worker, text, at, session? }`，`text` 是它最后说的话。执行方转给派活方后删掉。 */
export function noteStop(record, dir = handoffDir()) {
  write(file(dir, 'stops', `${record.worker}|${record.at}`), record)
}
export function listStops(dir = handoffDir()) {
  return list(dir, 'stops')
}
export function dropStop(record, dir = handoffDir()) {
  rmSync(file(dir, 'stops', `${record.worker}|${record.at}`), { force: true })
}

/**
 * 派出去的会话能不能提交：`{ worker, stoppedAt?, approvedAt? }`。同步 hook 在它每轮停下时记 `stoppedAt`，
 * 收到以“提交”开头的话（派活方或用户说的）时记 `approvedAt`；ship 只在上次停下之后说过“提交”时放行。
 */
export function noteGate(worker, patch, dir = handoffDir()) {
  write(file(dir, 'gates', worker), { ...read(file(dir, 'gates', worker)), worker, ...patch })
}
export function gateOf(worker, dir = handoffDir()) {
  return read(file(dir, 'gates', worker))
}

/**
 * 统筹做完的子会话可以收了：`{ pane, at }`，`at` 是执行方头一次看到它可以收（统筹标了做完、没在干活、没有提交在等交付）的时间。
 * 又开始干活了就删掉，下次重新计时。
 */
export function noteLinger(record, dir = handoffDir()) {
  write(file(dir, 'linger', record.pane), record)
}
export function listLingers(dir = handoffDir()) {
  return list(dir, 'linger')
}
export function dropLinger(pane, dir = handoffDir()) {
  rmSync(file(dir, 'linger', pane), { force: true })
}

/** 要发给派活会话的一句话：`{ key, to, text, at }`。同一个 key 只排一次，发出去才删。 */
export function queueNote(note, dir = handoffDir()) {
  const path = file(dir, 'notes', note.key)
  if (existsSync(path)) return false
  write(path, note)
  return true
}
export function listNotes(dir = handoffDir()) {
  return list(dir, 'notes')
}
export function dropNote(key, dir = handoffDir()) {
  rmSync(file(dir, 'notes', key), { force: true })
}
