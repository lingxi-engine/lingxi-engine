/**
 * 复现/回归：两台引擎「数字 ID 完全相同」（各自首个用户都从 10001 起，跨实例撞号是常态）
 * 时，A 搜同一个号 → 应该同时看到「本机同号用户」和「邻居的同号用户」，并能成功向邻居发起申请，
 * 且本机 friend-requests 的 outgoing 里能查到这条记录（显示「等待验证」而不是一直「添加」）。
 *
 * 修复点：
 *  1) index.ts /api/lan/search 去重键缺 instanceId → 邻居同号用户被本机用户挤掉（搜不到）
 *  2) index.ts /api/lan/friend-request 跨实例落本机 outgoing 时把同号解析成自己
 *     → 「不能添加自己为好友」→ outgoing 记录丢失（前端一直显示可添加）
 *
 * 跑法：node scripts/probe-addfriend-sameid.mjs
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { WebSocketServer } from 'ws';
import { killTree } from './lib/kill-tree.mjs';

const ROOT = process.cwd();
const PORT_A = Number(process.env.PORT_A || 3481);
const PORT_B = Number(process.env.PORT_B || 3482);
const PLATFORM_PORT = Number(process.env.PLATFORM_PORT || 3480);
const MESH_TOKEN = 'probe-mesh-token-123456';
const stamp = Date.now().toString().slice(-6);

let pass = 0, fail = 0;
const ok = (n, c, d) => { if (c) { pass++; console.log('  PASS ' + n); } else { fail++; console.log('  FAIL ' + n + (d !== undefined ? ' -> ' + JSON.stringify(d).slice(0, 400) : '')); } };

async function api(port, method, p, { token, body } = {}) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  try {
    const r = await fetch('http://127.0.0.1:' + port + p, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 300) }; }
    return { status: r.status, json: j };
  } catch (e) { return { status: 0, json: { error: String((e && e.message) || e) } }; }
}

const registry = new Map();
function startFakePlatform() {
  const app = http.createServer((req, res) => {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const auth = (req.headers.authorization || '').replace('Bearer ', '');
    if (auth !== MESH_TOKEN) return send(403, { error: 'token' });
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/api/instances/heartbeat' && req.method === 'POST') {
      let b = ''; req.on('data', c => b += c);
      req.on('end', () => {
        try { const j = JSON.parse(b); const prev = registry.get(j.instanceId) || {}; registry.set(j.instanceId, { ...prev, users: j.users || [], port: j.port }); } catch {}
        send(200, { ok: true, online: registry.size });
      });
      return;
    }
    if (u.pathname === '/api/instances/find-user') {
      const nid = Number(u.searchParams.get('numericId'));
      for (const [inst, v] of registry) {
        const hit = (v.users || []).find(x => Number(x.numericId) === nid);
        if (hit) return send(200, { ok: true, found: { instanceId: inst, userId: hit.userId, numericId: hit.numericId, displayName: hit.displayName, lanIp: '', port: 0 } });
      }
      return send(200, { ok: true, found: null });
    }
    if (u.pathname === '/api/instances/list') return send(200, { ok: true, instances: [...registry.keys()].map(id => ({ id })) });
    send(404, { error: 'nf' });
  });
  const wss = new WebSocketServer({ server: app, path: '/mesh' });
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.type === 'mesh.handshake') {
        const v = registry.get(m.instanceId) || {};
        registry.set(m.instanceId, { ...v, ws });
        ws.send(JSON.stringify({ type: 'mesh.handshake_ack', ok: true }));
        return;
      }
      if (m.toInstance) {
        const dst = registry.get(m.toInstance);
        if (dst && dst.ws && dst.ws.readyState === 1) dst.ws.send(JSON.stringify(m));
        else if (m.rpcId) ws.send(JSON.stringify({ type: 'peer.lanrpc.response', rpcId: m.rpcId, result: { error: '目标实例不在线' } }));
      }
    });
  });
  return new Promise((resolve) => app.listen(PLATFORM_PORT, '127.0.0.1', () => resolve({ app, wss })));
}

const procs = [];
function startInst(tag, port) {
  const dataDir = path.join(ROOT, '.e2e-sameid', tag);
  const logPath = path.join(ROOT, '.e2e-sameid', tag + '.log');
  fs.mkdirSync(dataDir, { recursive: true });
  const out = fs.openSync(logPath, 'a');
  const tsxCli = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const env = {
    ...process.env,
    LINGXI_ENV_OVERRIDE: 'false',
    PORT: String(port), DATA_DIR: dataDir, LINGXI_DATA_DIR: dataDir,
    LAN_DISCOVERY: 'off',
    MESH_PLATFORM_URL: 'http://127.0.0.1:' + PLATFORM_PORT,
    MESH_TOKEN,
    JWT_SECRET: 'jwt-' + tag + '-' + stamp,
    NODE_ENV: 'test',
    REGISTRATION_REQUIRE_EMAIL_CODE: 'false',
    LINGXI_ACCOUNT_HUB: 'off',
  };
  delete env.LAN_SECRET;
  delete env.LAN_ALLOW_INSECURE;
  const p = spawn(process.execPath, [tsxCli, 'index.ts', '--port', String(port), '--data-dir', dataDir], { cwd: ROOT, stdio: ['ignore', out, out], env });
  procs.push(p);
  return p;
}
function stopAll() { for (const p of procs) { try { killTree(p, 'inst'); } catch {} } }
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { stopAll(); process.exit(1); });
process.on('exit', stopAll);

async function waitUp(port, timeoutMs = 150000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const r = await api(port, 'GET', '/api/health');
    if (r.status === 200) return true;
    await new Promise(s => setTimeout(s, 1000));
  }
  return false;
}
async function mk(port, tag) {
  for (let a = 0; a < 8; a++) {
    const r = await api(port, 'POST', '/api/auth/register', {
      body: { email: tag + '_' + stamp + '@test.local', password: 'Test123456', display_name: tag + stamp, agent_binding: 'auto_default' },
    });
    if (r.status === 429) { await new Promise(s => setTimeout(s, (r.json.retryAfter || 30) * 1000)); continue; }
    if (!r.json.accessToken) throw new Error('注册失败 ' + tag + ': ' + JSON.stringify(r.json).slice(0, 200));
    return { port, token: r.json.accessToken, uid: String(r.json.user.id), numericId: r.json.user.numericId ?? r.json.user.numeric_id };
  }
  throw new Error('注册限流');
}

(async () => {
  fs.rmSync(path.join(ROOT, '.e2e-sameid'), { recursive: true, force: true });
  console.log('\n=== 跨实例「同号」加好友回归（两边首个用户数字 ID 相同） ===');
  const plat = await startFakePlatform();
  startInst('instA', PORT_A); startInst('instB', PORT_B);
  const [ua, ub] = await Promise.all([waitUp(PORT_A), waitUp(PORT_B)]);
  ok('实例A 启动', ua); ok('实例B 启动', ub);
  if (!ua || !ub) { console.log('日志: .e2e-sameid/instA.log instB.log'); stopAll(); process.exit(1); }

  const A = await mk(PORT_A, 'sa'); const B = await mk(PORT_B, 'sb');
  console.log('  INFO A numericId=' + A.numericId + '  B numericId=' + B.numericId + ' (应为同号)');
  ok('两实例首个用户同号（撞号场景成立）', Number(A.numericId) === Number(B.numericId), [A.numericId, B.numericId]);

  // 等 Mesh 心跳把 B 的用户注册进目录（30s 一跳）
  let s = null;
  for (let i = 0; i < 30; i++) {
    s = await api(PORT_A, 'GET', '/api/lan/search?q=' + A.numericId, { token: A.token });
    const rows = (s.json.results || []);
    const remoteHit = rows.find(r => !r.local && Number(r.numericId) === Number(A.numericId));
    if (remoteHit) break;
    await new Promise(r => setTimeout(r, 2000));
  }
  const rows = (s && s.json.results) || [];
  console.log('  INFO 搜索结果: ' + JSON.stringify(rows.map(r => ({ n: r.numericId, local: r.local, src: r.source, inst: r.instanceId ? String(r.instanceId).slice(0, 12) : '', self: r.isSelf }))).slice(0, 400));
  const localRows = rows.filter(r => r.local);
  const remoteRows = rows.filter(r => !r.local || r.source === 'mesh' || r.source === 'lan');
  ok('搜索结果里「本机同号用户」保留', localRows.length >= 1, localRows);
  ok('搜索结果里「邻居同号用户」也在（旧代码被去重挤掉）', remoteRows.length >= 1, remoteRows);

  // 向邻居同号用户发好友申请
  const target = remoteRows[0];
  if (!target) { console.log('  没有邻居同号用户，后续断言跳过'); }
  else {
    const fr = await api(PORT_A, 'POST', '/api/lan/friend-request', { token: A.token, body: { fromUserId: A.uid, toNumericId: target.numericId, message: 'hi same id', instanceId: target.instanceId } });
    console.log('  INFO 加好友响应: ' + JSON.stringify(fr.json).slice(0, 300));
    ok('跨实例同号加好友成功', fr.status === 200 && fr.json.ok !== false && !fr.json.error, fr.json);

    // 本机 outgoing 里应能查到（xlan 别名），否则前端一直显示「添加」
    let outRow = null;
    for (let i = 0; i < 10 && !outRow; i++) {
      const rq = await api(PORT_A, 'GET', '/api/lan/friend-requests?userId=' + encodeURIComponent(A.uid), { token: A.token });
      outRow = (rq.json.outgoing || []).find(x => String(x.toUserId || '').startsWith('xlan:'));
      if (!outRow) await new Promise(r => setTimeout(r, 800));
    }
    console.log('  INFO 本机 outgoing: ' + JSON.stringify(outRow).slice(0, 200));
    ok('本机 outgoing 里有跨实例 pending 记录（旧代码丢「不能添加自己为好友」）', !!outRow, outRow);

    // B 侧应收到申请
    const bInfo = await api(PORT_B, 'GET', '/api/lan/search?q=' + B.numericId, { token: B.token });
    ok('B 能搜到自己', ((bInfo.json.results) || []).some(r => r.isSelf === true || r.local === true), bInfo.json);
    let gotReq = null;
    for (let i = 0; i < 20 && !gotReq; i++) {
      const rq = await api(PORT_B, 'GET', '/api/lan/friend-requests?userId=' + encodeURIComponent(B.uid), { token: B.token });
      gotReq = [...(rq.json.pendingIncoming || []), ...(rq.json.incoming || [])].find(x => x && x.status === 'pending');
      if (!gotReq) await new Promise(r => setTimeout(r, 1000));
    }
    ok('B 侧收到好友申请', !!gotReq, gotReq);

    const acc = await api(PORT_B, 'POST', '/api/lan/friend-respond', { token: B.token, body: { requestId: gotReq && (gotReq.id || gotReq.requestId), action: 'accept', userId: B.uid } });
    ok('B 同意好友申请', acc.status === 200 && acc.json.ok !== false && !acc.json.error, acc.json);

    let both = false;
    for (let i = 0; i < 20 && !both; i++) {
      const fa = await api(PORT_A, 'GET', '/api/lan/friends?userId=' + encodeURIComponent(A.uid), { token: A.token });
      const fb = await api(PORT_B, 'GET', '/api/lan/friends?userId=' + encodeURIComponent(B.uid), { token: B.token });
      both = (fa.json.friends || []).length > 0 && (fb.json.friends || []).length > 0;
      if (!both) await new Promise(r => setTimeout(r, 1000));
    }
    ok('双方好友列表都有对方', both);
  }

  console.log('\n=== 结果: ' + pass + ' PASS / ' + fail + ' FAIL ===');
  try { plat.wss.close(); plat.app.close(); } catch {}
  stopAll();
  setTimeout(() => process.exit(fail ? 1 : 0), 500);
})().catch(e => { console.error('探针异常', e); stopAll(); process.exit(2); });
