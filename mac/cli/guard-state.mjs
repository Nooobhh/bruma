// 安装的 hook 只有 Node 内置依赖。这里在发布目录读取同一份准入结果，不依赖 Worker 在线，也不把命令和环境变量传给 hook。
import { homedir } from 'node:os'
import { readExecutor, settingsFile, workerMode } from '../hooks/settings.mjs'
import { cicd, configHint, discoverLocal } from '../executor/local-projects.mjs'

const settings = readExecutor()
if (workerMode(settings) !== 'standalone') process.exit(1)
const { projects } = await discoverLocal(settings, { stages: true })
const { enabled } = cicd(settingsFile(homedir()))
console.log(JSON.stringify(projects.filter(p => p.registered).map(project => {
  const { path, repo, ci, cd, deliveryEligible, stages, local, box, configState, intendedIntegration } = project
  const hint = enabled && deliveryEligible ? configHint(project) : undefined
  return { path, repo: repo ?? null, registered: true, ci: enabled && ci, cd: enabled && cd,
    delivery: enabled && deliveryEligible && (ci || cd), configState, intendedIntegration, hint, stages, local, box }
})))
