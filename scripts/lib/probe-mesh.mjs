/**
 * probe-mesh.mjs —— 统一活体探针核心：Mesh 平台 HTTP + WS 健康判定
 * 归口自 scripts/probe-mesh-health.mjs（实现整体迁移，旧路径保留为别名壳）。
 * 只读探测：GET 目录接口 + 裸 WS 连接（不发 mesh.handshake，不留幽灵实例）。
 *
 * 退出码：0=全绿  2=平台不可用（HTTP 层就挂了）  3=部分异常（HTTP 通、WS 不通）  4=配置/依赖缺失
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');

function loadEnv() {
  const out = {};
  for (const name of ['.env', '.env.local']) {
    const f = join(ROOT, name);
    if (!existsSync(f)) continue;
    for (const line of readFileSync(f, 'utf8').split(/\r?\n/)) {
      const m = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (!m) continue;
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (!(m[1] in out)) out[m[1]] = v;
    }
  }
  return out;
}

async function probeHttp(label, url, token, timeoutMs) {
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(timeoutMs),
    });
    const ctype = res.headers.get('content-type') || '';
    const body = (await res.text()).slice(0, 400);
    const isJson = ctype.includes('application/json');
    return {
      label, url, status: res.status, ctype, isJson, ms: Date.now() - t0,
      htmlBody: !isJson && /<html/i.test(body),
      sample: body.slice(0, 160).replace(/\s+/g, ' '),
      kind: isJson ? (res.ok ? 'ok' : 'http-error') : (res.status >= 500 ? 'gateway-502' : 'non-json'),
    };
  } catch (e) {
    const isTimeout = e?.name === 'TimeoutError' || e?.name === 'AbortError';
    return {
      label, url, status: 0, ctype: '', isJson: false, ms: Date.now() - t0,
      htmlBody: false, sample: String(e?.message || e),
      kind: isTimeout ? 'timeout' : (/ECONNREFUSED/i.test(String(e?.cause?.code || e?.message)) ? 'refused' : 'network-error'),
    };
  }
}

function probeWs(WebSocket, url, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let ws;
    const done = (r) => { try { ws?.terminate(); } catch { /* ignore */ } resolve({ url, ms: Date.now() - t0, ...r }); };
    try {
      ws = new WebSocket(url, { handshakeTimeout: timeoutMs });
    } catch (e) {
      return resolve({ url, ms: 0, ok: false, kind: 'ctor-error', detail: String(e?.message || e) });
    }
    const killer = setTimeout(() => done({ ok: false, kind: 'timeout', detail: `${timeoutMs}ms 内未 open` }), timeoutMs + 1000);
    ws.on('open', () => { clearTimeout(killer); done({ ok: true, kind: 'open', status: 101, detail: 'WS 升级成功' }); });
    ws.on('unexpected-response', (_req, res) => {
      clearTimeout(killer);
      done({ ok: false, kind: res.statusCode >= 500 ? 'gateway-5xx' : 'ws-rejected', status: res.statusCode, detail: `HTTP ${res.statusCode} ${res.statusMessage || ''}`.trim() });
    });
    ws.on('error', (e) => {
      clearTimeout(killer);
      const m = String(e?.message || e);
      done({ ok: false, kind: /ECONNREFUSED/i.test(m) ? 'refused' : 'network-error', detail: m });
    });
  });
}

function scanLogs() {
  const dirs = [join(ROOT, 'logs')].filter(existsSync);
  const files = [];
  for (const d of dirs) {
    for (const f of readdirSync(d)) {
      if (!/\.log$/i.test(f)) continue;
      const p = join(d, f);
      try { files.push({ p, mtime: statSync(p).mtimeMs }); } catch { /* ignore */ }
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const out = [];
  for (const { p } of files.slice(0, 3)) {
    let tail = '';
    try { tail = readFileSync(p, 'utf8').slice(-200_000); } catch { continue; }
    const lines = tail.split(/\r?\n/).filter((l) => /\[Mesh\]|心跳失败|心跳网络错误/.test(l));
    if (lines.length) out.push({ file: p.replace(ROOT, '.'), total: lines.length, last: lines.slice(-4).map((l) => l.trim().slice(0, 180)) });
  }
  return out;
}

export async function runMesh(argv) {
  const ARGV = new Set(argv);
  const AS_JSON = ARGV.has('--json');
  const SKIP_LOGS = ARGV.has('--no-logs');
  const get = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d; };
  const timeoutMs = Number(get('timeout', 8000));
  const wsTimeoutMs = Number(get('ws-timeout', 20000));
  const log = (...a) => { if (!AS_JSON) process.stdout.write(`${a.join(' ')}\n`); };
  const fail = (code, msg) => {
    if (AS_JSON) process.stdout.write(`${JSON.stringify({ ok: false, mode: 'mesh', code, verdict: msg }, null, 2)}\n`);
    else process.stderr.write(`✗ ${msg}\n`);
    return code;
  };

  const env = loadEnv();
  const platformUrl = (get('platform-url', '') || env.MESH_PLATFORM_URL || process.env.MESH_PLATFORM_URL || '').replace(/\/+$/, '');
  const token = get('token', '') || env.MESH_TOKEN || process.env.MESH_TOKEN || '';
  if (!platformUrl) return fail(4, '缺少 MESH_PLATFORM_URL（.env 里找不到，也可用 --platform-url 传入）→ 该实例没开 Mesh 社交功能，或 .env 路径不对。');
  let WebSocket;
  try { ({ default: WebSocket } = await import('ws')); } catch { return fail(4, '缺少依赖 ws（干净环境请先 npm ci；health 模式不需要任何依赖）'); }
  const wsUrl = platformUrl.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:') + '/mesh';

  const report = { at: new Date().toISOString(), mode: 'mesh', platformUrl, wsUrl, http: [], ws: null, verdict: null, logs: [] };
  log(`探针目标：${platformUrl}`);
  log(`WS 端点 ：${wsUrl}`);
  log(`Token  ：${token ? `已配置(${token.slice(0, 6)}…${token.slice(-4)})` : '⚠ 未配置（403/401 属预期）'}`);
  log('');

  report.http.push(await probeHttp('list', `${platformUrl}/api/instances/list?limit=1`, token, timeoutMs));
  report.http.push(await probeHttp('find-user', `${platformUrl}/api/instances/find-user?numericId=1`, token, timeoutMs));
  report.ws = await probeWs(WebSocket, wsUrl, wsTimeoutMs);
  if (!SKIP_LOGS) report.logs = scanLogs();

  const httpAllDown = report.http.every((r) => r.kind !== 'ok' && r.kind !== 'http-error');
  const httpRefused = report.http.some((r) => r.kind === 'refused');
  const httpTimeout = report.http.some((r) => r.kind === 'timeout');
  const http502 = report.http.some((r) => r.kind === 'gateway-502');
  const wsOk = report.ws.ok;

  let code = 0, verdict = '', advice = [];
  if (httpAllDown) {
    code = 2;
    if (httpRefused) {
      verdict = '❌ 平台根本连不上（ECONNREFUSED）—— 域名解析/反代本身挂了';
      advice = ['在服务器上：nginx -T | grep -n "mesh-platform" 看反代配置是否还在', 'systemctl status nginx（或 docker ps 看反代容器）', '本机：nslookup lingxi-engine.com 确认不是 DNS 问题'];
    } else if (httpTimeout) {
      verdict = '❌ 平台请求超时 —— 反代活着但后端挂了或网络被墙';
      advice = ['服务器：pm2 list 看上游进程是否 online', 'curl -i http://127.0.0.1:<上游端口>/api/instances/heartbeat 直连绕反代'];
    } else if (http502) {
      verdict = '❌ 平台反代返回 5xx/HTML —— 反代活着，上游进程死了（就是 502 那个场景）';
      advice = ['服务器：pm2 list / docker ps / systemctl status 看上游', '服务器：curl -i http://127.0.0.1:<上游端口>/api/instances/heartbeat（绕反代）', '服务器：tail -n 100 上游日志，看是不是崩在启动期'];
    } else {
      verdict = '❌ 平台 HTTP 层全部失败';
      advice = ['看上面每个探测项的 kind/sample'];
    }
  } else if (!wsOk) {
    code = 3;
    verdict = `⚠ HTTP 目录接口正常，但 WS 不通（${report.ws.kind} ${report.ws.detail}）—— 多半是反代的 Upgrade 头/路径问题`;
    advice = [
      '服务器：nginx -T | grep -A15 "mesh-platform" 必须含 proxy_http_version 1.1 / Upgrade / Connection "upgrade"',
      '服务器：proxy_read_timeout 要 ≥ 300s，否则 60s 被反代掐断（表现为 1006）',
      '确认路径带 /mesh：' + wsUrl,
    ];
  } else if (report.http.some((r) => !r.isJson)) {
    code = 3;
    verdict = '⚠ 部分接口返回非 JSON —— 命中个别路由的 404/500 页，可能导致「未找到在线邻居」';
    advice = ['对照返回非 JSON 的那几个 url，逐个 curl 看是路由没了还是参数不对'];
  } else {
    code = 0;
    verdict = '✅ 平台 HTTP + WS 全绿 —— 问题不在平台侧，查本地（MESH_PLATFORM_URL/token/代理/防火墙）';
    advice = ['本机：node scripts/probe-live.mjs mesh --json 抓一份存证', '本机日志里 [Mesh] 行的时间点 vs 平台重启时间对齐一下'];
  }
  report.verdict = verdict;
  report.advice = advice;
  report.code = code;
  report.ok = code === 0;

  if (AS_JSON) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return code;
  }
  const icon = { ok: '✓', 'http-error': '⚠', 'gateway-502': '✗', 'non-json': '✗', timeout: '✗', refused: '✗', 'network-error': '✗' };
  for (const r of report.http) {
    log(`${icon[r.kind] || '?'} HTTP ${r.label.padEnd(10)} status=${String(r.status).padEnd(4)} ${String(r.ms + 'ms').padEnd(7)} ctype=${r.ctype || '(空)'}`);
    if (!r.isJson) log(`    ↳ ${r.sample}`);
  }
  log(`${wsOk ? '✓' : '✗'} WS   ${wsUrl}  ${wsOk ? `open ${report.ws.ms}ms` : `${report.ws.kind} ${report.ws.detail}`}`);
  log('');
  log(verdict);
  if (advice.length) { log(''); log('下一步自查：'); advice.forEach((a, i) => log(`  ${i + 1}) ${a}`)); }
  if (report.logs.length) {
    log('');
    log('本地日志现场（最近 [Mesh] 行）：');
    for (const l of report.logs) {
      log(`  ${l.file}（命中 ${l.total} 行，末 4 行）：`);
      for (const s of l.last) log(`    ${s}`);
    }
  }
  return code;
}
