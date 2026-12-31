/**
 * probe-health.mjs —— 统一活体探针核心：引擎 /api/health 探测
 * 归口自 scripts/probe-ports.mjs（多端口扫活）+ scripts/verify-deploy.cjs（部署一致性）
 *        + .github/workflows/docker.yml 内联 curl 轮询。
 * 零第三方依赖（只用 node 内置 + 全局 fetch），干净环境可直接跑。
 *
 * 退出码：0=全绿且一致  1=版本/commit 不一致  2=全部不可达  3=部分不可达
 */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_PORTS = [3456, 3461, 3462, 3463, 3471, 3472, 3481, 3482, 3491, 3492];

export function parseHealthArgs(argv) {
  const get = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d; };
  const has = (k) => argv.includes('--' + k);
  const BOOL_FLAGS = new Set(['json', 'table', 'peers', 'expect-local']);
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { if (!BOOL_FLAGS.has(a.slice(2))) i++; continue; }
    if (/^\d+$/.test(a)) positional.push(Number(a));
  }
  const portsArg = get('ports', '');
  const ports = portsArg
    ? portsArg.split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n))
    : (positional.length ? positional : null);
  let targets;
  const url = get('url', '');
  if (url) targets = [url.replace(/\/+$/, '')];
  else if (ports) targets = ports.map((p) => `http://${get('host', '127.0.0.1')}:${p}`);
  else if (has('port') || has('host')) targets = [`http://${get('host', '127.0.0.1')}:${get('port', '3456')}`];
  else targets = DEFAULT_PORTS.map((p) => `http://127.0.0.1:${p}`);
  return {
    targets,
    json: has('json'),
    table: has('table'),
    peers: has('peers'),
    timeout: Number(get('timeout', 5000)),
    retries: Number(get('retries', 0)),
    retryDelay: Number(get('retry-delay', 1000)),
    expectVersion: get('expect-version', ''),
    expectCommit: get('expect-commit', ''),
    expectLocal: has('expect-local'),
  };
}

function localExpect() {
  let version = null, commit = null;
  try { version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; } catch { /* ignore */ }
  try { commit = execSync('git rev-parse --short HEAD', { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { /* ignore */ }
  return { version, commit };
}

async function probeOne(base, opt) {
  const t0 = Date.now();
  let lastErr = '';
  for (let attempt = 0; attempt <= opt.retries; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, opt.retryDelay));
    try {
      const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(opt.timeout) });
      const body = await res.json();
      const rec = {
        target: base, status: res.status, ms: Date.now() - t0, attempts: attempt + 1,
        kind: res.status === 200 && body && body.ok === true ? 'ok' : 'http-error',
        version: body?.version ?? null, commit: body?.commit ?? null,
        buildTime: body?.buildTime ?? null, agents: body?.agents ?? null, uptime: body?.uptime ?? null,
      };
      if (opt.peers) {
        try {
          const r2 = await fetch(`${base}/api/lan/peers`, { signal: AbortSignal.timeout(opt.timeout) });
          const j2 = await r2.json();
          rec.peers = j2?.count ?? (Array.isArray(j2?.peers) ? j2.peers.length : null);
        } catch { rec.peers = null; }
      }
      return rec;
    } catch (e) {
      lastErr = e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'timeout'
        : (/ECONNREFUSED/i.test(String(e?.cause?.code || e?.message)) ? 'refused' : 'network-error');
    }
  }
  return { target: base, status: 0, ms: Date.now() - t0, attempts: opt.retries + 1, kind: lastErr || 'network-error', detail: lastErr };
}

export async function runHealth(argv) {
  const opt = parseHealthArgs(argv);
  if (opt.expectLocal) {
    const loc = localExpect();
    if (!opt.expectVersion && loc.version) opt.expectVersion = loc.version;
    if (!opt.expectCommit && loc.commit) opt.expectCommit = loc.commit;
  }
  const targets = [];
  for (const base of opt.targets) targets.push(await probeOne(base, opt));

  const checks = [];
  for (const t of targets) {
    if (t.kind !== 'ok') continue;
    if (opt.expectVersion) checks.push({ target: t.target, name: `version 一致 (${t.version} == ${opt.expectVersion})`, ok: t.version === opt.expectVersion });
    if (opt.expectCommit) checks.push({ target: t.target, name: `commit 一致 (${t.commit} == ${opt.expectCommit})`, ok: t.commit === opt.expectCommit });
    if (opt.expectVersion || opt.expectCommit) checks.push({ target: t.target, name: 'buildTime 存在', ok: !!t.buildTime });
  }
  const down = targets.filter((t) => t.kind !== 'ok');
  const mismatch = checks.filter((c) => !c.ok);
  let code = 0, verdict = '✅ 全部目标活体且一致';
  if (down.length === targets.length) { code = 2; verdict = '❌ 全部目标不可达'; }
  else if (mismatch.length) { code = 1; verdict = '❌ 活体但版本/commit 不一致（需重启/重新部署）'; }
  else if (down.length) { code = 3; verdict = `⚠ ${down.length}/${targets.length} 个目标不可达`; }

  const report = { ok: code === 0, mode: 'health', at: new Date().toISOString(), code, verdict, targets, checks };
  if (opt.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return code;
  }
  const pad = (s, n) => String(s).padEnd(n, ' ');
  process.stdout.write(`\n${pad('目标', 30)}${pad('状态', 14)}${pad('版本', 10)}${pad('commit', 10)}${pad('ms', 8)}peers\n${'-'.repeat(80)}\n`);
  for (const t of targets) {
    process.stdout.write(
      pad(t.target, 30) + pad(t.kind === 'ok' ? 'UP' : `DOWN(${t.kind})`, 14) + pad(t.version ?? '-', 10) +
      pad(String(t.commit ?? '-').slice(0, 8), 10) + pad(t.ms, 8) + (t.peers ?? '-') + '\n',
    );
  }
  process.stdout.write(`${'-'.repeat(80)}\n`);
  for (const c of checks) process.stdout.write(`${c.ok ? '✅' : '❌'} ${c.target} ${c.name}\n`);
  process.stdout.write(`${verdict}\n`);
  return code;
}
