/**
 * 回归验证：两台引擎**都没配 LAN_SECRET**（用户默认 .env）时，跨实例加好友必须能成功。
 *
 * 旧行为：对端 LAN HTTP 入口 fail-closed（未配 LAN_SECRET → 403「未配置 LAN_SECRET…」），
 *         sendToPeer 把 403 当逻辑错误直接抛 → 前端报错，只能手动在每台引擎 .env 配同一个 LAN_SECRET。
 * 修复后：这种「缺密钥」类 403 且本机 Mesh 在线 → 改走 Mesh relay（已用 MESH_TOKEN 鉴权实例身份）。
 *
 * 跑法：node scripts/probe-addfriend-nosecret.mjs
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { WebSocketServer } from 'ws';
import { killTree } from './lib/kill-tree.mjs';

const ROOT = process.cwd();
const PORT_A = Number(process.env.PORT_A || 3471);
const PORT_B = Number(process.env.PORT_B || 3472);
const PLATFORM_PORT = Number(process.env.PLATFORM_PORT || 3470);
const MESH_TOKEN = 'probe-mesh-token-123456';
const stamp = Date.now().toString().slice(-6);

let pass = 0, fail = 0;
const ok = (n, c, d) => { if (c) { pass++; console.log('  PASS ' + n); } else { fail++; console.log('  FAIL ' + n + (d !== undefined ? ' -> ' + JSON.stringify(d).slice(0, 300) : '')); } };

async function api(port, method, p, { token, body } = {}) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  try {
    const r = await fetch('http://127.0.0.1:' + port + p, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 300) }; }
    return { status: r.status, json: j };
  } catch (e) { return { status: 0, json: { error: String((e && e.message) || e) } }; }
}

/* ── 极简假平台：Mesh 心跳 + 目录查询 + WS 中继（够跑通 relay RPC）── */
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
  const dataDir = path.join(ROOT, '.e2e-nosecret', tag);
  const logPath = path.join(ROOT, '.e2e-nosecret', tag + '.log');
  fs.mkdirSync(dataDir, { recursive: true });
  const out = fs.openSync(logPath, 'a');
  const tsxCli = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const env = {
    ...process.env,
    // ⚠️ 进程自带 cwd 的 .env 会覆盖同名环境变量（LINGXI_ENV_OVERRIDE 默认 true），
    //    必须显式关掉，否则探针设的 MESH_PLATFORM_URL/MESH_TOKEN 会被仓库 .env 顶掉 →
    //    引擎去连公网平台、relay 不可用，测试全假阳性失败。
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
  delete env.LAN_SECRET;      // ★ 关键：双方都没配 LAN_SECRET（用户默认 .env）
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
  fs.rmSync(path.join(ROOT, '.e2e-nosecret'), { recursive: true, force: true });
  console.log('\n=== 无 LAN_SECRET · 纯 Mesh 中继 加好友回归 ===');
  const plat = await startFakePlatform();
  startInst('instA', PORT_A); startInst('instB', PORT_B);
  const [ua, ub] = await Promise.all([waitUp(PORT_A), waitUp(PORT_B)]);
  ok('实例A 启动', ua); ok('实例B 启动', ub);
  if (!ua || !ub) { console.log('日志: .e2e-nosecret/instA.log instB.log'); stopAll(); process.exit(1); }

  const A = await mk(PORT_A, 'na'); const B = await mk(PORT_B, 'nb');
  console.log('  INFO A numericId=' + A.numericId + '  B numericId=' + B.numericId);

  // 两台引擎数字号各自从 10000 起（跨实例撞号是常态）。这里让 B 多注册一个号当目标，
  // 否则 A 本机会先命中「同号=自己」走本地捷径，测不到跨实例链路。
  await new Promise(r => setTimeout(r, 1500));
  const B2 = await mk(PORT_B, 'nc');
  console.log('  INFO B 第二个账号 numericId=' + B2.numericId);

  // 等 Mesh 心跳（30s 一跳）把用户目录注册上去
  let discovered = false;
  for (let i = 0; i < 25; i++) {
    const s = await api(PORT_A, 'GET', '/api/lan/search?q=' + B2.numericId, { token: A.token });
    const hit = (s.json.results || []).find(r => Number(r.numericId) === Number(B2.numericId) && !r.local);
    if (hit) { discovered = true; console.log('  INFO 搜索命中: ' + JSON.stringify(hit)); break; }
    await new Promise(r => setTimeout(r, 2000));
  }
  ok('A 能搜到 B（跨实例 / Mesh 目录）', discovered);

  // ★ 核心：加好友（不带 LAN_SECRET，走 Mesh relay）
  const fr = await api(PORT_A, 'POST', '/api/lan/friend-request', { token: A.token, body: { fromUserId: A.uid, toNumericId: B2.numericId, message: 'hi from probe' } });
  console.log('  INFO 加好友响应: ' + JSON.stringify(fr.json).slice(0, 300));
  ok('加好友成功（无 LAN_SECRET，走 Mesh 中继）', fr.status === 200 && fr.json.ok !== false && !fr.json.error, fr.json);

  // B2 侧收到 pending 申请
  let gotReq = null;
  for (let i = 0; i < 20 && !gotReq; i++) {
    const rq = await api(PORT_B, 'GET', '/api/lan/friend-requests?userId=' + encodeURIComponent(B2.uid), { token: B2.token });
    gotReq = [...(rq.json.pendingIncoming || []), ...(rq.json.incoming || [])].find(x => x && x.status === 'pending');
    if (!gotReq) await new Promise(r => setTimeout(r, 1000));
  }
  ok('B 收到好友申请', !!gotReq, gotReq);

  const acc = await api(PORT_B, 'POST', '/api/lan/friend-respond', { token: B2.token, body: { requestId: gotReq && (gotReq.id || gotReq.requestId), action: 'accept', userId: B2.uid } });
  ok('B 同意好友申请', acc.status === 200 && acc.json.ok !== false && !acc.json.error, acc.json);

  let bothFriends = false;
  for (let i = 0; i < 20 && !bothFriends; i++) {
    const fa = await api(PORT_A, 'GET', '/api/lan/friends?userId=' + encodeURIComponent(A.uid), { token: A.token });
    const fb = await api(PORT_B, 'GET', '/api/lan/friends?userId=' + encodeURIComponent(B2.uid), { token: B2.token });
    bothFriends = (fa.json.friends || []).length > 0 && (fb.json.friends || []).length > 0;
    if (!bothFriends) await new Promise(r => setTimeout(r, 1000));
  }
  ok('双方好友列表都有对方', bothFriends);

  console.log('\n=== 结果: ' + pass + ' PASS / ' + fail + ' FAIL ===');
  try { plat.wss.close(); plat.app.close(); } catch {}
  stopAll();
  setTimeout(() => process.exit(fail ? 1 : 0), 500);
})().catch(e => { console.error('探针异常', e); stopAll(); process.exit(2); });
