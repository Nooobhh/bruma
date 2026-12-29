import { Call } from '/wails/runtime.js'
const byId = id => document.getElementById(id)
const service = (method, ...args) => { (window.calls ??= []).push([method,args]); return Call.ByName('bruma/internal/bruma.DashboardService.' + method, ...args) }
byId('settings').hidden = false
let settingsData = { mode: 'standalone', worker: 'w', host: 'h', evaluate: [{ env: 'KEY', model: 'old' }], secrets: { models: { KEY: true } } }
let hasQueuedOrRunningTasks = false, errorTimer
window.setTasks = tasks => { hasQueuedOrRunningTasks = tasks.some(task => task.state === 'queued' || task.state === 'running') }
function showError(error) {
  byId('error').textContent = error.message || String(error)
  byId('error').hidden = false
  clearTimeout(errorTimer)
  errorTimer = setTimeout(() => { byId('error').hidden = true }, 6000)
}
const showToast = message => showError({ message })
function settingsInput() {
  const name = byId('setting-model-name').value.trim(), current = settingsData?.evaluate?.[0]
  return { mode: byId('setting-mode').value, worker: byId('setting-worker').value.trim(), host: byId('setting-host').value.trim(),
    hub: byId('setting-hub').value.trim(), tunnel: null, workRoot: byId('setting-work-root').value.trim(), projectsRoot: byId('setting-projects-root').value.trim(),
    owners: [], exclude: [], production: [], confirmPaths: [], modelBaseURL: byId('setting-model-url').value.trim(),
    evaluate: name ? [{ env: current?.env || 'EVAL_MODEL_KEY', model: name }] : [], evaluationBox: 'worker', cicdEnabled: byId('setting-cicd-enabled').checked }
}
function renderSettings(data) {
  settingsData = data
  byId('setting-mode').value = data.mode
  byId('setting-worker').value = data.worker
  byId('setting-host').value = data.host
  byId('setting-model-name').value = data.evaluate?.[0]?.model || ''
  byId('setting-model-url').value = data.modelBaseURL || ''
  byId('setting-model-key').value = ''
  byId('setting-cicd-enabled').checked = !!data.cicdEnabled
  byId('model-secret-status').textContent = data.evaluate?.[0]?.env && data.secrets?.models?.[data.evaluate[0].env] ? 'API Key 已配置' : 'API Key 未配置'
  byId('secret-status').textContent = data.secrets?.jevApiKey ? '评估网关 API Key：已配置' : '评估网关 API Key：未配置'
  byId('settings-restart').hidden = !data.needsRestart
}
byId('restart-app').addEventListener('click', async event => {
  const button = event.currentTarget
  if (hasQueuedOrRunningTasks && !window.confirm('有任务正在排队或执行，重启可能中断任务。仍要立即重启吗？')) return
  button.disabled = true
  try { await service('RestartApp'); showToast('正在重启 Bruma.app…') }
  catch (error) { button.disabled = false; showError(error) }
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
    const saved = await service('SaveSettings', input), account = saved.evaluate[0].env
    await service('SetSecret', account, value)
    byId('setting-model-key').value = ''
    const current = await service('GetSettings')
    renderSettings(current)
    showToast(current.needsRestart ? '评估模型 API Key 已保存' : '评估模型 API Key 已保存并立即生效')
  } catch (error) { showError(error) }
})
window.addEventListener('DOMContentLoaded', () => { renderSettings(settingsData); window.uiReady = true })
