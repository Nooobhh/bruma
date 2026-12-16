#!/usr/bin/env bash
# bruma 的发布：交付合并后由 Mac 执行方在合并后的代码里跑（拿得到 BRUMA_COMMIT）；执行方坏了时也可以手动跑：
#   git checkout <好的提交> && BRUMA_COMMIT=$(git rev-parse HEAD) ./scripts/deploy.sh
# 中台、收件服务放哪台写在本机的 ~/.config/bruma/deploy.env（写法见 docs/operations.md 的“部署”）；没有它不发，不按默认猜。
# 依次：收件服务、中台（起不来就换回上一版、到此为止）→ Mac 发布目录、命令和技能的软链、hook → 最后换执行方（Bruma.app）。
# 服务器上的服务只在它用到的代码变了才重启：没变的照样同步代码、换 VERSION（/health 每次现读它）、核对版本。Mac 每次都发。
# 执行方放最后：它正在跑这次交付，在进程里换代码、手上的活接着跑完；交付靠中台 /health 里两边的版本核对上线（bruma health）。
set -euo pipefail

commit=${BRUMA_COMMIT:-$(git rev-parse HEAD)}
roles=$HOME/.config/bruma/deploy.env
[ -f "$roles" ] || { echo "[deploy] 没有 $roles：先写好中台、收件服务放哪台再发（写法见 docs/operations.md 的“部署”）" >&2; exit 1; }
. "$roles"
hub_host=${BRUMA_HUB:?deploy.env 要写 BRUMA_HUB：中台放哪台（ssh 主机名）}
hub_dir=${BRUMA_HUB_DIR:-bruma-hub}               # 那台上的目录，相对的在家目录下
hub_prev=${BRUMA_HUB_PREV:-$hub_dir.prev}         # 留着上一版用来换回
inbox_host=${BRUMA_INBOX:?deploy.env 要写 BRUMA_INBOX：收件服务放哪台（ssh 主机名），不装写 none}
inbox_dir=${BRUMA_INBOX_DIR:-bruma-inbox}
inbox_prev=${BRUMA_INBOX_PREV:-$inbox_dir.prev}
# 两个角色放同一台时各用各的目录和上一版：共用的话 VERSION 也共用，先发的收件服务换了版本号，中台就当自己已是新版、不重启了
if [ "$hub_host" = "$inbox_host" ]; then
  for a in "$hub_dir" "$hub_prev"; do for b in "$inbox_dir" "$inbox_prev"; do
    [ "$a" != "$b" ] || { echo "[deploy] 中台和收件服务都在 $hub_host 上，不能共用 $a：deploy.env 里给两个角色各写各的目录和上一版" >&2; exit 1; }
  done; done
fi
share=${BRUMA_SHARE:-$HOME/.local/share/bruma}
release=$share/release
dev=${BRUMA_DEV:-$HOME/Project/bruma}              # 以前命令和技能软链到这里，发布时改指发布目录
excludes=(--exclude .git --exclude node_modules --exclude .runtime --exclude .codegraph --exclude docs/specs --exclude VERSION)
lock_mark=node_modules/.bruma-lock                       # 装依赖时用的 package-lock 的副本，没变就不重装

say() { echo "[deploy] $*"; }
# 依赖只装运行要的；package-lock 没变就跳过。
install_deps() { cmp -s package-lock.json "$lock_mark" 2>/dev/null || { npm ci --omit=dev --no-audit --no-fund && cp package-lock.json "$lock_mark"; }; }

say "发布 ${commit:0:7}"
# 一台服务器上正在跑的版本，读不到为空：$1 机器，$2 端口。只认服务自己报的（顶层的 version 紧跟在 ok 后面，中台、收件服务都这么拼），
# 中台没报时不拿 executors 里执行方的；限 5 秒，服务卡住不回话也当读不到
running() { ssh "$1" "curl -fsS -m 5 http://127.0.0.1:$2/health" 2>/dev/null | sed -n 's/^{"ok":true,"version":"\([^"]*\)".*/\1/p' || true; }
# 一台机器上的服务是不是以这次的版本起来了：$1 机器，$2 端口
up() {
  for _ in $(seq 1 30); do
    [ "$(running "$1" "$2")" = "$commit" ] && return 0
    sleep "${BRUMA_POLL:-2}"
  done
  return 1
}
# 正在跑的版本 $1 和这次提交在其余参数给的路径上一样，就不用重启；读不到版本、本机 git 不认识它，都当变了
same() { local from=$1; shift; [ -n "$from" ] && git cat-file -e "$from^{commit}" 2>/dev/null && git diff --quiet "$from" "$commit" -- "$@"; }
# 依赖没变：package.json、package-lock.json 除了版本号没有别的行变（切版本只改版本号；依赖换了版本，resolved、integrity 也跟着变）。
# 要读完再判断：用 grep -q 读到一行就走，前面的命令被 SIGPIPE 掐断，pipefail 下依赖大改会被当成没变
same_deps() { [ -z "$(git diff -U0 "$1" "$commit" -- package.json package-lock.json | grep -E '^[-+]([^-+]|$)' | grep -v '"version": ' || true)" ]; }

# 发一台服务器上的服务：$1 叫什么、$2 哪台、$3 目录、$4 上一版放哪、$5 systemd 服务名、$6 端口、$7 要不要装依赖（deps 或空），其余是它用到的代码。
# 起不来就换回上一版、失败退出；那台还没装成服务的只同步代码、照常往下发。
server() {
  local name=$1 host=$2 dir=$3 prev=$4 unit=$5 port=$6 deps=$7 from
  shift 7
  from=$(running "$host" "$port")
  say "$name（$host）：留一份上一版，同步代码"
  ssh "$host" "mkdir -p $dir $prev && rsync -a --delete $dir/ $prev/"
  rsync -a --delete "${excludes[@]}" ./ "$host:$dir/"
  # 装没装成服务要拿到明确的回答：ssh 断了当成“没装”的话，跳过重启、发布照样算成，那台却还跑着原来的代码
  case $(ssh "$host" "systemctl cat $unit >/dev/null 2>&1 && echo yes || echo no" || true) in
    yes) ;;
    no) say "$host 还没装 $unit（头一次在那台跑 deploy/server/setup.sh），这次只同步了代码"; return 0 ;;
    *) say "问不到 $host 装没装 $unit（ssh 不通），不往下发" >&2; exit 1 ;;
  esac
  # 版本号等重启成了再换：/health 每次现读它，先换了的话重启没成（发布中途断了、装不上）旧进程也报新版本，再发一次就当它没变、不重启了
  if same "$from" "$@" && { [ -z "$deps" ] || same_deps "$from"; }; then
    say "$name的代码${deps:+和依赖}从 ${from:0:7} 起没变，不重启"
    ssh "$host" "echo $commit > $dir/VERSION"
  else
    ssh "$host" "cd $dir && ${deps:+$(declare -f install_deps); lock_mark=$lock_mark; install_deps && }sudo systemctl restart $unit && echo $commit > VERSION"
  fi
  if ! up "$host" "$port"; then
    say "$name（$host）60 秒内没以 ${commit:0:7} 起来，换回上一版" >&2
    ssh "$host" "rsync -a --delete $prev/ $dir/ && sudo systemctl restart $unit" || true
    ssh "$host" "sudo journalctl -u $unit -n 30 --no-pager" >&2 || true
    exit 1
  fi
  say "$name（$host）已是 ${commit:0:7}"
}

# 1. 收件服务：它在告警的必经路上，放最前面，起不来就换回上一版、不往下发。它只用自己和 Node 自带模块（test/boundaries.spec.ts 管着），不装依赖
if [ "$inbox_host" = none ]; then say "不装收件服务（deploy.env 写的 none）"
else server 收件服务 "$inbox_host" "$inbox_dir" "$inbox_prev" bruma-inbox 8010 "" server/inbox bin/inbox.mjs; fi

# 2. 中台：用到 server/、shared/、bin/bruma.mjs 和依赖（server/ 不引用 mac/，test/boundaries.spec.ts 管着）
server 中台 "$hub_host" "$hub_dir" "$hub_prev" bruma-hub 4517 deps server shared bin/bruma.mjs

# 3. Mac 发布目录：执行方、Bruma.app、命令、技能、hook 都从这里取，和开发目录分开
mkdir -p "$release"
rsync -a --delete "$release/" "$share/release.prev/"
rsync -a --delete "${excludes[@]}" ./ "$release/"
echo "$commit" > "$release/VERSION"
(cd "$release" && install_deps)
say "发布目录：$release"

# 4. 命令和技能的软链：原来指向开发目录（或发布目录）里同一个文件的，改指发布目录
relink() {
  local link=$1 target rel
  target=$(readlink "$link") || return 0
  case $target in "$dev"/*) rel=${target#"$dev"/} ;; "$release"/*) rel=${target#"$release"/} ;; *) return 0 ;; esac
  [ -e "$release/$rel" ] || return 0
  [ "$target" = "$release/$rel" ] || { ln -sfn "$release/$rel" "$link"; say "软链 $link → $release/$rel"; }
}
for dir in "$HOME/.local/bin" "$HOME/.claude/skills" "$HOME/.config/alma/skills" "$HOME/.codex/skills" "$HOME/.agents/skills"; do
  [ -d "$dir" ] || continue
  for link in "$dir"/*; do [ -L "$link" ] && relink "$link"; done
done

# 5. hook（拦截、同步）复制到 ~/.local/share/bruma/
node "$release/bin/bruma.mjs" hooks install >/dev/null
say "hook 已重装"

# 6. 执行方由 Bruma.app 跑（LaunchAgent 在 mac/cli/app.mjs 的 agentPath）：Bruma.app 在 mac/app 变了时重建，执行方收到 SIGHUP 在进程里换代码，
#    这次交付不断；换不上就换回上一版再换、发布算失败。没装 Bruma.app 的（app remove 过）不替你装
if [ ! -f "$HOME/Library/LaunchAgents/io.github.nooobhh.bruma.plist" ]; then
  say "没装 Bruma.app，执行方没换（要装：bruma app install）"
  exit 0
fi
if ! node "$release/bin/bruma.mjs" app install; then
  say "Bruma.app 换不上这次的代码，换回上一版" >&2
  { rsync -a --delete "$share/release.prev/" "$release/" && node "$release/bin/bruma.mjs" app install; } || true
  exit 1
fi
