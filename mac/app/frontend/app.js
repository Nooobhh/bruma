import { Call, Events } from '/wails/runtime.js'

const panel = new URLSearchParams(location.search).get('view') === 'panel'
const byId = id => document.getElementById(id)
const service = (method, ...args) => Call.ByName('bruma/internal/bruma.DashboardService.' + method, ...args)
byId(panel ? 'panel' : 'app').hidden = false

const labels = {
  queued: '排队中', running: '执行中', waiting: '等待响应', retry: '等待重试', paused: '已暂停',
  manual: '需人工处理', verify: '待核对', blocked: '受阻', failed: '失败', repair: '待修复',
  success: '已完成', cancelled: '已取消'
}
const attention = new Set(['paused', 'manual', 'verify', 'blocked', 'repair', 'failed'])
let settingsData, hasQueuedOrRunningTasks
const active = new Set(['queued', 'running', 'retry', 'waiting'])
const priority = task => attention.has(task.state) ? 0 : active.has(task.state) ? 1 : 2

function element(tag, className, text = '') {
  const node = document.createElement(tag)
  node.className = className
  node.textContent = text
  return node
}

const submitting = new Set()
function taskRow(task) {
  const canDecide = !panel && task.state === 'manual' && task.decision?.id
  const canRetry = !panel && task.kind === 'pr' && task.retryable
  const canBackfill = !panel && task.kind === 'publish' && task.state === 'verify' && task.backfill && control?.enabled
  const hasAction = canDecide || canRetry || canBackfill
  const row = element(task.url && !hasAction ? 'button' : 'article', 'row task' + (canDecide ? ' task-manual' : ''))
  const copy = element('div', 'copy')
  const name = task.kind === 'pr' ? 'PR #' + task.number : (task.number ? `PR #${task.number} · ` : '发布 · ') + task.merge.slice(0, 8)
  const heading = hasAction && task.url ? element('button', 'task-link', name) : element('strong', '', name)
  if (hasAction && task.url) heading.addEventListener('click', () => service('OpenPullRequest', task.url).catch(showError))
  copy.append(heading, element('p', '', task.repo))
  if (canDecide) {
    const detail = [task.decision.testId && '测试：' + task.decision.testId, task.decision.evidence].filter(Boolean).join(' · ')
    if (detail) copy.append(element('p', 'decision-evidence', detail))
  }
  row.title = [name, task.merge, task.reason].filter(Boolean).join('\n')
  row.append(copy)
  if (!panel) row.append(element('p', 'reason', task.reason))
  const badge = element('span', 'badge', labels[task.state] || task.state)
  if (attention.has(task.state)) badge.classList.add('warning')
  if (task.state === 'success') badge.classList.add('on')
  row.append(badge)
  if (canDecide) {
    const actions = element('div', 'decision-actions')
    const decide = async choice => {
      approve.disabled = reject.disabled = true
      try {
        await service('Decide', task.repo, task.key, task.decision.id, choice)
        void refresh()
      } catch (error) {
        approve.disabled = reject.disabled = false
        showError(error)
      }
    }
    const approve = element('button', 'decision-approve', '批准')
    const reject = element('button', 'decision-reject', '拒绝')
    approve.addEventListener('click', () => void decide('approve'))
    reject.addEventListener('click', () => void decide('reject'))
    actions.append(approve, reject)
    row.append(actions)
  } else if (canRetry || canBackfill) {
    const button = element('button', 'decision-approve', canBackfill ? '确认补发' : '重试')
    if (canBackfill) button.title = `跳过合并前检查，按已确认配置补发 ${task.repo}@${task.merge}`
    button.disabled = submitting.has(task.key)
    button.addEventListener('click', async () => {
      if (submitting.has(task.key)) return
      submitting.add(task.key)
      button.disabled = true
      try {
        if (canBackfill) await service('ConfirmBackfill', task.repo, task.key, task.backfill)
        else await service('RetryTask', task.repo, task.key)
      } catch (error) {
        button.disabled = false
        showError(error)
      } finally {
        submitting.delete(task.key)
        void refresh()
      }
    })
    row.append(button)
  } else if (task.url) {
    row.addEventListener('click', () => service('OpenPullRequest', task.url).catch(showError))
  }
  return row
}

function projectRow(project) {
  const row = element('article', 'row project')
  const name = project.name || project.repo || project.path
  const copy = element('div', 'copy')
  copy.append(element('strong', '', name), element('p', '', project.description || project.repo || project.name || project.path))
  row.title = [project.path, project.repo, project.description].filter(Boolean).join('\n')
  row.append(element('span', 'avatar', name.slice(0, 1).toUpperCase()), copy)
  if (project.defaultBranch) row.append(element('p', 'branch', project.defaultBranch))
  const waiting = ['draft', 'pending-confirm'].includes(project.configState)
  const capabilities = waiting ? {} : { CI: project.ci, CD: project.cd }
  for (const [label, enabled] of Object.entries(capabilities)) {
    const badge = element('span', enabled ? 'badge on' : 'badge', label)
    badge.title = label + (enabled ? ' 已配置' : ' 未启用')
    row.append(badge)
  }
  row.append(element('small', '', waiting ? (project.configState === 'draft' ? '配置待补全' : '待确认启用') : project.registered ? '已登记' : project.disabled ? '已注销' : '未登记'))
  return row
}

let selectedProject, control
let changing = false
let projects = []
let canEdit = false

function configSummary(summary) {
  const checks = summary.checkStages.map((name, i) => `${name}：${summary.checkCommands[i]}`).join('；')
  return [
    checks && `检查 ${checks}`,
    summary.evaluateStage && `评估 ${summary.evaluateStage}：${summary.evaluateCommand} · 目录 ${summary.evaluateDir} · JUnit ${summary.evaluateJunit}`,
    `核心路径：${summary.criticalPaths.join('、') || '未指定'}`,
    summary.confirmPaths?.length && `高风险路径：${summary.confirmPaths.join('、')}`,
    `合并：${summary.merge || '关闭'} · 发布：${summary.publish || '关闭'}`,
  ].filter(Boolean).join('\n')
}

async function projectAction(method, ...args) {
  try { return await service(method, ...args, false) }
  catch (error) {
    const message = error.message || String(error)
    if (!message.includes('--confirm-external-owner')) throw error
    if (!window.confirm(message.split('确认后请加')[0] + '确认继续？')) return
    return service(method, ...args, true)
  }
}

async function confirmProject(project) {
  if (changing || !canEdit) return
  changing = true
  renderProjectList()
  try {
    Object.assign(project, await projectAction('ConfirmProject', project.path, project.revision, project.repo))
  } catch (error) { showError(error) }
  finally {
    changing = false
    renderProjectList()
    void refresh()
  }
}

function projectManagementRow(project) {
  const row = element('article', 'row scanned-project')
  const heading = element('div', 'project-heading')
  const copy = element('div', 'copy')
  const name = project.name || project.repo || project.path
  copy.append(element('strong', '', name), element('p', '', project.path))
  row.title = [project.path, project.repo, project.description].filter(Boolean).join('\n')
  heading.append(element('span', 'avatar', name.slice(0, 1).toUpperCase()), copy)
  const badges = element('div', 'project-badges')
  badges.append(element('span', project.registered ? 'badge on' : 'badge', project.registered ? '已登记' : '已注销'))
  const draft = project.configState === 'draft', pending = project.configState === 'pending-confirm'
  const activeCI = !pending && !!project.ci, activeCD = !pending && !!project.cd
  const configuredCI = project.configuredCI ?? activeCI
  const configuredCD = project.configuredCD ?? activeCD
  badges.append(element('span', activeCI ? 'badge on' : 'badge', configuredCI ? activeCI ? 'CI 已接入' : 'CI 已暂停' : 'CI 未配置'))
  badges.append(element('span', activeCD ? 'badge on' : 'badge', configuredCD ? activeCD ? 'CD 已接入' : 'CD 已暂停' : 'CD 未配置'))
  const status = element('small', 'project-status', project.error || project.deliveryError || project.repo ? (project.deliveryEligible ? project.repo : 'origin 不是 GitHub 仓库，仅限本机登记') : '无 GitHub origin，仅限本机登记')
  const actions = element('div', 'project-actions')
  const edit = element('button', 'project-register', project.registered ? '编辑接入' : '恢复登记')
  edit.disabled = !!project.error || !!project.deliveryError || changing || !canEdit
  edit.addEventListener('click', () => openRegister(project))
  if (!draft && !pending) actions.append(edit)
  if (draft || pending) {
    edit.remove()
    badges.replaceChildren(element('span', 'badge config-warning', draft ? '配置待补全' : '待确认启用'),
      element('span', 'badge', project.intendedIntegration.toUpperCase()))
    if (draft) {
      const prompt = `请只修改 ${project.path} 下被 Git 忽略的 .bruma/project.yml，按 ${project.intendedIntegration} 档位和现有源码补齐 lanes.critical、ci.stages、ci.evaluate 与所需 cd。无测试先做编译或语法检查。移除 status: draft，本机验通检查和 JUnit 输出后把摘要交给我确认，不要自行启用或提交配置。`
      const button = element('button', 'project-register', '复制给 Coding Agent')
      button.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(prompt); button.textContent = '已复制' }
        catch { showError(new Error('复制失败，请手动选择提示文字')) }
      })
      actions.append(button)
      row.append(element('div', 'config-summary', prompt))
    } else if (project.pendingSummary) {
      const button = element('button', 'project-register confirm-project', '确认启用')
      button.disabled = changing || !canEdit
      button.addEventListener('click', () => void confirmProject(project))
      actions.append(button)
      row.append(element('div', 'config-summary', configSummary(project.pendingSummary)))
    }
  }
  if (project.registered) {
    const unregister = element('button', 'project-register', '注销项目')
    unregister.disabled = !!project.error || changing || !canEdit
    unregister.addEventListener('click', () => unregisterProject(project))
    actions.append(unregister)
  }
  row.prepend(heading, badges, status, actions)
  return row
}

async function registerNewProject() {
  if (changing || !canEdit) return
  try {
    const path = await service('SelectProjectDirectory')
    if (!path) return
    const project = await service('InspectProject', path)
    if (project.registered) return showError(new Error('这个项目已经登记'))
    openRegister(project)
  } catch (error) { showError(error) }
}

function openRegister(project) {
  selectedProject = project
  byId('register-error').hidden = true
  byId('register-description').value = project.description || project.repo || project.name || project.path || ''
  byId('register-dialog').querySelector('h2').textContent = project.registered ? '编辑项目接入' : project.disabled ? '恢复项目登记' : '登记项目'
  byId('register-integration').value = project.deliveryEligible ? project.intendedIntegration || project.integration || 'none' : 'none'
  byId('register-check').value = ''
  byId('register-check-label').textContent = project.configuredCI ? 'CI 检查阶段名' : 'CI 检查命令'
  byId('register-check').placeholder = project.configuredCI ? '例如 test' : '例如 npm test'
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
  const draft = usesCI && !selectedProject.configuredEvaluate
  byId('draft-hint').hidden = !draft
  byId('register-submit').textContent = draft ? '保存为骨架待补全' : '保存'
  byId('register-error').hidden = true
  byId('check-field').hidden = draft || !usesCI || hasCI
  byId('publish-field').hidden = draft || !usesCD || hasCD
  byId('register-check').required = !byId('check-field').hidden
  byId('register-publish').required = !byId('publish-field').hidden
  byId('register-hint').textContent = draft ? '' : [
    !selectedProject.repo && '当前是纯本地仓库，未配置 GitHub origin；可登记，但不能启用 PR 型 CI/CD',
    usesCI && hasCI && '保留检查阶段 ' + selectedProject.checkStages.join('、'),
    usesCI && selectedProject.configuredCI && !hasCI && '填写现有 CI 检查阶段名',
    usesCI && '启用 CI 要求项目配置包含评估阶段（ci.evaluate）与本机评估模型',
    usesCD && hasCD && '将保留 CD 配置',
    usesCD && '允许自动合并；已配置发布命令时也会发布',
    integration === 'cd' && '仅接入 CD 将跳过 Bruma CI',
    (usesCI || usesCD) && !control?.enabled && '本机 CI/CD 总开关已关闭',
  ].filter(Boolean).join('。')
}

function unregisterProject(project) {
  if (!window.confirm('注销 ' + (project.name || project.path) + '？Worker 将停止该项目的后续 CI/CD。')) return
  void saveProject(project, 'unregister', project.description || project.repo || project.name || project.path, '', '')
}

async function saveProject(project, integration, description, check, publish) {
  if (changing) return
  changing = true
  byId('register-submit').disabled = true
  byId('register-cancel').disabled = true
  renderProjectList()
  try {
    const draft = integration !== 'unregister' && !byId('draft-hint').hidden
    const updated = await projectAction('RegisterProject', project.path, description, integration, check, publish, draft)
    if (!updated) return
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

function renderProjectList() {
  const query = byId('project-filter').value.trim().toLowerCase()
  const filtered = projects.filter(project => project.registered || project.disabled).filter(project => [project.name, project.repo, project.path, project.description].some(value => value?.toLowerCase().includes(query)))
  byId('register-new-project').disabled = !canEdit || changing
  byId('cicd-toggle').disabled = changing || !!control?.error
  list('projects-list', filtered.map(projectManagementRow), query ? '没有匹配的已登记项目' : '还没有登记项目，点击“登记新项目”选择目录。')
}

function list(id, rows, empty) {
  byId(id).replaceChildren(...(rows.length ? rows : [element('p', 'empty', empty)]))
}

function settingsInput() {
  const name = byId('setting-model-name').value.trim()
  const current = settingsData?.evaluate?.[0]
  return {
    worker: byId('setting-worker').value.trim(), host: byId('setting-host').value.trim(),
    workRoot: byId('setting-work-root').value.trim(), projectsRoot: byId('setting-projects-root').value.trim(),
    modelBaseURL: byId('setting-model-url').value.trim(),
    evaluate: name ? [{ env: current?.env || 'EVAL_MODEL_KEY', model: name, ...(current?.reasoning ? { reasoning: true } : {}) }] : [],
    cicdEnabled: byId('setting-cicd-enabled').checked,
  }
}

function settingsDirty() {
  return settingsData && JSON.stringify(settingsInput()) !== JSON.stringify({
    worker: settingsData.worker, host: settingsData.host,
    workRoot: settingsData.workRoot, projectsRoot: settingsData.projectsRoot,
    modelBaseURL: settingsData.modelBaseURL || '',
    evaluate: settingsData.evaluate || [], cicdEnabled: !!settingsData.cicdEnabled,
  })
}

function renderSettings(data) {
  settingsData = data
  for (const [id, value] of [['setting-worker', data.worker], ['setting-host', data.host],
    ['setting-work-root', data.workRoot], ['setting-projects-root', data.projectsRoot], ['setting-model-url', data.modelBaseURL],
    ['setting-model-name', data.evaluate?.[0]?.model], ['setting-model-key', '']]) byId(id).value = value || ''
  byId('model-secret-status').textContent = data.evaluate?.[0]?.env && data.secrets?.models?.[data.evaluate[0].env] ? 'API Key 已配置' : 'API Key 未配置'
  byId('setting-cicd-enabled').checked = !!data.cicdEnabled
  byId('settings-restart').hidden = !data.needsRestart
}

async function refreshSettings() {
  if (settingsDirty()) return
  try { renderSettings(await service('GetSettings')) } catch (error) { showError(error) }
}

function render(data) {
  const { status, worker, detail, problem, cicd } = data
  control = cicd
  projects = (data.projects || []).filter(project => project.registered || project.disabled)
  const tasks = (data.tasks || []).sort((a, b) => priority(a) - priority(b))
  hasQueuedOrRunningTasks = tasks.some(task => task.state === 'queued' || task.state === 'running')
  const visibleProjects = projects
  const registered = visibleProjects.filter(project => project.registered).length
  const unavailable = status.level === 0
  const message = problem || (unavailable ? status.text : '')
  const count = number => message ? '—' : number
  const busy = count(tasks.filter(task => active.has(task.state)).length)
  const pending = count(tasks.filter(task => attention.has(task.state)).length)
  document.body.dataset.level = status.level
  if (panel) {
    byId('panel-status').textContent = status.text
    byId('panel-detail').textContent = problem || detail
    byId('panel-projects').textContent = count(projects.length)
    byId('panel-active').textContent = busy
    byId('panel-attention').textContent = pending
    byId('panel-count').textContent = tasks.length || ''
    list('panel-tasks', tasks.slice(0, 4).map(taskRow), message || '当前没有交付任务')
    return
  }
  byId('worker-name').textContent = worker || 'Mac Worker'
  byId('status').textContent = status.text
  byId('detail').textContent = detail
  byId('problem').hidden = !message
  byId('problem').textContent = message
  byId('updated').textContent = new Date().toLocaleTimeString('zh-CN') + ' 更新'
  byId('project-count').textContent = byId('projects-total').textContent = count(visibleProjects.length)
  byId('task-count').textContent = count(tasks.length)
  byId('active').textContent = busy
  byId('attention').textContent = pending
  byId('registered').textContent = message ? '' : registered + ' 个已登记'
  byId('project-summary').textContent = message ? '项目登记' : '已登记 ' + registered + ' 个项目'
  list('overview-tasks', tasks.slice(0, 4).map(taskRow), message || '当前没有交付任务')
  list('deliveries-list', tasks.map(taskRow), message || '当前没有交付任务')
  list('overview-projects', visibleProjects.slice(0, 4).map(projectRow), message || '尚未发现项目')
  byId('project-problems').replaceChildren(...(data.problems || []).map(item =>
    element('p', 'warning', [item.name || item.repo, item.error].filter(Boolean).join(' · '))))
  canEdit = !!control
  renderProjectList()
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
function showToast(message) { showError({ message }) }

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
byId('register-new-project').addEventListener('click', () => void registerNewProject())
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
    byId('page-title').textContent = { overview: '概览', projects: '项目', deliveries: '交付', settings: '设置' }[route]
    if (route === 'settings') void refreshSettings()
    document.querySelector('.scroll').scrollTop = 0
  })
}
byId('settings-refresh').addEventListener('click', refreshSettings)
byId('restart-app').addEventListener('click', async event => {
  const button = event.currentTarget
  if (hasQueuedOrRunningTasks && !window.confirm('有任务正在排队或执行，重启可能中断任务。仍要立即重启吗？')) return
  button.disabled = true
  try {
    await service('RestartApp')
    showError({ message: '正在重启 Bruma.app…' })
  } catch (error) {
    button.disabled = false
    showError(error)
  }
})
byId('settings-form').addEventListener('submit', async event => {
  event.preventDefault()
  try {
    const saved = await service('SaveSettings', settingsInput())
    renderSettings(saved)
    showToast(saved.needsRestart ? '设置已保存，重启后生效' : '设置已保存并立即生效')
  } catch (error) { showError(error) }
})
byId('save-model-api-key').addEventListener('click', async () => {
  const value = byId('setting-model-key').value
  if (!value) return showError(new Error('请输入评估模型 API Key'))
  try {
    const input = settingsInput()
    if (!input.evaluate.length) throw new Error('请先填写模型名称')
    const saved = await service('SaveSettings', input)
    const account = saved.evaluate[0].env
    await service('SetSecret', account, value)
    byId('setting-model-key').value = ''
    const current = await service('GetSettings')
    renderSettings(current)
    showToast(current.needsRestart ? '评估模型 API Key 已保存' : '评估模型 API Key 已保存并立即生效')
  } catch (error) { showError(error) }
})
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
