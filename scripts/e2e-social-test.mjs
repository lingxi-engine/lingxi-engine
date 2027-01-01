/**
 * 好友/好友聊天/建群/群里跟智能体聊天 —— 端到端 API 实测
 * 契约依据 src/routes/friends-chats.ts（camelCase 参数、userId 走 query）
 * 用法: node scripts/e2e-social-test.mjs
 * FIX-20261231-PROBE-ACCOUNT-RESIDUE: 跑完即清——测试会话与 *@test.local 账号一并删除，不再遗留线上。
 */
import { cleanupProbeUsers, cleanupProbeChats } from './lib/probe-cleanup.mjs';
const BASE = process.env.BASE || 'http://127.0.0.1:3456';
const stamp = Date.now().toString().slice(-6);
const A = { email: `e2e_a_${stamp}@test.local`, password: 'Test123456', name: `E2E甲${stamp}` };
const B = { email: `e2e_b_${stamp}@test.local`, password: 'Test123456', name: `E2E乙${stamp}` };
const C = { email: `e2e_c_${stamp}@test.local`, password: 'Test123456', name: `E2E丙${stamp}` };

let pass = 0, fail = 0;
const fails = [];
function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; fails.push(name); console.log(`  FAIL ${name} ${detail !== undefined ? '-> ' + JSON.stringify(detail).slice(0, 400) : ''}`); }
}

async function api(method, path, { token, body } = {}) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = `Bearer ${token}`;
  const r = await fetch(BASE + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  let j = null;
  const txt = await r.text();
  try { j = JSON.parse(txt); } catch { j = { raw: txt.slice(0, 300) }; }
  return { status: r.status, json: j };
}

async function register(u) {
  // 2026-12-30 FIX：/api/auth/register 默认强制校验邮箱验证码（REGISTRATION_REQUIRE_EMAIL_CODE 默认开），
  // 本脚本原来不带 email_code → 默认环境下三个账号全部 400 email_code_required，整套社交测试起不来。
  // 本地模式下 send-code 直接回 devCode，取来即用；配了 SMTP 的环境则跳过（没法读邮件）。
  let email_code;
  // 发码限流 = IP 桶 3 次/分 + 邮箱桶 3 次/分（src/middleware/rate-limit.ts codeSendRateLimit）。
  // 三个测试账号都从 127.0.0.1 发码，连续两轮 e2e 必撞 IP 桶 → 429 → 拿不到 devCode →
  // 注册 400 email_code_required。这里按 retryAfter 等窗口过去再试一次（最多等 65s）。
  let sc = await api('POST', '/api/auth/send-code', { body: { email: u.email, purpose: 'register' } });
  if (sc.status === 429) {
    const wait = Math.min(65, Math.max(1, Number(sc.json && sc.json.retryAfter) || 30));
    console.log(`  (send-code 429，等 ${wait}s 重试)`);
    await new Promise((r) => setTimeout(r, wait * 1000));
    sc = await api('POST', '/api/auth/send-code', { body: { email: u.email, purpose: 'register' } });
  }
  if (sc.json && sc.json.devCode) email_code = sc.json.devCode;
  const r = await api('POST', '/api/auth/register', { body: { email: u.email, password: u.password, display_name: u.name, agent_binding: 'skip', email_code } });
  if (r.status !== 200 && r.status !== 201) return { err: r };
  return { token: r.json.token || r.json.accessToken || r.json.access_token, user: r.json.user || {} };
}
async function login(u) {
  const r = await api('POST', '/api/auth/login', { body: { email: u.email, password: u.password } });
  if (r.status !== 200) return { err: r };
  return { token: r.json.token || r.json.accessToken, user: r.json.user || {} };
}
async function ensure(u) {
  const a = await register(u);
  if (a.token) return a;
  const l = await login(u); // 已存在则登录
  if (l.token) return l;
  // 两步都败：带出注册侧的真实错误。登录侧的「邮箱或密码错误」只是账号没建成的次生噪音，
  // 原来只回传它，会把「验证码没拿到 / 邮箱已注册」等真正原因盖掉。
  return { err: a.err || l.err, loginErr: l.err };
}
function jwt(t) {
  try { return JSON.parse(Buffer.from(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString()); } catch { return {}; }
}

(async () => {
  console.log(`\n=== LingXi 社交功能端到端实测 @ ${BASE} ===\n`);

  console.log('[0] 账号');
  const ra = await ensure(A), rb = await ensure(B), rc = await ensure(C);
  // 收集已建账号 id，供收尾清理（失败侧无 user）
  const probeUserIds = [ra.user && ra.user.id, rb.user && rb.user.id, rc.user && rc.user.id].filter(Boolean);
  ok('A 注册/登录', !!ra.token, ra.err && ra.err.json);
  ok('B 注册/登录', !!rb.token, rb.err && rb.err.json);
  ok('C 注册/登录', !!rc.token, rc.err && rc.err.json);
  if (!ra.token || !rb.token) { console.log('\n账号不可用，终止'); await cleanupProbeUsers(BASE, probeUserIds); process.exit(1); }
  const jA = jwt(ra.token), jB = jwt(rb.token);
  const uidA = String(jA.sub || jA.id || jA.uid || '');
  const uidB = String(jB.sub || jB.id || jB.uid || '');
  const nidA = String(jA.numeric_id || uidA);
  const nidB = String(jB.numeric_id || uidB);
  console.log(`  A: uid=${uidA} numeric=${nidA}`);
  console.log(`  B: uid=${uidB} numeric=${nidB}`);

  // ── 1. 加好友 ──
  console.log('\n[1] 加好友');
  let fr = await api('POST', '/api/friends/request', { token: ra.token, body: { fromUserId: uidA, toUserId: uidB, message: 'E2E' } });
  if (fr.status !== 200 || fr.json.ok === false) {
    // 回退用 numericId
    fr = await api('POST', '/api/friends/request', { token: ra.token, body: { fromUserId: nidA, toUserId: nidB, message: 'E2E' } });
  }
  ok('A->B 发好友申请', fr.status === 200 && fr.json.ok !== false, fr);

  const lb = await api('GET', `/api/friends/requests?userId=${nidB}`, { token: rb.token });
  const inc = lb.json.incoming || lb.json.requests || [];
  ok('B 看到待处理申请', Array.isArray(inc) && inc.length > 0, lb.json);
  const target = (Array.isArray(inc) ? inc : []).find(x =>
    String(x.from_user_id) === uidA || String(x.from_user_id) === nidA ||
    String(x.fromUserId) === uidA || String(x.fromUserId) === nidA) || (Array.isArray(inc) ? inc[0] : null);
  const reqId = target && (target.id || target.requestId);
  ok('申请记录可定位', !!reqId, target);

  if (reqId) {
    const rsp = await api('POST', '/api/friends/respond', { token: rb.token, body: { requestId: reqId, action: 'accept' } });
    ok('B 接受申请', rsp.status === 200 && rsp.json.ok !== false, rsp);
  }

  const flA = await api('GET', `/api/friends/list?userId=${nidA}`, { token: ra.token });
  const fA = flA.json.friends || [];
  ok('A 好友列表含 B', fA.some(f => [uidB, nidB].includes(String(f.friendId)) || [uidB, nidB].includes(String(f.friend_id)) || [uidB, nidB].includes(String(f.id))), flA.json);
  const flB = await api('GET', `/api/friends/list?userId=${nidB}`, { token: rb.token });
  const fB = flB.json.friends || [];
  ok('B 好友列表含 A', fB.some(f => [uidA, nidA].includes(String(f.friendId)) || [uidA, nidA].includes(String(f.friend_id)) || [uidA, nidA].includes(String(f.id))), flB.json);

  // ── 2. 好友私聊（按真实前端流程：建 chat -> 加双方 participant -> send-friend）──
  console.log('\n[2] 好友私聊');
  const dmId = `e2e-dm-${stamp}`;
  const mk = await api('POST', '/api/chats', { token: ra.token, body: { id: dmId, type: 'private', name: 'E2E私聊' } });
  ok('建私聊会话', mk.status === 200 && mk.json.ok !== false, mk);

  const p1 = await api('POST', '/api/participants', { token: ra.token, body: { id: `e2e-p1-${stamp}`, chatId: dmId, userId: uidA } });
  ok('A 入会话', p1.status === 200 && p1.json.ok !== false, p1);
  const p2 = await api('POST', '/api/participants', { token: ra.token, body: { id: `e2e-p2-${stamp}`, chatId: dmId, userId: uidB } });
  ok('A 拉好友 B 入会话', p2.status === 200 && p2.json.ok !== false, p2);

  const sf = await api('POST', `/api/chats/${dmId}/send-friend`, { token: ra.token, body: { content: 'E2E私聊消息-你好' } });
  ok('A 向好友发消息', sf.status === 200 && sf.json.ok !== false, sf);

  const msgsB = await api('GET', `/api/chats/${dmId}/messages`, { token: rb.token });
  const mArr = msgsB.json.messages || (Array.isArray(msgsB.json) ? msgsB.json : []);
  ok('B 能读到消息', mArr.some(m => JSON.stringify(m).includes('E2E私聊消息-你好')), { status: msgsB.status, n: mArr.length, body: mArr.length ? undefined : msgsB.json });

  const sf2 = await api('POST', `/api/chats/${dmId}/send-friend`, { token: rb.token, body: { content: 'B的回话' } });
  ok('B 回复 A', sf2.status === 200 && sf2.json.ok !== false, sf2);
  const msgsA = await api('GET', `/api/chats/${dmId}/messages`, { token: ra.token });
  const aArr = msgsA.json.messages || (Array.isArray(msgsA.json) ? msgsA.json : []);
  ok('A 能读到 B 的回复', aArr.some(m => JSON.stringify(m).includes('B的回话')), { n: aArr.length, body: aArr.length ? undefined : msgsA.json });

  // ── 3. 建群 ──
  console.log('\n[3] 建群');
  const gid = `e2e-grp-${stamp}`;
  const gc = await api('POST', '/api/chats', { token: ra.token, body: { id: gid, type: 'group', name: `E2E群${stamp}` } });
  ok('A 建群', gc.status === 200 && gc.json.ok !== false, gc);
  const g1 = await api('POST', '/api/participants', { token: ra.token, body: { id: `e2e-g1-${stamp}`, chatId: gid, userId: uidA } });
  ok('A 进群', g1.status === 200 && g1.json.ok !== false, g1);
  const g2 = await api('POST', '/api/participants', { token: ra.token, body: { id: `e2e-g2-${stamp}`, chatId: gid, userId: uidB } });
  ok('A 拉 B 进群', g2.status === 200 && g2.json.ok !== false, g2);

  const gp = await api('GET', `/api/chats/${gid}/participants`, { token: ra.token });
  const gParts = gp.json.participants || (Array.isArray(gp.json) ? gp.json : []);
  ok('群成员 >=2', gParts.length >= 2, gp.json);
  const grpMsgsB = await api('GET', `/api/chats/${gid}/messages`, { token: rb.token });
  ok('B 可访问群', grpMsgsB.status === 200, { status: grpMsgsB.status, body: grpMsgsB.json });

  // 群内普通消息（前端走 /api/messages 或 /api/chats/:id/send-friend）
  const gsend = await api('POST', `/api/chats/${gid}/send-friend`, { token: ra.token, body: { content: '群内消息测试' } });
  ok('群内发消息', gsend.status === 200 && gsend.json.ok !== false, gsend);
  const grpMsgsB2 = await api('GET', `/api/chats/${gid}/messages`, { token: rb.token });
  const gArr = grpMsgsB2.json.messages || (Array.isArray(grpMsgsB2.json) ? grpMsgsB2.json : []);
  ok('B 读到群内消息', gArr.some(m => JSON.stringify(m).includes('群内消息测试')), { n: gArr.length });

  // ── 4. 群里跟智能体聊天 ──
  // 已移出本脚本：这里只能拿到「别人的 AI」，必然触发授权拦截（设计如此，非 bug），
  // 且群聊真实通道是 WebSocket 而非 send-friend。专测见：
  //   scripts/e2e-ws-group-ai.mjs      —— 自己的 AI 在群里对话
  //   scripts/e2e-friend-ai-grant.mjs  —— 好友 AI 授权后对话

  // ── 5. 越权回归 ──
  console.log('\n[5] 越权回归');
  if (rc.token) {
    const s1 = await api('GET', `/api/chats/${dmId}/messages`, { token: rc.token });
    ok('陌生人C 读私聊被拒', s1.status === 403 || s1.status === 404, { status: s1.status, body: s1.json });
    const s2 = await api('POST', `/api/chats/${dmId}/send-friend`, { token: rc.token, body: { content: '越权注入' } });
    ok('陌生人C 往私聊发消息被拒', s2.status === 403 || s2.status === 404, { status: s2.status, body: s2.json });
    const s3 = await api('GET', `/api/friends/list?userId=${nidA}`, { token: rc.token });
    ok('陌生人C 读A好友列表被拒', s3.status === 403, { status: s3.status });
    const s4 = await api('POST', '/api/friends/request', { token: rc.token, body: { fromUserId: uidA, toUserId: String(jwt(rc.token).sub), message: '伪造' } });
    ok('陌生人C 冒充A发申请被拒', s4.status === 403, { status: s4.status, body: s4.json });
  }

  console.log(`\n=== 结果: ${pass} 通过 / ${fail} 失败 ===`);
  if (fails.length) console.log('失败项:\n' + fails.map(f => ' - ' + f).join('\n'));
  // 收尾清理（best-effort）：先删测试会话，再删测试账号，避免线上残留
  await cleanupProbeChats(BASE, [dmId, gid], ra.token);
  await cleanupProbeUsers(BASE, probeUserIds);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('脚本异常:', e); process.exit(2); });
