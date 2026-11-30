/**
 * 真实前端路径实测：WebSocket 群聊 + @AI 回复
 * 前端 app.js:1918 → ws.send({type:'message', chatId, content})
 * 用法: node scripts/e2e-ws-group-ai.mjs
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

(async () => {
  console.log('\n=== WebSocket 群聊 @AI 实测 @ ' + BASE + ' ===\n');
  console.log('[1] 注册（auto_default 自带 AI）');
  // 连跑多个 e2e 脚本会撞 authRateLimit（5 次/分钟），429 时等待重试
  let reg;
  for (let i = 0; i < 4; i++) {
    reg = await api('POST', '/api/auth/register', {
      body: { email: `ws_${stamp}@test.local`, password: 'Test123456', display_name: 'WS测' + stamp, agent_binding: 'auto_default' },
    });
    if (reg.status !== 429) break;
    const wait = (reg.json.retryAfter || 30) + 2;
    console.log(`  注册限流，等待 ${wait}s 后重试...`);
    await new Promise(r => setTimeout(r, wait * 1000));
  }
  ok('注册成功', reg.status === 200 && !!reg.json.accessToken, reg);
  if (!reg.json.accessToken) process.exit(1);
  const token = reg.json.accessToken;
  const uid = String(reg.json.user?.id || '');
  console.log('  uid=' + uid);

  const agent = reg.json.agent;
  const agentId = agent && agent.id;
  ok('注册时生成自己的 AI', !!agentId, agent ? undefined : 'reg.agent 缺失');
  console.log('  agent=' + agentId);

  console.log('\n[2] 建群 + 拉 AI 入群');
  const gid = `ws-grp-${stamp}`;
  ok('建群', (await api('POST', '/api/chats', { token, body: { id: gid, type: 'group', name: 'WS群' + stamp } })).status === 200);
  const pg = await api('POST', '/api/participants', { token, body: { id: `wpg-${stamp}`, chatId: gid, userId: uid, role: 'owner' } });
  ok('自己进群', pg.status === 200 && pg.json.ok !== false, pg);
  const pa = await api('POST', '/api/participants', { token, body: { id: `wpa-${stamp}`, chatId: gid, agentId: String(agentId), role: 'member' } });
  ok('AI 入群', pa.status === 200 && pa.json.ok !== false, pa);

  console.log('\n[3] WebSocket 连接');
  const url = `${WSB}/ws?id=${encodeURIComponent(uid)}&token=${encodeURIComponent(token)}`;
  const ws = new WebSocket(url);
  const events = [];
  const opened = await new Promise(res => {
    const t = setTimeout(() => res(false), 15000);
    ws.onopen = () => { clearTimeout(t); res(true); };
    ws.onerror = e => { clearTimeout(t); console.log('  ws error', e.message || ''); res(false); };
  });
  ok('WebSocket 连接成功', opened);
  if (!opened) process.exit(1);
  ws.onmessage = ev => { try { events.push(JSON.parse(ev.data)); } catch {} };
  // 前端真实流程：先订阅该 chat，否则 broadcast 按订阅过滤会收不到（broadcast() 只发给 subs.has(chatId) 的连接）
  ws.send(JSON.stringify({ type: 'subscribe', chatId: gid }));
  await new Promise(r => setTimeout(r, 1500));
  ok('WS 订阅成功', events.some(e => e.type === 'subscribed' && e.chatId === gid), events.slice(0, 3));

  console.log('\n[4] 群内发消息并等 AI 回复（最长 150s）');
  const before = await api('GET', `/api/chats/${gid}/messages`, { token });
  const nBefore = ((before.json.messages || (Array.isArray(before.json) ? before.json : [])) || []).length;
  const prompt = '请只回复四个字：我在群里';
  ws.send(JSON.stringify({ type: 'message', chatId: gid, content: prompt }));
  console.log('  已发送:', prompt);

  let reply = null, seen = [];
  for (let i = 0; i < 50; i++) {
    await new Promise(r => setTimeout(r, 3000));
    const after = await api('GET', `/api/chats/${gid}/messages`, { token });
    const msgs = after.json.messages || (Array.isArray(after.json) ? after.json : []);
    const fresh = msgs.slice(nBefore);
    fresh.forEach(m => { const s = JSON.stringify(m); if (!seen.includes(s)) seen.push(s); });
    reply = fresh.find(m => {
      const s = JSON.stringify(m);
      if (s.includes(prompt)) return false;
      // 必须是 AI/assistant 发的
      return /assistant|agent|ai/i.test(String(m.senderType || m.sender_type || m.role || '')) || m.agentId || m.agent_id;
    });
    if (reply) break;
    if (i === 10) console.log('  ...仍在等待 (30s)');
  }
  ok('AI 在群里回复', !!reply, reply ? undefined : { 界面消息数: seen.length, 样例: seen.slice(0, 2) });
  if (reply) console.log('  AI 回复:', JSON.stringify(reply).slice(0, 400));

  const wsAiEvents = events.filter(e => /message|reply|chunk|delta/i.test(String(e.type || '')));
  ok('WS 收到消息推送', wsAiEvents.length > 0, { 事件数: events.length, 类型: [...new Set(events.map(e => e.type))].slice(0, 12) });

  ws.close();
  console.log(`\n=== 结果: ${pass} 通过 / ${fail} 失败 ===`);
  if (fails.length) console.log('失败项:\n' + fails.map(f => ' - ' + f).join('\n'));
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常:', e); process.exit(2); });
