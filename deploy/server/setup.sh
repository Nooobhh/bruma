#!/usr/bin/env bash
# 在服务器上装 bruma 的服务，只在头一次（或改了服务文件后）跑，可以重复跑。代码由 scripts/deploy.sh 按本机的 deploy.env 同步过去，在那台的代码目录里跑：
#   ssh -t <中台那台> 'cd <BRUMA_HUB_DIR> && deploy/server/setup.sh hub'
#   ssh -t <收件服务那台> 'cd <BRUMA_INBOX_DIR> && deploy/server/setup.sh inbox'
# 中台：装依赖、装 systemd 服务 bruma-hub；配置 ~/.config/bruma/hub.yml 要先写好（写法见 docs/hub.md）。
# 收件服务：生成两个令牌（已有就不动）、装 systemd 服务 bruma-inbox、加每分钟一次的探活 cron；对外的入口（反向代理）自己配，见 docs/hub.md。
set -euo pipefail
role=${1:-}
case $role in
  hub) unit=bruma-hub port=4517 ;;
  inbox) unit=bruma-inbox port=8010 ;;
  *) echo "用法：deploy/server/setup.sh hub|inbox" >&2; exit 2 ;;
esac
here=$(cd "$(dirname "$0")" && pwd)
code=$(cd "$here/../.." && pwd)
conf=$HOME/.config/bruma-inbox/env

if [ "$role" = hub ]; then
  [ -f "$HOME/.config/bruma/hub.yml" ] || { echo "[setup] 先写好 $HOME/.config/bruma/hub.yml（写法见 docs/hub.md）再装中台" >&2; exit 1; }
  (cd "$code" && npm ci --omit=dev --no-audit --no-fund)
fi
# 令牌：来源推事件的和中台用的（拉事件、发通知）各一个，只存在这台机器上（600）
if [ "$role" = inbox ] && [ ! -f "$conf" ]; then
  mkdir -p "$(dirname "$conf")" && chmod 700 "$(dirname "$conf")"
  (umask 077 && printf 'INBOX_WRITE_TOKEN=%s\nINBOX_READ_TOKEN=%s\n' "$(openssl rand -hex 24)" "$(openssl rand -hex 24)" > "$conf")
  echo "[setup] 令牌已生成：$conf"
fi

# systemd 服务
sed -e "s#__USER__#$(id -un)#g" -e "s#__HOME__#$HOME#g" -e "s#__DIR__#$code#g" -e "s#__NODE__#$(command -v node)#g" "$here/$unit.service" | sudo tee "/etc/systemd/system/$unit.service" >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable "$unit" >/dev/null 2>&1
sudo systemctl restart "$unit"
for _ in $(seq 1 15); do curl -fsS -m 3 "http://127.0.0.1:$port/health" >/dev/null 2>&1 && break; sleep 1; done
curl -fsS -m 3 "http://127.0.0.1:$port/health" >/dev/null || { echo "[setup] $unit 没起来：sudo journalctl -u $unit -n 30" >&2; exit 1; }
echo "[setup] $unit 已起来"
[ "$role" = inbox ] || exit 0

# 探活：每分钟一次，收件服务没回应时直接让 apprise 说
line="* * * * * $here/inbox-probe.sh >> \$HOME/.cache/bruma-inbox/probe.log 2>&1"
mkdir -p "$HOME/.cache/bruma-inbox"
crontab -l 2>/dev/null | grep -qF "$here/inbox-probe.sh" || { (crontab -l 2>/dev/null; echo "$line") | crontab -; echo "[setup] 探活已加进 crontab"; }
echo "[setup] 做完了。令牌在 $conf（INBOX_WRITE_TOKEN 给来源，INBOX_READ_TOKEN 给中台的 alerts.env，拉事件、发通知都用它），不要贴进对话；对外入口照 docs/hub.md 配"
