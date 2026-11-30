/**
 * 关键路径：A 用 B 的 AI —— 加好友 → 申请授权 → B 批准 → 拉进群 → 群里对话
 * 验证「好友AI默认无权限、授权后可用」不是死路
 * 用法: node scripts/e2e-friend-ai-grant.mjs
 */
const BASE = process.env.BASE || 'http://127.0.0.1:3456';
const WSB = BASE.replace(/^http/, 'ws');
const stamp = Date.now().toString().slice(-6);
let pass = 0, fail = 0; const fails = [];
function ok(n, c, d) { if (c) { pass++; console.log('  PASS ' + n); } else { fail++; fails.push(n); console.log('  FAIL ' + n + (d !== undefined ? ' -> ' + JSON.stringify(d).slice(0, 500) : '')); } }
async function api(method, path, { token, body } = {}) {
  const h = { 'Content-Type': 'application/json' }; if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 300) }; }
  return { status: r.status, json: j };
}
const jp = t => { try { return JSON.parse(Buffer.from(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString()); } catch { return {}; } };

async function mk(tag) {
  // 连续跑多个 e2e 脚本会撞 authRateLimit（5 次/分钟），遇到 429 等待后重试
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await api('POST', '/api/auth/register', {
      body: { email: `${tag}_${stamp}@test.local`, password: 'Test123456', display_name: tag + stamp, agent_binding: 'auto_default' },
    });
    if (r.status === 429) {
      const wait = (r.json.retryAfter || 30) + 2;
      console.log(`  注册限流，等待 ${wait}s 后重试...`);
      await new Promise(res => setTimeout(res, wait * 1000));
      continue;
    }
    if (!r.json.accessToken) throw new Error('注册失败 ' + tag + ': ' + JSON.stringify(r.json));
    return { token: r.json.accessToken, uid: String(r.json.user.id), agentId: r.json.agent?.id, tag };
  }
  throw new Error('注册失败 ' + tag + ': 限流重试耗尽');
}

(async () => {
  console.log('\n=== 好友 AI 授权全链路 @ ' + BASE + ' ===\n');
  console.log('[1] 创建 A、B（各带自己的 AI）');
  const A = await mk('fa'), B = await mk('fb');
  ok('A 有自己的 AI', !!A.agentId, A);
  ok('B 有自己的 AI', !!B.agentId, B);
  console.log(`  A uid=${A.uid} ai=${A.agentId}`);
  console.log(`  B uid=${B.uid} ai=${B.agentId}`);

  console.log('\n[2] A 加 B 为好友');
  const fr = await api('POST', '/api/friends/request', { token: A.token, body: { fromUserId: A.uid, toUserId: B.uid, message: 'hi' } });
  ok('A 发好友申请', fr.status === 200 && fr.json.ok !== false, fr);
  const inc = (await api('GET', `/api/friends/requests?userId=${B.uid}`, { token: B.token })).json;
  const req = (inc.incoming || []).find(x => String(x.from_user_id) === A.uid) || (inc.incoming || [])[0];
  const acc = await api('POST', '/api/friends/respond', { token: B.token, body: { requestId: req?.id, action: 'accept' } });
  ok('B 接受好友', acc.status === 200 && acc.json.ok !== false, acc);

  console.log('\n[3] A 建群并拉 B 进群');
  const gid = `fag-${stamp}`;
  await api('POST', '/api/chats', { token: A.token, body: { id: gid, type: 'group', name: '授权测试群' } });
  await api('POST', '/api/participants', { token: A.token, body: { id: `fg1-${stamp}`, chatId: gid, userId: A.uid, role: 'owner' } });
  const pb = await api('POST', '/api/participants', { token: A.token, body: { id: `fg2-${stamp}`, chatId: gid, userId: B.uid } });
  ok('B 进群', pb.status === 200 && pb.json.ok !== false, pb);

  console.log('\n[4] A 未经授权拉 B 的 AI —— 应被拒（安全策略）');
  const bad = await api('POST', '/api/participants', { token: A.token, body: { id: `fga0-${stamp}`, chatId: gid, agentId: B.agentId } });
  ok('未授权时拉好友AI被拒', bad.status === 403 && bad.json.code === 'AGENT_NOT_GRANTED', bad);

  console.log('\n[5] A 申请使用 B 的 AI（scope=group）');
  const apply = await api('POST', '/api/agent-grants', { token: A.token, body: { agentId: B.agentId, scope: 'group', chatId: gid, note: '测试' } });
  ok('A 提交授权申请', apply.status === 201 && !!apply.json.grantId, apply);
  const grantId = apply.json.grantId;

  console.log('\n[6] B 查看收件箱并批准');
  const inbox = await api('GET', '/api/agent-grants/inbox', { token: B.token });
  const inItems = inbox.json.grants || inbox.json.items || inbox.json.inbox || (Array.isArray(inbox.json) ? inbox.json : []);
  ok('B 收件箱有申请', JSON.stringify(inbox.json).includes(String(grantId)), inbox);

  // 批准接口：PATCH /api/agent-grants/:id  {action:'accept'}
  const appr = await api('PATCH', `/api/agent-grants/${grantId}`, { token: B.token, body: { action: 'accept' } });
  ok('B 批准授权', appr.status === 200 && appr.json.ok !== false, appr);

  console.log('\n[7] A 再次拉 B 的 AI 入群 —— 应成功');
  const good = await api('POST', '/api/participants', { token: A.token, body: { id: `fga1-${stamp}`, chatId: gid, agentId: B.agentId } });
  ok('授权后拉好友AI成功', good.status === 200 && good.json.ok !== false, good);

  console.log('\n[8] A 在群里 @B的AI 对话（WS，最长 150s）');
  const ws = new WebSocket(`${WSB}/ws?id=${encodeURIComponent(A.uid)}&token=${encodeURIComponent(A.token)}`);
  const events = [];
  const opened = await new Promise(res => { const t = setTimeout(() => res(false), 15000); ws.onopen = () => { clearTimeout(t); res(true); }; ws.onerror = () => { clearTimeout(t); res(false); }; });
  ok('A 的 WS 连接', opened);
  if (opened) {
    ws.onmessage = e => { try { events.push(JSON.parse(e.data)); } catch {} };
    ws.send(JSON.stringify({ type: 'subscribe', chatId: gid }));
    await new Promise(r => setTimeout(r, 1200));

    const before = await api('GET', `/api/chats/${gid}/messages`, { token: A.token });
    const n0 = ((before.json.messages || [])).length;
    ws.send(JSON.stringify({ type: 'message', chatId: gid, content: '请只回复四个字：授权成功' }));

    let reply = null;
    for (let i = 0; i < 50; i++) {
      await new Promise(r => setTimeout(r, 3000));
      const after = await api('GET', `/api/chats/${gid}/messages`, { token: A.token });
      const msgs = after.json.messages || [];
      reply = msgs.slice(n0).find(m => /agent/i.test(String(m.sender_type || '')) && !JSON.stringify(m).includes('请只回复四个字'));
      if (reply) break;
    }
    ok('B 的 AI 在群里回复 A', !!reply, reply ? undefined : '150s 无回复');
    if (reply) console.log('  回复:', JSON.stringify(reply).slice(0, 300));

    const push = events.filter(e => e.type === 'message.new' && e.chatId === gid);
    ok('A 收到 WS 实时推送', push.length > 0, { 事件类型: [...new Set(events.map(e => e.type))] });
    ws.close();
  }

  console.log(`\n=== 结果: ${pass} 通过 / ${fail} 失败 ===`);
  if (fails.length) console.log('失败项:\n' + fails.map(f => ' - ' + f).join('\n'));
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常:', e); process.exit(2); });
