/**
 * 双实例（模拟两台电脑）真实端到端验证
 * 起两个独立引擎进程（不同端口/不同数据目录/相同 LAN_SECRET+发现端口），两个账号互相：
 *   1 注册登录  2 局域网发现  3 加好友  4 私聊  5 建群+邀请+群聊  6 好友AI权限闸门
 * 用法: node scripts/e2e-dual-instance.mjs
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { killTree } from './lib/kill-tree.mjs';

const ROOT = process.cwd();
const PORT_A = Number(process.env.PORT_A || 3461);
const PORT_B = Number(process.env.PORT_B || 3462);
const DISC_PORT = Number(process.env.E2E_DISC_PORT || 34580);
const LAN_SECRET = 'e2e-shared-lan-secret-123456';
const stamp = Date.now().toString().slice(-6);
let pass = 0, fail = 0; const fails = [];
function ok(n, c, d) {
  if (c) { pass++; console.log('  PASS ' + n); }
  else { fail++; fails.push(n); console.log('  FAIL ' + n + (d !== undefined ? ' -> ' + JSON.stringify(d).slice(0, 400) : '')); }
}
function info(n, v) { console.log('  INFO ' + n + ': ' + JSON.stringify(v).slice(0, 400)); }

async function api(port, method, p, { token, body } = {}) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  try {
    const r = await fetch('http://127.0.0.1:' + port + p, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 300) }; }
    return { status: r.status, json: j };
  } catch (e) { return { status: 0, json: { error: String((e && e.message) || e) } }; }
}

const procs = [];
function startInst(tag, port) {
  const dataDir = path.join(ROOT, '.e2e-dual', (process.env.E2E_TAG || '') + tag);
  const logPath = path.join(ROOT, '.e2e-dual', (process.env.E2E_TAG || '') + tag + '.log');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const out = fs.openSync(logPath, 'a');
  const tsxCli = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const p = spawn(process.execPath, [tsxCli, 'index.ts', '--port', String(port), '--data-dir', dataDir], { cwd: ROOT, stdio: ['ignore', out, out],
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, LINGXI_DATA_DIR: dataDir, LAN_SECRET, LAN_DISCOVERY_PORT: String(DISC_PORT),
      JWT_SECRET: 'jwt-' + tag + '-' + stamp, NODE_ENV: 'test', REGISTRATION_REQUIRE_EMAIL_CODE: 'false' } });
  procs.push(p);
  console.log('  [' + tag + '] pid=' + p.pid + ' port=' + port + ' log=' + logPath);
  return p;
}
function stopAll() { for (const p of procs) { killTree(p, 'inst'); } }
// 异常退出/被打断时也要把子进程树带走，别留孤儿实例占端口
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) { process.on(sig, function () { stopAll(); process.exit(1); }); }
process.on('exit', function () { stopAll(); });;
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
  for (let a = 0; a < 5; a++) {
    const r = await api(port, 'POST', '/api/auth/register', {
      body: { email: tag + '_' + stamp + '@test.local', password: 'Test123456', display_name: tag + stamp, agent_binding: 'auto_default' },
    });
    if (r.status === 429) { await new Promise(s => setTimeout(s, (r.json.retryAfter || 30) * 1000)); continue; }
    if (!r.json.accessToken) throw new Error('注册失败 ' + tag + '@' + port + ': ' + JSON.stringify(r.json).slice(0, 300));
    return { port, token: r.json.accessToken, uid: String(r.json.user.id), agentId: r.json.agent && r.json.agent.id,
      numericId: r.json.user.numericId != null ? r.json.user.numericId : r.json.user.numeric_id, tag };
  }
  throw new Error('注册限流重试耗尽 ' + tag);
}

(async () => {
  console.log('\n=== 双实例端到端 @ 127.0.0.1:' + PORT_A + ' / ' + PORT_B + '  (LAN 发现端口 ' + DISC_PORT + ') ===\n');
  console.log('[0] 启动两个引擎实例');
  startInst('instA', PORT_A); startInst('instB', PORT_B);
  const rUp = await Promise.all([waitUp(PORT_A), waitUp(PORT_B)]);
  ok('实例A 启动成功', rUp[0]); ok('实例B 启动成功', rUp[1]);
  if (!rUp[0] || !rUp[1]) { info('日志', '见 .e2e-dual/instA.log 与 instB.log'); stopAll(); process.exit(1); }

  console.log('\n[1] 两个实例各自注册一个账号（= 两台电脑各登录一个账号）');
  const A = await mk(PORT_A, 'da'); const B = await mk(PORT_B, 'db');
  ok('A 注册成功（带自己的AI）', !!A.uid && !!A.token);
  ok('B 注册成功（带自己的AI）', !!B.uid && !!B.token);
  info('A', { uid: A.uid, ai: A.agentId, numericId: A.numericId, port: A.port });
  info('B', { uid: B.uid, ai: B.agentId, numericId: B.numericId, port: B.port });

  console.log('\n[2] 两个实例的 LAN 身份 / 互相发现');
  const stA = (await api(PORT_A, 'GET', '/api/lan/status', { token: A.token })).json;
  const stB = (await api(PORT_B, 'GET', '/api/lan/status', { token: B.token })).json;
  const instA = stA.instanceId, instB = stB.instanceId;
  ok('实例A 有稳定 instanceId', !!instA, stA);
  ok('实例B 有稳定 instanceId', !!instB, stB);
  ok('两个实例 instanceId 不同（真·两个实例）', !!instA && !!instB && instA !== instB);
  const pick = (u, st) => (u.numericId != null ? u.numericId : (st.numericId != null ? st.numericId : (st.self && st.self.numericId)));
  const nidA = pick(A, stA), nidB = pick(B, stB);
  info('numericId', { A: nidA, B: nidB });

  let seenAtoB = false, seenBtoA = false;
  for (let i = 0; i < 40 && !(seenAtoB && seenBtoA); i++) {
    const pa = (await api(PORT_A, 'GET', '/api/lan/peers', { token: A.token })).json;
    const pb = (await api(PORT_B, 'GET', '/api/lan/peers', { token: B.token })).json;
    seenAtoB = (pa.peers || []).some(p => p.instanceId === instB);
    seenBtoA = (pb.peers || []).some(p => p.instanceId === instA);
    if (i === 0) info('A 看到的邻居', pa.peers || pa);
    if (!(seenAtoB && seenBtoA)) await new Promise(s => setTimeout(s, 1500));
  }
  ok('A 发现实例B（LAN 邻居互通）', seenAtoB);
  ok('B 发现实例A（LAN 邻居互通）', seenBtoA);

  // 灯塔 3s 一发，等对方广播里带上刚注册的用户（否则建群会「未找到实例上的用户」）
  let usersSynced = false;
  for (let i = 0; i < 30 && !usersSynced; i++) {
    const pa = (await api(PORT_A, 'GET', '/api/lan/peers', { token: A.token })).json;
    const pb = (await api(PORT_B, 'GET', '/api/lan/peers', { token: B.token })).json;
    const pbUsers = (((pa.peers || []).find(p => p.instanceId === instB) || {}).users) || [];
    const paUsers = (((pb.peers || []).find(p => p.instanceId === instA) || {}).users) || [];
    const hasB = pbUsers.some(u => String(u.userId || u.id) === B.uid);
    const hasA = paUsers.some(u => String(u.userId || u.id) === A.uid);
    usersSynced = hasA && hasB;
    if (!usersSynced) await new Promise(s => setTimeout(s, 1500));
    else info('灯塔用户同步完成', { A看到B的用户: pbUsers, B看到A的用户: paUsers});
  }
  ok('灯塔里的用户列表已同步（双向）', usersSynced);

  console.log('\n[3] 跨实例加好友');
  const toNid = nidB != null ? nidB : Number(B.uid);
  const fr = await api(PORT_A, 'POST', '/api/lan/friend-request', { token: A.token, body: { toNumericId: Number(toNid), instanceId: instB, message: 'hi from A' } });
  ok('A 向 B 发好友申请', (fr.status === 200 && fr.json.ok !== false) || fr.status === 201, fr);
  let reqId = null, hitReq = null;
  for (let i = 0; i < 25 && !reqId; i++) {
    const inc = (await api(PORT_B, 'GET', '/api/lan/friend-requests?userId=' + B.uid, { token: B.token })).json;
    const list = inc.incoming || inc.requests || [];
    hitReq = list.find(x => String(x.fromNumericId != null ? x.fromNumericId : x.from_numeric_id) === String(nidA)
      || String(x.fromUserId != null ? x.fromUserId : x.from_user_id) === A.uid) || list[0];
    if (hitReq) { reqId = hitReq.requestId != null ? hitReq.requestId : (hitReq.request_id != null ? hitReq.request_id : hitReq.id); info('B 收到的申请', hitReq); }
    else await new Promise(s => setTimeout(s, 1000));
  }
  ok('B 侧收到好友申请', !!reqId);
  let acc = { status: 0, json: {} };
  if (reqId) acc = await api(PORT_B, 'POST', '/api/lan/friend-respond', { token: B.token, body: { requestId: reqId, action: 'accept', userId: B.uid } });
  ok('B 接受好友申请', acc.status === 200 && acc.json.ok !== false, acc);

  let fa = [], fb = [];
  for (let i = 0; i < 15; i++) {
    fa = (await api(PORT_A, 'GET', '/api/lan/friends?userId=' + A.uid, { token: A.token })).json.friends || [];
    fb = (await api(PORT_B, 'GET', '/api/lan/friends?userId=' + B.uid, { token: B.token })).json.friends || [];
    if (fa.length && fb.length) break;
    await new Promise(s => setTimeout(s, 1000));
  }
  ok('A 好友列表出现 B', fa.length > 0, fa);
  ok('B 好友列表出现 A', fb.length > 0, fb);
  if (fa[0]) info('A 的好友对象', fa[0]);
  const chatId = fa[0] ? (fa[0].chatId || fa[0].chat_id) : null;

  console.log('\n[4] 跨实例私聊');
  if (chatId) {
    const msg = '双实例私聊测试 ' + stamp;
    const s = await api(PORT_A, 'POST', '/api/chats/' + chatId + '/send-friend', { token: A.token, body: { content: msg } });
    ok('A 发送私聊消息', s.status === 200 && s.json.ok !== false, s);
    let got = false, reread = null;
    for (let i = 0; i < 20 && !got; i++) {
      reread = (await api(PORT_B, 'GET', '/api/chats/' + chatId + '/messages', { token: B.token })).json;
      got = JSON.stringify(reread).includes(msg);
      if (!got) await new Promise(s2 => setTimeout(s2, 1000));
    }
    ok('B 收到 A 的私聊消息（跨实例内容一致）', got, reread);
  } else ok('拿到好友会话 chatId', false, fa[0]);

  console.log('\n[5] 跨实例建群 + 邀请 + 群聊');
  const gname = '双实例群-' + stamp;
  const aliasB = 'xlan:' + instB + ':' + B.uid;
  const gc = await api(PORT_A, 'POST', '/api/lan/group-create', { token: A.token, body: { name: gname, memberIds: [aliasB], memberNumericIds: [], chatMode: 'free' } });
  ok('A 建群（成员含跨实例的 B）', gc.status === 200 && gc.json.ok !== false, gc);
  const groupId = gc.json.transformGroupId || gc.json.groupId || gc.json.chatId || gc.json.id || null;
  info('groupId', groupId);

  let inviteId = null;
  for (let i = 0; i < 25 && !inviteId; i++) {
    const inv = (await api(PORT_B, 'GET', '/api/lan/group-invites?userId=' + B.uid, { token: B.token })).json;
    const l = inv.invites || [];
    if (l.length) { inviteId = l[0].inviteId != null ? l[0].inviteId : l[0].id; info('B 收到的群邀请', l[0]); }
    else await new Promise(s => setTimeout(s, 1000));
  }
  ok('B 收到群邀请', !!inviteId);
  if (inviteId) {
    const ac = await api(PORT_B, 'POST', '/api/lan/group-invite/accept', { token: B.token, body: { inviteId, userId: B.uid } });
    ok('B 接受群邀请', ac.status === 200 && ac.json.ok !== false, ac);
  }
  if (groupId) {
    const gmsg = '双实例群聊测试 ' + stamp;
    const sm = await api(PORT_A, 'POST', '/api/lan/group-message', { token: A.token, body: { groupId, content: gmsg, senderUserId: A.uid } });
    ok('A 在跨实例群里发消息', sm.status === 200 && sm.json.ok !== false, sm);
    const humanChat = 'langroup-' + groupId + '-human';
    let seen = false, g = null;
    for (let i = 0; i < 25 && !seen; i++) {
      const r1 = (await api(PORT_B, 'GET', '/api/chats/' + humanChat + '/messages', { token: B.token })).json;
      const r2 = (await api(PORT_B, 'GET', '/api/lan/group?groupId=' + groupId, { token: B.token })).json;
      g = { messages: r1, group: r2 };
      seen = JSON.stringify(r1).includes(gmsg) || JSON.stringify(r2).includes(gmsg);
      if (!seen) await new Promise(s => setTimeout(s, 1000));
    }
    info('B 群里读到的消息体', g);
    ok('B 在群里看到 A 的消息', seen, g);
  }

  console.log('\n[6] 好友 AI 权限闸门（跨实例）');
  if (groupId && B.agentId) {
    const bad = await api(PORT_A, 'POST', '/api/participants', { token: A.token, body: { id: 'dup-bad-' + stamp, chatId: groupId, agentId: B.agentId } });
    ok('未授权时拉好友AI被拒（安全策略）', bad.status === 403 && bad.json.code === 'AGENT_NOT_GRANTED', bad);

    // 6-1 真实 UI 路径：A 端「可用 AI 列表」里必须能看到 B 的 AI（带真实 agentId）
    const avail2 = await api(PORT_A, 'GET', '/api/agent-grants/available?chatId=' + encodeURIComponent(groupId), { token: A.token });
    const members = (avail2.json && avail2.json.members) || [];
    info('A 端 available 条目', members.map(m => ({ id: m.id, type: m.type, remote: !!m.remote, grantStatus: m.grantStatus })));
    const remoteEntry = members.find(m => m && m.remote === true && m.type === 'agent' && m.id);
    ok('A 端能看到跨实例好友的 AI（含真实 agentId）', !!remoteEntry, remoteEntry || { hint: 'lan_remote_identities 里没有该好友的 agent_id' });
    const uiAgentId = remoteEntry ? String(remoteEntry.id) : String(B.agentId);

    // 6-2 用 UI 拿到的 agentId 发起申请（跨实例应转发给 B 引擎建 pending）
    const apply = await api(PORT_A, 'POST', '/api/agent-grants', { token: A.token, body: { agentId: uiAgentId, scope: 'group', chatId: groupId, note: 'dual' } });
    info('跨实例申请使用好友AI（设计上需 B 手动批准）', { agentIdUsed: uiAgentId, status: apply.status, json: apply.json });
    ok('跨实例好友AI申请被受理（201 新建 / 409 已存在）', apply.status === 201 || apply.status === 409, apply);

    // 6-3 B 端收件箱应出现这条待批申请
    const inbox = await api(PORT_B, 'GET', '/api/agent-grants/inbox', { token: B.token });
    info('B 端待批收件箱', inbox.json);
  } else info('跳过好友AI步骤', { groupId, agentIdB: B.agentId });
  console.log('\n[6.5] B 批准授权后，A 真的把好友 AI 拉进群并驱动它回话');
  if (groupId && B.agentId) {
    const availBefore = await api(PORT_A, 'GET', '/api/agent-grants/available?chatId=' + encodeURIComponent(groupId), { token: A.token });
    const mB = ((availBefore.json && availBefore.json.members) || []).find(m => m && m.remote === true && m.type === 'agent' && m.id);
    info('A 端 available（批准前）', mB ? { agentId: mB.id, grantStatus: mB.grantStatus } : availBefore.json);
    ok('批准前状态是 pending', !!mB && mB.grantStatus === 'pending', mB);
    const uiAgent2 = mB ? String(mB.id) : String(B.agentId);

    const inbox2 = await api(PORT_B, 'GET', '/api/agent-grants/inbox', { token: B.token });
    const items = (inbox2.json && inbox2.json.items) || [];
    const target = items.find(g => String(g.agent_id) === String(B.agentId) && g.status === 'pending');
    ok('B 端收件箱里有这条待批申请', !!target, items.map(g => ({ id: g.id, status: g.status, scope: g.scope, chatId: g.chat_id })));

    if (target) {
      const acc = await api(PORT_B, 'PATCH', '/api/agent-grants/' + target.id, { token: B.token, body: { action: 'accept' } });
      ok('B 点了「同意」', acc.status === 200 && acc.json && acc.json.status === 'accepted', acc);
      await new Promise(s => setTimeout(s, 6000)); // 等远程状态缓存过期
      const availAfter = await api(PORT_A, 'GET', '/api/agent-grants/available?chatId=' + encodeURIComponent(groupId), { token: A.token });
      const mAfter = ((availAfter.json && availAfter.json.members) || []).find(m => m && m.remote === true && m.type === 'agent' && m.id);
      info('A 端 available（批准后）', mAfter ? { agentId: mAfter.id, grantStatus: mAfter.grantStatus } : availAfter.json);
      ok('A 端状态变成 accepted（授权生效）', !!mAfter && mAfter.grantStatus === 'accepted', mAfter);

      const add = await api(PORT_A, 'POST', '/api/participants', { token: A.token, body: { id: 'dup-ai-' + stamp, chatId: groupId, agentId: uiAgent2 } });
      ok('A 把好友的 AI 拉进群成功（不再被闸门拦）', add.status === 200 && add.json && add.json.ok === true, add);

      const t2 = await api(PORT_A, 'POST', '/api/lan/group-agent-topic', { token: A.token, body: { groupId, topic: '用一句话说：你现在是谁的 AI', senderUserId: A.uid } });
      info('批准后触发群智能体话题', { status: t2.status, json: JSON.stringify(t2.json).slice(0, 200) });

      const agentsChat2 = 'langroup-' + groupId + '-agents';
      let got = '';
      for (let i = 0; i < 20 && !got; i++) {
        await new Promise(s => setTimeout(s, 3000));
        const rr = (await api(PORT_A, 'GET', '/api/chats/' + agentsChat2 + '/messages', { token: A.token })).json;
        const lst = (rr && rr.messages) || [];
        const hit = lst.filter(m => String(m.sender_id || '').includes(String(B.agentId))).pop();
        if (hit) got = String(hit.content || '').slice(0, 200);
      }
      ok('授权后 A 在群里真的驱动了 B 的 AI 并收到回复', !!got, got);
    }
  } else info('跳过好友AI批准步骤', { groupId, agentIdB: B.agentId });

  console.log('\n[7] 群里 @ 对方智能体（跨实例调用 B 引擎的 AI）');
  if (groupId && B.agentId) {
    const agentsChat = 'langroup-' + groupId + '-agents';
    const triggers = [
      await api(PORT_A, 'POST', '/api/lan/group-agent-topic', { token: A.token, body: { groupId, topic: '用一句话说：你好，我是哪个引擎上的 AI', senderUserId: A.uid } }),
      await api(PORT_B, 'POST', '/api/lan/group-agent-topic', { token: B.token, body: { groupId, topic: '用一句话说：你好，我是哪个引擎上的 AI', senderUserId: B.uid } }),
    ];
    info('触发群智能体话题', triggers.map(r => ({ status: r.status, json: JSON.stringify(r.json).slice(0, 160) })));
    let sawRemoteAgentOnB = false, sawRemoteAgentOnA = false, replyOnA = '', replyOnB = '';
    for (let i = 0; i < 40 && !(sawRemoteAgentOnB && sawRemoteAgentOnA); i++) {
      await new Promise(s => setTimeout(s, 3000));
      const rb = (await api(PORT_B, 'GET', '/api/chats/' + agentsChat + '/messages', { token: B.token })).json;
      const ra = (await api(PORT_A, 'GET', '/api/chats/' + agentsChat + '/messages', { token: A.token })).json;
      const listB = rb.messages && Array.isArray(rb.messages) ? rb.messages : [];
      const listA = ra.messages && Array.isArray(ra.messages) ? ra.messages : [];
      const hitB = listB.find(m => String(m.sender_id || '').includes(B.agentId));
      const hitA = listA.find(m => String(m.sender_id || '').includes(B.agentId));
      if (hitB && !replyOnB) replyOnB = String(hitB.content || '').slice(0, 200);
      if (hitA && !replyOnA) replyOnA = String(hitA.content || '').slice(0, 200);
      sawRemoteAgentOnB = !!hitB; sawRemoteAgentOnA = !!hitA;
    }
    info('B引擎自己的AI回复', replyOnB);
    info('A引擎侧看到B的AI回复（跨实例同步）', replyOnA);
    ok('B 的引擎跑了自己的智能体并回了话', sawRemoteAgentOnB, replyOnB);
    ok('A 侧也收到了 B 智能体的回复（跨引擎同步）', sawRemoteAgentOnA, replyOnA);
  } else info('跳过群智能体步骤', { groupId, agentIdB: B.agentId });

  console.log('\n=== 结果: PASS ' + pass + ' / FAIL ' + fail + ' ===');
  if (fails.length) console.log('失败项: ' + fails.join(' | '));
  console.log('日志: .e2e-dual/instA.log, .e2e-dual/instB.log');
  stopAll();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('脚本异常:', e); stopAll(); process.exit(1); });
