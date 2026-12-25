/**
 * 加好友隔离复现探针（不碰主库、不碰 3456）
 * 起两个隔离引擎（不带 LAN_SECRET = 用户默认配置），走两种加好友方式：
 *   A: 同实例（B 用户加 A 用户）  —— 线上最常见
 *   B: 跨实例（A 用户加 B 用户，靠扫描/发现）
 *   C: 本机用户加「数字 ID 相同但在另一实例」的用户（撞号场景）
 * 只打印结果，不改代码。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const BASES = [
  { key: 'A', port: 3491, dir: path.join(ROOT, '.e2e-friend', 'instA') },
  { key: 'B', port: 3492, dir: path.join(ROOT, '.e2e-friend', 'instB') },
];
const results = [];
const ok = (m) => { results.push(['PASS', m]); console.log('  PASS', m); };
const bad = (m) => { results.push(['FAIL', m]); console.log('  FAIL', m); };

function startInstance({ port, dir }) {
  fs.mkdirSync(dir, { recursive: true });
  const env = { ...process.env, PORT: String(port), DATA_DIR: dir, LINGXI_DATA_DIR: dir,
    LAN_DISCOVERY: 'off', LAN_DISCOVERY_PORT: '34991', LAN_ALLOW_INSECURE: '1',
    REGISTRATION_REQUIRE_EMAIL_CODE: 'false',
    LINGXI_ACCOUNT_HUB: 'off' };
  delete env.LAN_SECRET;
  delete env.MESH_PLATFORM_URL;
  delete env.MESH_TOKEN;
  const log = fs.openSync(path.join(dir, 'engine.log'), 'a');
  const p = spawn(process.execPath, [path.join(ROOT, 'node_modules/tsx/dist/cli.mjs'), 'index.ts', '--port', String(port), '--data-dir', dir], {
    cwd: ROOT, env, stdio: ['ignore', log, log],
  });
  return p;
}

const wait = (ms) => new Promise(r => setTimeout(r, ms));
async function waitHealth(base, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return true;
    } catch {}
    await wait(1000);
  }
  return false;
}
async function j(base, p, opt = {}) {
  const r = await fetch(base + p, {
    method: opt.method || 'POST',
    headers: { 'Content-Type': 'application/json', ...(opt.headers || {}) },
    body: opt.body ? JSON.stringify(opt.body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  let d = null;
  try { d = await r.json(); } catch {}
  return { status: r.status, json: d };
}

async function register(base, email, name) {
  const r = await j(base, '/api/auth/register', { body: { email, password: 'Test123456', display_name: name, agent_binding: 'auto_default' } });
  const u = r.json && r.json.user || {};
  console.log('  INFO register', email, r.status, JSON.stringify({id:u.id, numeric_id:u.numeric_id, numericId:u.numericId, tok:!!(r.json&&(r.json.accessToken||r.json.token))}));
  return r;
}

async function main() {
  fs.rmSync(path.join(ROOT, '.e2e-friend'), { recursive: true, force: true });
  const procs = BASES.map(startInstance);
  try {
    for (const b of BASES) {
      const t = await waitHealth(`http://127.0.0.1:${b.port}`);
      if (!t) { console.log(`实例 ${b.key} 起不来`); process.exit(1); }
    }
    const A = `http://127.0.0.1:${BASES[0].port}`;
    const B = `http://127.0.0.1:${BASES[1].port}`;

    // 同实例 A：两个用户
    const u1 = await register(A, 'f1@t.com', 'F1');
    const u2 = await register(A, 'f2@t.com', 'F2');
    if (u1.status !== 200 || u2.status !== 200) {
      console.log('注册结果:', u1.status, u1.json && u1.json.error, u2.status, u2.json && u2.json.error);
    }
    const uid1 = u1.json?.user?.id ?? String(u1.json?.user?.numeric_id ?? u1.json?.user?.numericId ?? '');
    const uid2 = u2.json?.user?.id ?? String(u2.json?.user?.numeric_id ?? u2.json?.user?.numericId ?? '');
    console.log('  INFO 同实例用户:', JSON.stringify({ uid1, uid2, n1: u1.json?.user?.numeric_id, n2: u2.json?.user?.numeric_id }));

    const tok2 = u2.json?.accessToken || u2.json?.token || '';
    const auth2 = tok2 ? { Authorization: `Bearer ${tok2}` } : {};
    console.log('  INFO token?', !!tok2);

    // 搜索用户
    const s = await j(A, `/api/lan/search?q=${encodeURIComponent(BASES[0].key)}`, { method: 'GET', headers: auth2 });
    console.log('  INFO 搜索:', s.status, JSON.stringify(s.json).slice(0, 300));

    // 同实例加好友：用户2 加 用户1（用 numeric_id）
    const n1 = Number(u1.json?.user?.numeric_id ?? u1.json?.user?.numericId ?? 0);
    const n2 = Number(u2.json?.user?.numeric_id ?? u2.json?.user?.numericId ?? 0);
    const req1 = await j(A, '/api/lan/friend-request', { headers: auth2, body: { fromUserId: String(uid2 ?? n2), toNumericId: Number(n1) || String(n1), message: 'hi' } });
    console.log('  INFO 同实例加好友响应:', req1.status, JSON.stringify(req1.json));

    // 用户1 的请求列表（autoAccept 场景：应该已经是好友，不是 pending）
    const tok1 = u1.json?.accessToken || u1.json?.token || '';
    const auth1 = tok1 ? { Authorization: `Bearer ${tok1}` } : {};
    const rq = await j(A, `/api/lan/friend-requests?userId=${encodeURIComponent(String(uid1 ?? n1))}`, { method: 'GET', headers: auth1 });
    console.log('  INFO 用户1 的请求列表:', rq.status, JSON.stringify(rq.json).slice(0, 300));

    const pending = (rq.json?.incoming || rq.json?.pendingIncoming || []).find(x => x.status === 'pending');
    if (pending) {
      const acc = await j(A, '/api/lan/friend-respond', { headers: auth1, body: { requestId: pending.id, action: 'accept', userId: String(uid1 ?? n1) } });
      console.log('  INFO 接受响应:', acc.status, JSON.stringify(acc.json).slice(0, 200));
    }
    for (const [tag, uid, nid, auth] of [['用户1', uid1, n1, auth1], ['用户2', uid2, n2, auth2]]) {
      const fl = await j(A, `/api/lan/friends?userId=${encodeURIComponent(String(uid ?? nid))}`, { method: 'GET', headers: auth });
      const friends = (fl.json && fl.json.friends) || [];
      console.log(`  INFO ${tag} 好友列表:`, fl.status, JSON.stringify(friends).slice(0, 400));
    }
    const fl1 = await j(A, `/api/lan/friends?userId=${encodeURIComponent(String(uid1 ?? n1))}`, { method: 'GET', headers: auth1 });
    const f1list = (fl1.json && fl1.json.friends) || [];
    const fl2 = await j(A, `/api/lan/friends?userId=${encodeURIComponent(String(uid2 ?? n2))}`, { method: 'GET', headers: auth2 });
    const f2list = (fl2.json && fl2.json.friends) || [];
    const hit1 = f1list.some(f => String(f.numericId) === String(n2) || String(f.friendId) === String(uid2) || String(f.displayName) === 'F2');
    const hit2 = f2list.some(f => String(f.numericId) === String(n1) || String(f.friendId) === String(uid1) || String(f.displayName) === 'F1');
    if (hit1 && hit2) ok('同实例加好友：双向好友列表都能看到对方');
    else if (hit2) bad(`同实例加好友：发起方(用户2)能看到，但被加方(用户1)好友列表为空 → 被加方「加好友」无效`);
    else bad(`同实例加好友：好友列表缺失 hit1=${hit1} hit2=${hit2}`);

    // 跨实例：B 实例注册用户，A 用户加他（无 LAN 发现、无 LAN_SECRET）
    const u3 = await register(B, 'f3@t.com', 'F3');
    console.log('  INFO B 注册:', u3.status, JSON.stringify(u3.json?.user || u3.json).slice(0, 200));
    const n3 = Number(u3.json?.user?.numeric_id ?? u3.json?.user?.numericId ?? 0);
    const uid3 = u3.json?.user?.id ?? String(n3);
    const cross = await j(A, '/api/lan/friend-request', { headers: auth1, body: { fromUserId: String(uid1 ?? n1), toNumericId: Number(n3) || String(n3), message: 'cross' } });
    console.log('  INFO 跨实例加好友响应:', cross.status, JSON.stringify(cross.json));
    if (cross.status === 200 && cross.json?.ok) ok('跨实例加好友（无 LAN_SECRET）成功');
    else bad(`跨实例加好友失败: ${cross.status} ${JSON.stringify(cross.json)}`);

    console.log('\\n=== 结果: ' + results.filter(r => r[0] === 'PASS').length + ' PASS / ' + results.filter(r => r[0] === 'FAIL').length + ' FAIL ===');
    console.log('日志:', BASES.map(b => path.join(b.dir, 'engine.log')).join(', '));
  } finally {
    for (const p of procs) { try { p.kill(); } catch {} }
  }
}
main().catch(e => { console.error('探针异常', e); process.exit(2); });
