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
  const name = project.name || project.repo || project.path
  const copy = element('div', 'copy')
  copy.append(element('strong', '', name), element('p', '', project.description || project.repo || project.name || project.path))
  row.title = [project.path, project.repo, project.description].filter(Boolean).join('\n')
  row.append(element('span', 'avatar', name.slice(0, 1).toUpperCase()), copy)
  if (project.defaultBranch) row.append(element('p', 'branch', project.defaultBranch))
  const capabilities = hub ? { 交付: project.delivery, 审查: project.delivery && project.reviewer } : { CI: project.ci, CD: project.cd }
  for (const [label, enabled] of Object.entries(capabilities)) {
    const badge = element('span', enabled ? 'badge on' : 'badge', label)
    badge.title = label + (enabled ? ' 已配置' : ' 未启用')
    row.append(badge)
  }
  row.append(element('small', '', project.registered ? '已登记' : project.disabled ? '已注销' : '未登记'))
  return row
}

let selectedProject, scanned, control
let changing = false, scanning = false
let projects = []

function scannedProjectRow(project) {
  const row = element('article', 'row scanned-project')
  const heading = element('div', 'project-heading')
  const copy = element('div', 'copy')
  const name = project.name || project.repo || project.path
  copy.append(element('strong', '', name), element('p', '', project.path))
  row.title = [project.path, project.repo, project.description].filter(Boolean).join('\n')
  heading.append(element('span', 'avatar', name.slice(0, 1).toUpperCase()), copy)
  const badges = element('div', 'project-badges')
  badges.append(element('span', project.registered ? 'badge on' : 'badge', project.registered ? '已登记' : project.disabled ? '已注销' : '未登记'))
  const activeCI = !!project.ci, activeCD = !!project.cd
  const configuredCI = project.configuredCI ?? activeCI
  const configuredCD = project.configuredCD ?? activeCD
  badges.append(element('span', activeCI ? 'badge on' : 'badge', configuredCI ? activeCI ? 'CI 已接入' : 'CI 已暂停' : 'CI 未配置'))
  badges.append(element('span', activeCD ? 'badge on' : 'badge', configuredCD ? activeCD ? 'CD 已接入' : 'CD 已暂停' : 'CD 未配置'))
  const problem = project.error || project.deliveryError
  const status = element('small', 'project-status', problem || (project.deliveryEligible ? project.repo : '仅限本机登记'))
  const actions = element('div', 'project-actions')
  const button = (label, disabled, handler) => {
    const control = element('button', 'project-register', label)
    control.disabled = disabled || changing || !canEdit
    control.addEventListener('click', handler)
    actions.append(control)
  }
  if (project.registered) {
    button('编辑接入', !!project.error || !!project.deliveryError, () => openRegister(project))
    button('注销项目', !!project.error, () => unregisterProject(project))
  } else if (!project.error) {
    button(project.disabled ? '恢复登记' : '登记项目', false, () => openRegister(project))
  }
  row.append(heading, badges, status, actions)
  return row
}

function openRegister(project) {
  selectedProject = project
  byId('register-error').hidden = true
  byId('register-description').value = project.description || project.repo || project.name || project.path || ''
  byId('register-dialog').querySelector('h2').textContent = project.registered ? '编辑项目接入' : project.disabled ? '恢复项目登记' : '登记项目'
  byId('register-integration').value = project.deliveryEligible ? project.integration || 'none' : 'none'
  byId('register-check').value = ''
  byId('register-check-label').textContent = project.hasBoxci || project.configuredCI ? 'CI 检查阶段名' : 'CI 检查命令'
  byId('register-check').placeholder = project.hasBoxci || project.configuredCI ? '例如 test' : '例如 npm test'
  byId('register-publish').value = ''
  const select = byId('register-integration')
  for (const option of select.options) option.disabled = option.value !== 'none' && (!project.deliveryEligible || !!project.deliveryError)
  updateRegisterForm()
  byId('register-dialog').showModal()
}

function updateRegisterForm() {
  const integration = byId('register-integration').value
  const usesCI = integration === 'full' || integration === 'ci'
  const usesCD = integration === 'full' || integration === 'cd'
  const hasCI = selectedProject.checkStages?.length > 0
  const hasCD = selectedProject.configuredCD
  const hasBoxci = !selectedProject.configuredCI && selectedProject.hasBoxci
  const hasDelivery = !hasCD && selectedProject.hasDelivery
  byId('register-error').hidden = true
  byId('check-field').hidden = !usesCI || hasCI
  byId('publish-field').hidden = !usesCD || hasCD || hasDelivery
  byId('register-check').required = !byId('check-field').hidden
  byId('register-publish').required = !byId('publish-field').hidden
  byId('register-hint').textContent = [
    !selectedProject.deliveryEligible && '没有符合设置的 GitHub origin，只能本机登记',
    usesCI && hasBoxci && '将导入 .boxci.yml',
    usesCD && hasDelivery && '将导入 .bruma/delivery.yml',
    usesCI && hasCI && '保留检查阶段 ' + selectedProject.checkStages.join('、'),
    usesCI && selectedProject.configuredCI && !hasCI && '填写现有 CI 检查阶段名',
    usesCI && !hasCI && !hasBoxci && !selectedProject.configuredCI && '需要填写检查命令',
    usesCD && hasCD && '将保留 CD 配置',
    usesCD && '允许自动合并；已配置发布命令时也会发布',
    integration === 'cd' && '仅接入 CD 将跳过 Bruma CI',
    integration === 'full' && '自动合并还要求 CI 评估阶段与本机模型',
    (usesCI || usesCD) && !control?.enabled && '本机 CI/CD 总开关已关闭',
  ].filter(Boolean).join('。')
}

function unregisterProject(project) {
  if (!window.confirm('注销 ' + (project.name || project.path) + '？Worker 将停止该项目的后续 CI/CD。')) return
  void saveProject(project, 'unregister', project.description || project.repo || project.name || project.path, '', '')
}

async function saveProject(project, integration, description, check, publish) {
  if (changing || scanning) return
  changing = true
  byId('register-submit').disabled = true
  byId('register-cancel').disabled = true
  renderProjectList()
  try {
    const updated = await service('RegisterProject', project.path, description, integration, check, publish)
    Object.assign(project, updated)
    byId('register-dialog').close()
    void refresh()
  } catch (error) {
    if (integration === 'unregister') return showError(error)
    byId('register-error').textContent = error.message || String(error)
    byId('register-error').hidden = false
  } finally {
    changing = false
    byId('register-submit').disabled = false
    byId('register-cancel').disabled = false
    renderProjectList()
  }
}

let scanError = '', scanWarning = '', canEdit = false
async function refreshProjects() {
  if (changing || scanning) return
  scanning = true
  scanError = ''
  renderProjectList()
  try {
    const result = await service('ScanProjects')
    scanned = result?.projects || []
    scanWarning = result?.warning || ''
  }
  catch (error) { scanError = '扫描失败，请重试'; showError(error) }
  finally { scanning = false; renderProjectList() }
}

function renderProjectList() {
  const query = byId('project-filter').value.trim().toLowerCase()
  const results = scanned ?? projects
  const filtered = results.filter(project => [project.name, project.repo, project.path, project.description].some(value => value?.toLowerCase().includes(query)))
  byId('scan-projects').disabled = !canEdit || scanning || changing
  byId('cicd-toggle').disabled = changing || !!control?.error
  const summary = scanned ? '已扫描 ' + results.length + ' 个仓库' : 'Worker 发现 ' + results.length + ' 个项目'
  byId('scan-summary').textContent = scanning ? '正在扫描本机 Git 仓库…' : scanError || summary + (query ? '，匹配 ' + filtered.length + ' 个' : '') + (scanWarning ? '。' + scanWarning : '')
  list('projects-list', filtered.map(scannedProjectRow), query ? '没有匹配的项目' : '没有发现 Git 仓库')
}

function list(id, rows, empty) {
  byId(id).replaceChildren(...(rows.length ? rows : [element('p', 'empty', empty)]))
}

function render(data) {
  const { status, worker, detail, problem, cicd } = data
  const hub = data.mode === 'hub'
  const mode = hub ? '中台 Worker' : data.mode === 'standalone' ? '本机独立 Worker' : 'Mac Worker'
  projects = data.projects || []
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
  byId('scan-projects').hidden = hub
  byId('project-filter-row').hidden = hub
  byId('project-problems').replaceChildren(...(data.problems || []).map(item =>
    element('p', 'warning', [item.name || item.repo, item.error].filter(Boolean).join(' · '))))
  control = cicd
  if (control) control.evaluateConfigured = !!data.evaluateConfigured
  canEdit = !hub && !!control
  if (hub) list('projects-list', projects.map(project => projectRow(project, true)), message || '尚未发现项目')
  else renderProjectList()
  const toggle = byId('cicd-toggle')
  toggle.hidden = hub || !control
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
byId('scan-projects').addEventListener('click', refreshProjects)
byId('register-integration').addEventListener('change', updateRegisterForm)
byId('register-cancel').addEventListener('click', () => byId('register-dialog').close())
byId('register-dialog').addEventListener('cancel', event => { if (changing) event.preventDefault() })
byId('register-form').addEventListener('submit', event => {
  event.preventDefault()
  void saveProject(selectedProject, byId('register-integration').value, byId('register-description').value.trim(),
    byId('check-field').hidden ? '' : byId('register-check').value.trim(),
    byId('publish-field').hidden ? '' : byId('register-publish').value.trim())
})
byId('project-filter').addEventListener('input', renderProjectList)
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
byId('cicd-toggle').addEventListener('click', async () => {
  changing = true
  renderProjectList()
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
