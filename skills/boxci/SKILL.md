---
name: boxci
description: >-
  要跑整个测试套件、编译发版用的二进制、
  判断一次测试或编译该在本机还是 InstaBox 上跑、或给一个项目接入这套流程时使用。触发词：boxci、全量测试、跑测试、编译、构建、打包、放到 instabox 上跑、接入 boxci。
  不要用于：只测刚改的一两个包（本机直接跑更快）；macOS 应用打包（只能在 Mac 上）；部署上线（boxci 不负责）；
  工作侧项目（代码不上 InstaBox）。
---

# boxci

`boxci` 是一条命令：在本机临时目录或指定的 InstaBox 机器上运行当前项目**已提交**的代码，按 `.bruma/project.yml` 的 `ci.stages` 执行；兼容配置中的顶层 `stages`。worktree 未带本机配置时可用 `boxci run --config <主仓>/.bruma/project.yml <阶段>`。是否启用 Bruma 自动交付与 boxci 配置彼此独立，`project.yml` 可以只登记项目和测试阶段。

## 跑之前先评估：本机还是 InstaBox

要跑全量测试或编译时，**先评估，再动手**，不要先在本机跑一遍试试。按顺序看，第一条符合的就定：

1. **工作侧项目**（设置里 `exclude` 排除的目录，比如公司的代码）：只在本机跑，代码不上 InstaBox。只有用户明确特批的项目可用 boxci，只传开源代码和补丁；有配置不代表获批。
2. **`.bruma/project.yml` 写了 `ci.stages` 或兼容的顶层 `stages`**：用 boxci。
3. **macOS 应用打包**：只能在本机。
4. **符合下面任意一条，第一次就放 InstaBox**（没有配置就先在 `.bruma/project.yml` 配置 `ci.stages` 和 `ci.box`，本机配置不提交）：
   - 项目的 CLAUDE.md 或 README 写了限内存的前缀，或提到本机内存不够。
   - 要出给服务器用的产物，比如 linux 二进制、要上线的前端包。
   - 预计耗时超过 3 分钟，或预计内存峰值超过 2 GB。本机只有 8 GB。
5. **其余**：本机跑，不建配置。没有编译步骤、也没有成套测试的项目属于这一类。

怎么估耗时和内存，不靠运行，靠这些能直接看到的东西：

- **以往记录**：`boxci status`、`~/.cache/boxci/<项目>/` 下的 `result.json`，或项目文档里写过的耗时。
- **有没有整仓编译**：Go、Rust、C/C++、Java 这类编译型语言的整仓编译和全量测试，通常超线。参照：一个中型 Go 后端的全量单元测试在 4 核 8 GB 的机器上冷跑约 7 分钟。
- **规模**：测试文件和源码的数量、依赖的体量、是不是带类型检查的大型前端生产构建、要不要构建 Docker 镜像。

**项目已有 GitHub workflow 不改变上面的判断。** GitHub 的机器不稳定，私有仓库还有用量限制，符合第 4 条的照样接入；接入后 workflow 里重复的测试和构建步骤可以删掉。只有 InstaBox 做不了的留在原处：macOS 和 Windows 安装包的打包、要用到只存在 GitHub 上的签名密钥的发布步骤。

拿不准时：有编译步骤的放 InstaBox，没有的放本机。评估完用一句话告诉用户结论和依据，比如“整仓 Go 编译，预计超过 3 分钟，放 InstaBox”。

如果判断为本机跑，结果跑了 3 分钟还没完或内存明显吃紧：停掉，改放 InstaBox，并把配置建上，下次就不用再判断。

这台 Mac 上的 Claude Code、Codex、Alma 挂着 bruma 的执行点拦截：指定远端机器的项目里直接跑未列入 `local` 的全量测试或构建、任何项目里 Go/Rust 整仓编译和镜像构建，会被拦下并提示改用 `boxci run`。照提示做，不要换个写法绕过去。

## 用法

在项目目录里运行：

```bash
boxci run test          # 跑 test 阶段
boxci run test build    # 依次跑两个阶段，一步失败就停
boxci status            # 这个项目最近一次的结果
```

- **默认在本机临时目录跑。** 省略 `ci.box` 或写 `worker`、`local` 都在当前 Worker 本机跑全部阶段。临时目录不是沙箱，只跑可信代码。
- **远端要指定机器。** 写 `ci.box: 4c8g`（换成实际机器名），可再配 `ci.local: [test]` 让轻阶段留在本机。`test` 单跑在本机，`build` 或 `test build` 整轮上机器。兼容顶层 `stages` 时，`box` 和 `local` 也写在顶层。
- **命令行优先。** `--box <机器名>` 强制整轮远端，忽略 `local`；`--box worker`、`--box local` 强制本机。`BOXCI_BOX` 不再决定机器。Go、Rust 整仓编译和镜像构建应显式指定远端。
- **先提交再跑。** 送上去的是 `HEAD`，没提交的改动不会带上去；工作区不干净时它会提醒一句。
- **耗时长。** 首次或依赖有变时可能十分钟以上，用后台方式运行，不要设很短的超时。
- **一次只跑一轮。** 同一台机器上已有一轮在跑时，新的一轮会排队等。
- 默认只显示每一步的开始和结果；失败时会打出日志最后 40 行。要看全部输出加 `--verbose`，或读结果里给出的日志文件。

## 读结果

| 退出码 | 含义 | 你该做什么 |
|---|---|---|
| 0 | 全部通过 | 产物在输出里列出的路径下，校验值已核对过 |
| 1 | 有步骤失败 | 读日志，改代码，提交，再跑一次 |
| 2 | 用法或配置有误 | 按提示改命令或 `stages` |
| 75 | 机器暂时不可用（冷却中、没有名额等） | 把原话告诉用户，不要循环重试 |

结果和产物在 `~/.cache/boxci/<项目>/<提交>/`：`result.json`（每一步的状态和耗时）、`run.log`（完整日志）、产物文件。
产物不要复制进仓库。

## 给一个项目接入

boxci 只读取 `.bruma/project.yml`；只用 boxci、不启用自动交付时，设 `integration: none`，不用运行 `bruma init`。本机配置不进 Git。命令从该项目 CLAUDE.md 的“关键命令”里照抄，去掉为本机限内存加的前缀。归 boxci 管的几项是这样写的，本机登记和交付见 bruma 的 docs/operations.md：

```yaml
description: 示例项目
integration: none
ci:
  box: 4c8g               # 换成实际机器名；省略时默认在本机执行
  env:                    # 可选：给每一步用的变量
    PNPM: npx -y pnpm@10.34.3
  stages:
    test:
      - cd backend && go test -tags=unit ./...
    build:
      - cd frontend && $PNPM install --frozen-lockfile && $PNPM exec vite build
      - cd backend && go build -o "$OUT/app" ./cmd/server
```

- 每一步都在源码根目录里执行，用 `bash -eo pipefail`。
- boxci 提供这些变量：`$SRC` 源码目录、`$OUT` 产物目录、`$COMMIT` 短提交号、`$VERSION`（`git describe --tags --always`）、`$CI=1`。
- 要拿回本机的文件写到 `$OUT` 的顶层；子目录不会被拉回，需要的话先打成一个包。
- **工具版本要钉死。** 机器上自带的工具版本可能和本机不同，用到的就在命令里写明版本，像上面的 pnpm。
- 可选的 `name`（顶层项目名，默认是仓库目录名）。

接入后把项目 CLAUDE.md 里的全量测试、编译命令改成指向 `boxci run <阶段>`。

### 常用写法

**在线上同款的容器里跑测试。** 机器自带的运行时版本和线上不一样时，比逐个钉版本更可靠。用宿主用户身份运行，免得在源码目录留下 root 的文件；依赖缓存挂在宿主目录，下一轮复用：

```yaml
- mkdir -p "$HOME/.npm"
- >-
  docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -e npm_config_cache=/npm
  -v "$HOME/.npm:/npm" -v "$SRC:/src" -w /src node:24-alpine
  sh -c 'npm ci --no-audit --no-fund && npm test'
```

**镜像要上线，就把它当产物带回来，不要到服务器上重新构建。** 构建完把镜像存成文件并记下编号；上线时在服务器上 `docker load`，读出的编号和记下的相等才启动。标签用版本号或提交号，不用 `local`、`latest` 这类会被覆盖的名字：

```yaml
- docker build -t myapp:$COMMIT .
- docker save myapp:$COMMIT | gzip > "$OUT/myapp.tar.gz"
- docker image inspect -f '{{.Id}}' myapp:$COMMIT > "$OUT/myapp.id"
```

**大文件先压缩再放进 `$OUT`。** 从机器拉回本机的速度不稳定，Go 这类静态二进制压缩后只有原来的三分之一左右。

## 限制

- 机器上每个项目的源码目录每轮都会清空重建，依赖缓存靠各工具自己的全局缓存。
- 机器的数据盘只有 20G。每轮开跑前剩余不到 4G 就自动腾地方，清到够为止：先清别的项目的产物，再清这个项目用不上的缓存（比如 Node 项目先清 Go 的），再清别的项目的源码和依赖，最后才清这个项目用得上的缓存；同一档先清最大的。某一步失败时磁盘快满了，会腾完地方再跑一次。清了什么会打在输出里（“磁盘只剩 … 清掉 …”），所以偶尔一轮特别慢是缓存被清了，不是出错。
- 不传密钥。需要凭据的步骤（部署、推镜像）不要写进 `stages`。
- 机器是免费档：连续运行有时长上限，之后有冷却时间，密集跑会撞上。
