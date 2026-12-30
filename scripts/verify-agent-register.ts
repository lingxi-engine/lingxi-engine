/**
 * 验证 FIX-20261231-AGENT-CREATE-FORBIDDEN
 * 独立实例（端口 3499 + 临时数据目录），不碰线上 3456。
 */
import { spawn } from 'node:child_process';
import { mkdirSync, existsSync, rmSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { signAccessToken } from '../src/auth/index.js';

const ROOT = 'C:/Users/Administrator/lingxi-engine';
const DATA_DIR = join(ROOT, 'workspace', 'tmp', 'verify-data-agentregister');
const PORT = 3499;
const BASE = `http://127.0.0.1:${PORT}`;
const LOG = join(ROOT, 'workspace', 'tmp', 'verify-agent-register.log');

if (existsSync(DATA_DIR)) rmSync(DATA_DIR, { recursive: true, force: true });
mkdirSync(DATA_DIR, { recursive: true });

const child = spawn('npx.cmd', ['tsx', 'index.ts', '--port', String(PORT), '--data-dir', DATA_DIR], {
  cwd: ROOT, shell: true, detached: true, windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout?.on('data', (d) => appendFileSync(LOG, d));
child.stderr?.on('data', (d) => appendFileSync(LOG, d));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitHealth(timeoutMs = 90000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(BASE + '/api/health');
      if (r.ok) return await r.json();
    } catch { /* not up yet */ }
    await sleep(1500);
  }
  throw new Error('实例未就绪（见 ' + LOG + '）');
}

async function post(path: string, body: any, token?: string) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = 'Bearer ' + token;
  const r = await fetch(BASE + path, { method: 'POST', headers, body: JSON.stringify(body) });
  let d: any = null;
  try { d = await r.json(); } catch { /* ignore */ }
  return { status: r.status, body: d };
}

const results: any[] = [];
const rec = (name: string, expect: string, got: any) => {
  const ok = expect === String(got.status);
  results.push({ name, expect, got: got.status, ok, error: got.body?.error });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + ' → HTTP ' + got.status + ' (期望 ' + expect + ') ' + JSON.stringify(got.body?.error || '').slice(0, 120));
};

try {
  const h = await waitHealth();
  console.log('实例就绪:', BASE, 'version=', h.version);

  // 1) 本机免登录（admin-auto）：前端传真实登录 ID，过去必 403
  const t1 = await post('/api/agents/register', { userId: 'user-10003', displayName: '回归测试AI-本机', autonomy: 'semi' });
  rec('[本机免登录] userId=user-10003', '200', t1);

  // 2) 本机免登录 + clientId 形态
  const t2 = await post('/api/agents/register', { userId: 'u-abcdclientid', displayName: '回归测试AI-clientId', autonomy: 'semi' });
  rec('[本机免登录] userId=u-xxx(clientId)', '200', t2);

  // 3) 本机免登录 + 不传 userId（服务端落到调用者身份）
  const t3 = await post('/api/agents/register', { displayName: '回归测试AI-无userId', autonomy: 'semi' });
  rec('[本机免登录] 不传 userId', '200', t3);

  // 4) 真实登录态：为别人建 AI 必须仍然 403（越权防护不能被修坏）
  const tk = signAccessToken({ sub: 'user-77777', numeric_id: 77777, sid: 'verify-sid-1', roles: ['user'] });
  const t4 = await post('/api/agents/register', { userId: 'user-10003', displayName: '回归测试AI-越权', autonomy: 'semi' }, tk);
  rec('[真实登录态] 为他人(user-10003)建 AI 应被拒', '403', t4);

  // 5) 真实登录态：给自己建 —— sub 形态
  const t5 = await post('/api/agents/register', { userId: 'user-77777', displayName: '回归测试AI-自己sub', autonomy: 'semi' }, tk);
  rec('[真实登录态] 给自己(user-77777)建 AI', '200', t5);

  // 6) 真实登录态：给自己建 —— numeric_id 形态（ID 变体比对）
  const t6 = await post('/api/agents/register', { userId: '77777', displayName: '回归测试AI-自己numeric', autonomy: 'semi' }, tk);
  rec('[真实登录态] 给自己(77777 变体)建 AI', '200', t6);

  // 7) 真实登录态：不传 userId → 落到调用者身份
  const t7 = await post('/api/agents/register', { displayName: '回归测试AI-登录态无userId', autonomy: 'semi' }, tk);
  rec('[真实登录态] 不传 userId', '200', t7);

  // 8) 前端拿到的错误文案兼容性：确认 403 文案仍是老文案（前端重试正则依赖）
  if (t4.body?.error) console.log('403 文案:', JSON.stringify(t4.body.error));
} catch (e: any) {
  console.error('验证脚本异常:', e?.message || e);
  results.push({ name: 'script', ok: false, error: String(e?.message || e) });
} finally {
  try { process.kill(-child.pid!); } catch { try { child.kill(); } catch {} }
  await sleep(800);
  const pass = results.filter((r) => r.ok).length;
  console.log(`\n== 汇总: ${pass}/${results.length} 通过 ==`);
  for (const r of results.filter((x) => !x.ok)) console.log('未通过:', r.name, r.error);
  process.exit(pass === results.length ? 0 : 1);
}
