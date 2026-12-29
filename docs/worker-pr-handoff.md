# 独立 Worker：从登记到交付

这是当前 Bruma Worker 的工作约定和后续实现方案。中台模式、远端派工和同步暂缓重构，不是独立 Worker 的依赖，也不作为连接失败后的回退路径。

## 当前能力

- Bruma.app 在 macOS 菜单栏常驻并守护本机 Worker；Worker 可独立运行，不需要中台、SSH 通道或 Alma。
- 在 Bruma.app 的项目页登记本地 Git 项目，创建被 Git 忽略的 `.bruma/project.yml`；配置保存在项目本地，模型密钥保存在 `~/.local/share/bruma/secrets.json`（权限 `0600`）。
- 项目配置可分别开启 CI、CD，Worker 另有本机 CI/CD 总开关。只有登记、项目开启 CI 或 CD、总开关开启三个条件同时满足时，项目才进入自动交付调度。
- Worker 定期发现项目和 PR，按项目配置运行本机检查、模型评估、合并和发布；关闭总开关或注销项目不会删除项目文件。
- 独立评估只使用一个模型。模型根据 PR 上下文生成行为测试，Worker 在基线和候选合并结果上运行测试并依据证据决定是否继续；没有 Codex PR 审查、Critic 或评估模型回退链。
- Bruma.app 展示 Worker 在线状态、项目、CI/CD 开关、任务和错误；`bruma health`、`bruma project list`、`bruma worker cicd status` 可从命令行查看同一状态。

## 目标交接流程

```text
Agent 编写代码 → 分支提交并推送 → Agent 创建或复用 PR
    → Hook 拦截 Agent 的合并/直推默认分支
    → Agent 执行 bruma ship <owner/repo#PR>
    → Worker 重新检查准入、评估 PR、执行 CI/CD
    → 通过后按项目配置合并和发布；失败则停在 PR 等待修改或人工处理
```

Agent 可以正常提交、推送和创建 PR。Hook 不拦截普通提交，也不要求通过“尝试合并”来创建 PR。Hook 后续单独接入，当前不假设本机 Agent 已安装 Bruma Hook。

## 准入和安全边界

- 项目必须由 Bruma.app 登记，且 `.bruma/` 整个目录必须被 Git 忽略；已有被 Git 跟踪的旧配置必须人工核对后迁移。
- Git ignore 只阻止 Git 跟踪，不提供同一 macOS 用户下的进程访问隔离；`.bruma/` 不放密钥，应用只把密钥写入本机密钥文件。
- Worker 和 CLI 在真正执行交付时都要重新核验登记、项目配置、仓库身份、PR 状态和总开关，不能只信 Hook 的判断。
- 未登记、仅登记、项目未开启 CI/CD、总开关关闭或 Worker 尚未支持的交付，不自动接管。过渡期若仍需旧交付，PR 停在远端，由 haze 手动合并。

## 后续实现顺序

1. 完成 Hook：允许提交、推送分支和创建 PR；拦截 PR 合并及直推默认分支，并提示复用 PR 后交给 Worker。
2. 完成已有 PR 的 Worker 交接：`bruma ship <owner/repo#PR>` 只接受已有 PR，使用统一准入检查进入 Worker 队列。
3. 补齐 Hook、CLI 和 Worker 的临时 GitHub 测试，覆盖未登记、CI-only、CD-only、双开、总开关关闭、合并拦截和评估失败。
4. 清理独立路径仍会加载的旧 Hub 依赖；中台功能之后另开方案和重构，不在本阶段混入。

## 验证边界

测试使用临时仓库和模拟 GitHub，不连接真实中台、不创建真实合并、不调用真实模型。当前 Worker 的 Go 设置测试通过；部分 Node 独立入口测试还需要修复测试夹具的 `yaml` 依赖隔离后再宣称全套通过。
