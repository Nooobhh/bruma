#!/usr/bin/env bash
# 收件服务的本机探活：收件服务那台的 cron 每分钟跑一次（deploy/server/setup.sh inbox 加的）。它在告警的必经路上，它没回应时不经它、直接让 apprise 说。
# 连续 3 分钟没回应报一次，之后每 30 分钟再报一次，恢复时报一次；没推出去下一分钟接着推。
set -uo pipefail
umask 077
# 和收件服务读同一份配置（systemd 的 EnvironmentFile）：cron 不替它加载，这里自己取 APPRISE_URL。照 systemd 的读法，不当 shell 跑：
# 值原样（& ; 都是值的一部分），两边的空白和一对引号去掉，写了几次以最后一次为准。
conf=$HOME/.config/bruma-inbox/env
configured=$(sed -n 's/^[[:space:]]*APPRISE_URL=//p' "$conf" 2>/dev/null | tail -n 1 | sed -e 's/[[:space:]]*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/")
INBOX=${INBOX_URL:-http://127.0.0.1:8010}
APPRISE=${configured:-${APPRISE_URL:-http://127.0.0.1:8000/notify/alerts}}
STATE=${PROBE_STATE:-$HOME/.cache/bruma-inbox/fails}
mkdir -p "$(dirname "$STATE")"

# $1 = failure / success，$2 = 正文（只有本脚本拼的字，没有引号和反斜杠）
notify() {
	curl -fsS -m 20 -o /dev/null -H 'Content-Type: application/json' \
		-d "{\"title\":\"bruma 收件服务\",\"type\":\"$1\",\"body\":\"$2\"}" "$APPRISE" 2>/dev/null
}

fails=0 sent=0
{ read -r fails sent < "$STATE"; } 2>/dev/null
fails=${fails:-0} sent=${sent:-0}
if curl -fsS -m 10 -o /dev/null "$INBOX/health" 2>/dev/null; then
	if [ "$fails" -ge 3 ] && [ "$sent" -gt 0 ]; then
		notify success "已恢复，中断约 $fails 分钟；这期间的告警由来源重发补上" || exit 0
	fi
	echo "0 0" > "$STATE"
else
	fails=$((fails + 1))
	if [ "$fails" -ge 3 ] && { [ "$sent" -eq 0 ] || [ $((fails - sent)) -ge 30 ]; }; then
		notify failure "已连续 $fails 分钟没回应：各来源的告警暂时发不出来，查 systemctl status bruma-inbox" && sent=$fails
	fi
	echo "$fails $sent" > "$STATE"
fi
