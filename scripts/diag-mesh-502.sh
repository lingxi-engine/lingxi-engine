#!/usr/bin/env bash
# diag-mesh-502.sh — 平台侧 Mesh 502 定位脚本（在 lingxi-server 上跑）
#
# 用法：
#   bash diag-mesh-502.sh              # 默认站点目录 /opt/lingxi-site
#   bash diag-mesh-502.sh /opt/xxx     # 指定站点目录
#   UPSTREAM=http://127.0.0.1:3000 bash diag-mesh-502.sh   # 手动指定上游
#
# 输出按「反代 → 上游进程 → 直连上游 → 日志」四层，最后给一行结论。
# 只读，不改任何配置。

set -uo pipefail

SITE_DIR="${1:-/opt/lingxi-site}"
DOMAIN="${DOMAIN:-lingxi-engine.com}"
HB_PATH="/api/instances/heartbeat"
OK=0; BAD=0
pass() { echo "  ✓ $*"; OK=$((OK+1)); }
fail() { echo "  ✗ $*"; BAD=$((BAD+1)); }
warn() { echo "  ⚠ $*"; }
hdr()  { echo; echo "── $* ──────────────────────────────────"; }

echo "Mesh 502 定位  $(date '+%F %T')  site=${SITE_DIR}  domain=${DOMAIN}"

# ── 1. 反代层 ───────────────────────────────────────────────────────────────
hdr "1/4 反向代理（nginx）"
if command -v nginx >/dev/null 2>&1; then
  NGX_CFG=$(nginx -T 2>/dev/null || true)
  if echo "$NGX_CFG" | grep -q "mesh-platform"; then
    pass "nginx 配置里有 mesh-platform 段"
    echo "$NGX_CFG" | grep -A18 "location .*mesh-platform" | sed 's/^/      /' | head -40
    # WS 必需三项
    echo "$NGX_CFG" | grep -q "proxy_http_version 1.1" \
      && pass "proxy_http_version 1.1 已设（WS 必需）" \
      || fail "缺 proxy_http_version 1.1 → WS 会握手失败"
    echo "$NGX_CFG" | grep -qE "proxy_set_header[[:space:]]+Upgrade" \
      && pass "Upgrade / Connection 升级头已设" \
      || fail "缺 proxy_set_header Upgrade/Connection → WS 直接 400/502"
    RT=$(echo "$NGX_CFG" | grep -oE "proxy_read_timeout[[:space:]]+[0-9]+s?" | head -1)
    if [ -n "$RT" ]; then
      SEC=$(echo "$RT" | grep -oE "[0-9]+")
      if [ "${SEC:-0}" -ge 300 ]; then pass "proxy_read_timeout ${SEC}s（≥300s，够长连接）"
      else fail "proxy_read_timeout ${SEC}s 偏短，长连接会被反代 60s 掐断（表现为 1006）"; fi
    else
      warn "未显式设 proxy_read_timeout（nginx 默认 60s，长连接易被掐断）"
    fi
  else
    fail "nginx 配置里搜不到 mesh-platform —— 站点可能没部署/没 reload"
  fi
  systemctl is-active --quiet nginx && pass "nginx 服务 active" || fail "nginx 服务未运行"
else
  warn "本机没装 nginx（可能反代在 docker 里）"
  docker ps --format '{{.Names}}\t{{.Status}}' 2>/dev/null | sed 's/^/      /' | head -10
fi

# ── 2. 上游进程 ─────────────────────────────────────────────────────────────
hdr "2/4 上游进程（灵犀站点服务）"
if command -v pm2 >/dev/null 2>&1; then
  pm2 list 2>/dev/null | sed 's/^/      /' | head -15
  pm2 list 2>/dev/null | grep -qE "online" && pass "pm2 有 online 进程" || fail "pm2 里没有 online 进程 → 这就是 502 的直接原因"
else
  warn "没有 pm2"
fi
docker ps --format '{{.Names}}\t{{.Status}}\t{{.Ports}}' 2>/dev/null | grep -iE "lingxi|site" | sed 's/^/      /' \
  || warn "docker 里没看到 lingxi 相关容器"
for svc in lingxi-site lingxi-mesh; do
  systemctl is-active --quiet "$svc" 2>/dev/null && pass "systemd: ${svc} active"
done

# ── 3. 直连上游（避开反代）──────────────────────────────────────────────────
hdr "3/4 直连上游（绕开反代，判断是反代问题还是进程问题）"
if [ -z "${UPSTREAM:-}" ]; then
  # 从 nginx 配置里抠上游地址
  UPSTREAM=$(nginx -T 2>/dev/null | grep -A18 "location .*mesh-platform" | grep -oE "proxy_pass[[:space:]]+https?://[^;]+" | head -1 | awk '{print $2}')
  [ -n "$UPSTREAM" ] && echo "  （从 nginx 抠到上游: $UPSTREAM）" || warn "没抠到上游地址，跳过（可用 UPSTREAM=... 指定）"
fi
if [ -n "${UPSTREAM:-}" ]; then
  for p in "" "/api/instances/list?limit=1" "$HB_PATH"; do
    OUT=$(curl -sS -m 8 -o /tmp/_hb.out -w '%{http_code} %{content_type}' "${UPSTREAM}${p}" 2>&1 || echo "ERR")
    CODE=$(echo "$OUT" | awk '{print $1}'); CT=$(echo "$OUT" | cut -d' ' -f2-)
    head -c 120 /tmp/_hb.out 2>/dev/null | tr '\n' ' ' | sed 's/^/        body: /'
    echo
    case "$CODE" in
      200|401|403) pass "直连 ${UPSTREAM}${p} → ${CODE}（JSON: ${CT}）" ;;
      *)           fail "直连 ${UPSTREAM}${p} → ${CODE} ${CT}" ;;
    esac
    rm -f /tmp/_hb.out
  done
fi

# ── 4. 经反代（对着外网域名，复现客户端视角）──────────────────────────────────
hdr "4/4 经反代（复现客户端视角）"
OUT=$(curl -sS -m 10 -o /tmp/_hb2.out -w '%{http_code}|%{content_type}' "https://${DOMAIN}/mesh-platform${HB_PATH}" 2>&1 || echo "ERR")
CODE=$(echo "$OUT" | cut -d'|' -f1); CT=$(echo "$OUT" | cut -d'|' -f2)
if [ "$CODE" = "000" ] || [ "$CODE" = "ERR" ]; then fail "https://${DOMAIN} 连接失败"; else
  case "$CODE" in
    200|401|403) pass "经反代 → ${CODE}，ctype=${CT}" ;;
    *) fail "经反代 → ${CODE}，ctype=${CT}"; echo "$CT" | grep -q "text/html" && echo "      ↳ HTML 错误页 = 反代活着、上游死了（502 典型指纹）";;
  esac
fi
[ -f /tmp/_hb2.out ] && { head -c 160 /tmp/_hb2.out | tr '\n' ' ' | sed 's/^/      body: /'; echo; rm -f /tmp/_hb2.out; }

# ── 5. 日志 ─────────────────────────────────────────────────────────────────
hdr "最近日志里的 Mesh 现场"
LOGS=""
for d in "$SITE_DIR" /opt/lingxi-site /root/.pm2/logs /var/log/nginx; do
  [ -d "$d" ] || continue
  LOGS="$LOGS $(find "$d" -maxdepth 2 -name '*.log' -mmin -240 2>/dev/null | head -20)"
done
if [ -n "$(echo "$LOGS" | tr -d ' ')" ]; then
  # shellcheck disable=SC2086
  grep -hE "\[Mesh\]|心跳失败|502|upstream" $LOGS 2>/dev/null | tail -18 | sed 's/^/      /'
  [ -z "$(grep -hE '\[Mesh\]|心跳失败|502|upstream' $LOGS 2>/dev/null)" ] && warn "近 4 小时日志里没有 Mesh 相关行"
else
  warn "没找到近 4 小时的日志文件"
fi

# ── 结论 ────────────────────────────────────────────────────────────────────
hdr "结论"
if [ "$BAD" -eq 0 ]; then
  echo "  ✅ 平台侧 ${OK} 项全过 —— 502 已经恢复或不在这一台。让客户端跑：node scripts/probe-mesh-health.mjs"
else
  echo "  检测到 ${BAD} 项异常 / ${OK} 项通过。按上面 1→2→3 顺序修："
  echo "    反代配置错 → nginx -t && systemctl reload nginx"
  echo "    上游进程死 → pm2 restart <name>（先 pm2 logs 看崩因，别盲目重启）"
  echo "    两者都好 → 直连能通而域名不通 = 反代/防火墙/证书之间的问题"
fi
echo
echo "客户端侧探针：node scripts/probe-mesh-health.mjs（5 秒出结论）"
exit $(( BAD > 0 ? 1 : 0 ))
