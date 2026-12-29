#!/bin/bash
# 从目标提交的干净检出根目录升级这台 Mac，不部署服务器。
set -euo pipefail

commit=${BRUMA_COMMIT:-$(git rev-parse HEAD)}
share=${BRUMA_SHARE:-$HOME/.local/share/bruma}
dev=${BRUMA_DEV:-$HOME/Project/bruma}
node_bin=${BRUMA_NODE:-node}
release=$share/release
prev=$share/release.prev
cli=$release/bin/bruma.mjs

if [ ! -f bin/bruma.mjs ] || [ ! -f package-lock.json ]; then
  printf '请从 Bruma 仓库根目录运行\n' >&2
  exit 1
fi

# 同一秒内写入的等长文件（尤其是回滚的 VERSION）也要按内容区分。
if [ -d "$release" ]; then
  rsync -a --delete --checksum "$release/" "$prev/"
fi
mkdir -p "$release"
rsync -a --delete --checksum --exclude .git --exclude node_modules --exclude .runtime \
  --exclude .codegraph --exclude docs/specs --exclude VERSION ./ "$release/"
(
  cd "$release"
  if ! cmp -s package-lock.json node_modules/.bruma-lock; then
    npm ci --omit=dev --no-audit --no-fund || exit $?
    cp package-lock.json node_modules/.bruma-lock
  fi
) || {
  if [ -d "$prev" ]; then rsync -a --delete --checksum "$prev/" "$release/"; fi
  exit 1
}
printf '%s\n' "$commit" > "$release/VERSION"

# 已经指向发布目录的软链随目录同步生效，只需改指向开发目录的。
declare -a migrated_links=() migrated_targets=()
for dir in "$HOME/.local/bin" "$HOME/.claude/skills" "$HOME/.config/alma/skills" "$HOME/.codex/skills" "$HOME/.agents/skills"; do
  for link in "$dir"/*; do
    [ -L "$link" ] || continue
    target=$(readlink "$link")
    case $target in
      "$dev"/*)
        dest=$release/${target#"$dev"/}
        [ -e "$dest" ] || continue
        ln -sfn "$dest" "$link"
        migrated_links+=("$link")
        migrated_targets+=("$target") ;;
    esac
  done
done

"$node_bin" "$cli" hooks install
if [ ! -f "$HOME/Library/LaunchAgents/io.github.nooobhh.bruma.plist" ]; then
  printf '没装 Bruma.app，跳过 app install\n'
  exit 0
fi

if ! "$node_bin" "$cli" app install; then
  if [ -d "$prev" ]; then
    printf 'Bruma.app 升级失败，恢复上一版\n' >&2
    rsync -a --delete --checksum "$prev/" "$release/"
    for ((i = 0; i < ${#migrated_links[@]}; i++)); do
      link=${migrated_links[$i]}
      target=${migrated_targets[$i]}
      dest=$release/${target#"$dev"/}
      [ -e "$dest" ] || ln -sfn "$target" "$link"
    done
    "$node_bin" "$cli" hooks install
    "$node_bin" "$cli" app install
  fi
  exit 1
fi
