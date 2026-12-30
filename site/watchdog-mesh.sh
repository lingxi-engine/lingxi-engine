#!/bin/bash
# 2026-12-30 lingxi-mesh 巡检（platform-server, 端口 3001）
#
# 背景：平台进程挂掉 / 被孤儿进程占住端口时，nginx 会长时间回 502 HTML，
# 引擎侧刷出 "WebSocket 错误: Unexpected server response: 502" 和
# "心跳网络错误: Unexpected token '<', \"<html>...\" is not valid JSON"，
# 而且没人知道要手动 pm2 restart。这个脚本每 2 分钟看一眼，自己救回来。
#
# 判定「活着」= 3001 端口上对 /api/instances/list 给出 2xx/3xx/4xx（403 也算，
# 说明平台在响应，只是没带 token）。只有「端口没人听」或「连着但不应答」才动手。
#
# 安全边界：只允许 kill 命令行里明确带 platform-server 的进程（就是平台自己），
# 绝不动 lingxi-engine(3456)、pm2 守护进程或任何别的 node。

set -u
PATH=/usr/local/node/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH
HOME=${HOME:-/root}
export HOME

PORT=${WATCHDOG_PORT:-3001}
URL=${WATCHDOG_URL:-http://127.0.0.1:${PORT}/api/instances/list}
LOG=${WATCHDOG_LOG:-/var/log/lingxi-mesh-watchdog.log}
STATE=${WATCHDOG_STATE:-/run/lingxi-mesh-watchdog.fails}
PM2=${WATCHDOG_PM2:-/usr/local/bin/pm2}
APP=${WATCHDOG_APP:-lingxi-mesh}
PLATFORM_DIR=${WATCHDOG_PLATFORM_DIR:-/opt/lingxi-hub}
PLATFORM_ENTRY=${WATCHDOG_PLATFORM_ENTRY:-src/platform-server.ts}
DRY=${WATCHDOG_DRY:-0}

log() { printf '%s %s\n' "$(date '+%F %T')" "$*" >> "$LOG"; }
run() { if [ "$DRY" = "1" ]; then log "[dry-run] $*"; else "$@"; fi; }

start_app() {
  if "$PM2" describe "$APP" >/dev/null 2>&1; then
    run "$PM2" restart "$APP" >> "$LOG" 2>&1 && return 0
  fi
  # PM2 里没有该应用时，用与线上一致的命令重新注册并启动。
  run "$PM2" start /usr/local/node/bin/node \
    --name "$APP" \
    --cwd "$PLATFORM_DIR" \
    --interpreter none \
    --time \
    -- --import tsx "$PLATFORM_ENTRY" >> "$LOG" 2>&1
}

code=$(curl -s -o /dev/null -m 6 -w '%{http_code}' "$URL" 2>/dev/null)
case "$code" in
  [234][0-9][0-9])
    # 平台正常。清掉失败计数，安静退出（不写日志，免得刷日志）
    rm -f "$STATE" 2>/dev/null
    exit 0
    ;;
esac
log "检测到平台无响应（curl code='${code}'）"

listener=$(ss -lntpH 2>/dev/null | awk -v p=":${PORT}" '$4 ~ p"$" {print}' | head -1)
if [ -z "$listener" ]; then
  log "端口 ${PORT} 无人监听 → 尝试拉起 ${APP}"
  start_app
  sleep 5
  code2=$(curl -s -o /dev/null -m 6 -w '%{http_code}' "$URL" 2>/dev/null)
  log "恢复结果: curl code='${code2}'"
  rm -f "$STATE" 2>/dev/null
  exit 0
fi

# 端口有人听但不应答：可能是孤儿进程占位（12-29 事故形状）
pid=$(printf '%s' "$listener" | sed -n 's/.*pid=\([0-9]*\).*/\1/p')
n=$(cat "$STATE" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "$STATE" 2>/dev/null
log "端口 ${PORT} 被占用（pid=${pid:-?}）但不应答，连续第 ${n} 次"

if [ "${pid:-}" = "" ]; then
  log "拿不到占用端口的 PID，只重启 pm2 应用"
  start_app
  exit 0
fi

cmd=$(tr '\0' ' ' < "/proc/${pid}/cmdline" 2>/dev/null)
log "占用者 cmdline: ${cmd:0:160}"

if [ "$n" -lt 2 ]; then
  log "首次发现，先观察一个周期（避免误杀正在启动中的平台进程）"
  exit 0
fi

case "$cmd" in
  *platform-server*)
    log "确认是平台进程自己卡死 → kill ${pid} 并 restart ${APP}"
    run kill -TERM "$pid" 2>/dev/null
    sleep 3
    kill -0 "$pid" 2>/dev/null && run kill -9 "$pid" 2>/dev/null
    sleep 2
    start_app
    sleep 5
    code2=$(curl -s -o /dev/null -m 6 -w '%{http_code}' "$URL" 2>/dev/null)
    log "恢复结果: curl code='${code2}'"
    rm -f "$STATE" 2>/dev/null
    ;;
  *)
    log "占用者不是 platform-server（可能是别的服务），不动手，请人工确认：ss -lntp | grep ${PORT}"
    ;;
esac
exit 0
