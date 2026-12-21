import { Call, Events } from '/wails/runtime.js'

const panel = new URLSearchParams(location.search).get('view') === 'panel'
const byId = id => document.getElementById(id)
const service = (method, ...args) => Call.ByName('bruma/internal/bruma.DashboardService.' + method, ...args)
byId(panel ? 'panel' : 'app').hidden = false

const labels = {
  queued: '排队中', running: '执行中', waiting: '等待响应', retry: '等待重试', paused: '已暂停',
  manual: '需人工处理', verify: '待核对', blocked: '受阻', failed: '失败', repair: '待修复',
  success: '已完成', cancelled: '已取消', review: '待审查', delivery: '投递异常', answer: '待回复'
}
const attention = new Set(['paused', 'manual', 'verify', 'blocked', 'repair', 'failed', 'answer', 'delivery'])
const active = new Set(['queued', 'running', 'retry', 'waiting', 'review'])
const priority = task => attention.has(task.state) ? 0 : active.has(task.state) ? 1 : 2

function element(tag, className, text = '') {
  const node = document.createElement(tag)
  node.className = className
  node.textContent = text
  return node
}

function taskRow(task) {
  const row = element(task.url ? 'button' : 'article', 'row task')
  const copy = element('div', 'copy')
  const name = task.title || (task.kind === 'pr' ? 'PR #' + task.number : '发布 · ' + task.merge.slice(0, 7))
  const origin = task.repo || [task.project, task.kind].filter(Boolean).join(' · ')
  copy.append(element('strong', '', name), element('p', '', origin))
  row.title = [name, task.reason].filter(Boolean).join('\n')
  row.append(copy)
  if (!panel) row.append(element('p', 'reason', task.reason))
  const badge = element('span', 'badge', labels[task.state] || task.state)
  if (attention.has(task.state)) badge.classList.add('warning')
  if (task.state === 'success') badge.classList.add('on')
  row.append(badge)
  if (task.url) row.addEventListener('click', () => service('OpenPullRequest', task.url).catch(showError))
  return row
}

function projectRow(project, hub) {
  const row = element('article', 'row project')
  const name = project.name || project.repo
  const copy = element('div', 'copy')
  copy.append(element('strong', '', name), element('p', '', project.description || project.repo))
  row.title = [project.repo, project.description].filter(Boolean).join('\n')
  row.append(element('span', 'avatar', name.slice(0, 1).toUpperCase()), copy)
  if (project.defaultBranch) row.append(element('p', 'branch', project.defaultBranch))
  const capabilities = hub ? { 交付: project.delivery, 审查: project.delivery && project.reviewer } : { CI: project.ci, CD: project.cd }
  for (const [label, enabled] of Object.entries(capabilities)) {
    const badge = element('span', enabled ? 'badge on' : 'badge', label)
    badge.title = label + (enabled ? ' 已配置' : ' 未启用')
    row.append(badge)
  }
  row.append(element('small', '', project.registered ? '已登记' : '未登记'))
  return row
}

function list(id, rows, empty) {
  byId(id).replaceChildren(...(rows.length ? rows : [element('p', 'empty', empty)]))
}

let control
let changing = false
function render(data) {
  const { status, worker, detail, problem, cicd } = data
  const hub = data.mode === 'hub'
  const mode = hub ? '中台 Worker' : data.mode === 'standalone' ? '本机独立 Worker' : 'Mac Worker'
  const projects = data.projects || []
  const tasks = (data.tasks || []).sort((a, b) => priority(a) - priority(b))
  const registered = projects.filter(project => project.registered).length
  const unavailable = status.level === 0 || (hub && status.level !== 2)
  const message = problem || (unavailable ? status.text : '')
  const count = number => message ? '—' : number
  const busy = count(tasks.filter(task => active.has(task.state)).length)
  const pending = count(tasks.filter(task => attention.has(task.state)).length)
  document.body.dataset.level = status.level
  if (panel) {
    byId('panel-mode').textContent = mode
    byId('panel-status').textContent = status.text
    byId('panel-detail').textContent = problem || detail
    byId('panel-projects').textContent = count(projects.length)
    byId('panel-active').textContent = busy
    byId('panel-attention').textContent = pending
    byId('panel-count').textContent = tasks.length || ''
    list('panel-tasks', tasks.slice(0, 4).map(taskRow), message || '当前没有交付任务')
    return
  }
  byId('mode').textContent = mode
  byId('worker-name').textContent = worker || 'Mac Worker'
  byId('status').textContent = status.text
  byId('detail').textContent = detail
  byId('problem').hidden = !message
  byId('problem').textContent = message
  byId('updated').textContent = new Date().toLocaleTimeString('zh-CN') + ' 更新'
  byId('project-count').textContent = byId('projects-total').textContent = count(projects.length)
  byId('task-count').textContent = count(tasks.length)
  byId('active').textContent = busy
  byId('attention').textContent = pending
  byId('active-info').textContent = hub ? '分配给这台 Mac 的工单' : 'PR 与发布任务'
  byId('registered').textContent = message ? '' : registered + ' 个已登记'
  byId('project-summary').textContent = message ? '项目登记' : '已登记 ' + registered + ' / ' + projects.length + ' 个项目'
  byId('task-summary').textContent = hub ? '这台 Mac 的未结束工单' : '本机 PR 与发布任务'
  list('overview-tasks', tasks.slice(0, 4).map(taskRow), message || '当前没有交付任务')
  list('deliveries-list', tasks.map(taskRow), message || '当前没有交付任务')
  list('overview-projects', projects.slice(0, 4).map(project => projectRow(project, hub)), message || '尚未发现项目')
  list('projects-list', projects.map(project => projectRow(project, hub)), message || '尚未发现项目')
  byId('project-problems').replaceChildren(...(data.problems || []).map(item =>
    element('p', 'warning', [item.name || item.repo, item.error].filter(Boolean).join(' · '))))
  control = cicd
  const toggle = byId('cicd-toggle')
  toggle.hidden = !control
  toggle.disabled = changing || !!control?.error
  toggle.textContent = control?.enabled ? '关闭本机 CI/CD' : '开启本机 CI/CD'
  toggle.title = control?.error || ''
}

let timer, loading, pendingRefresh, errorTimer
function showError(error) {
  byId('error').textContent = error.message || String(error)
  byId('error').hidden = false
  clearTimeout(errorTimer)
  errorTimer = setTimeout(() => { byId('error').hidden = true }, 6000)
}

async function refresh() {
  if (loading) {
    pendingRefresh = true
    return
  }
  loading = true
  byId('refresh').disabled = true
  try {
    const data = await service('Snapshot', panel)
    if (data) {
      render(data)
      if (!timer) timer = setInterval(refresh, 15000)
    }
  } catch (error) {
    showError(error)
  } finally {
    byId('refresh').disabled = false
    loading = false
    if (pendingRefresh) {
      pendingRefresh = false
      void refresh()
    }
  }
}

// Wails 直接把窗口事件发给对应页面。启动时窗口可能已经显示。
function shown() {
  clearInterval(timer)
  timer = setInterval(refresh, 15000)
  void refresh()
}
Events.On('common:WindowShow', shown)
Events.On('common:WindowHide', () => {
  clearInterval(timer)
  timer = undefined
})
byId('refresh').addEventListener('click', refresh)
byId('open-main').addEventListener('click', () => service('OpenMain').catch(showError))
for (const button of document.querySelectorAll('.log')) {
  button.addEventListener('click', () => service('OpenExecutorLog').catch(showError))
}
for (const button of document.querySelectorAll('[data-route]')) {
  button.addEventListener('click', () => {
    const route = button.dataset.route
    for (const item of document.querySelectorAll('nav button')) {
      item.classList.toggle('active', item.dataset.route === route)
    }
    for (const page of document.querySelectorAll('.scroll > section')) page.hidden = page.id !== route
    byId('page-title').textContent = { overview: '概览', projects: '项目', deliveries: '交付' }[route]
    document.querySelector('.scroll').scrollTop = 0
  })
}
byId('cicd-toggle').addEventListener('click', async event => {
  changing = true
  event.currentTarget.disabled = true
  try {
    await service('SetCICD', !control.enabled)
  } catch (error) {
    showError(error)
  } finally {
    changing = false
    await refresh()
  }
})
void refresh()
