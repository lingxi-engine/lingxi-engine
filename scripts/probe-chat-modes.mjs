/**
 * 群聊 7 种协作模式逐模式实测（观察型探针，不改数据）
 * 用法: node scripts/probe-chat-modes.mjs [mode1,mode2,...]
 * 输出每种模式：触发次数 / 回复条数 / 是否有总结 / 耗时 / 事件类型统计
 */
const BASE = process.env.BASE || 'http://127.0.0.1:3456';
const WSB = BASE.replace(/^http/, 'ws');
const stamp = Date.now().toString().slice(-6);

async function api(method, path, { token, body } = {}) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 300) }; }
  return { status: r.status, json: j };
}

const MODES = process.argv[2] ? process.argv[2].split(',') : ['free', 'route', 'debate', 'chain', 'roundtable', 'vote', 'brainstorm'];

(async () => {
  let reg;
  for (let i = 0; i < 4; i++) {
    reg = await api('POST', '/api/auth/register', {
      body: { email: `pm_${stamp}@test.local`, password: 'Test123456', display_name: 'PM' + stamp, agent_binding: 'auto_default' },
    });
    if (reg.status !== 429) break;
    await new Promise(r => setTimeout(r, 15000));
  }
  if (!reg.json.accessToken) { console.log('REG FAIL', reg); process.exit(1); }
  const token = reg.json.accessToken;
  const uid = String(reg.json.user?.id || '');
  const myAgent = reg.json.agent?.id;

  // 同一账号再多注册 2 个 AI（用于 2+ 参与者模式；别人的 AI 需授权，同账号的不需要）
  const extraAgentIds = [];
  for (const [i, nm] of [[1, '分析师'], [2, '批判者']]) {
    const ra = await api('POST', '/api/agents/register', {
      token, body: { userId: uid, displayName: nm + stamp, personality: '你是一个' + nm, autonomy: 'full' },
    });
    extraAgentIds.push(ra.json?.agent?.id);
    console.log('register agent', nm, '->', ra.status, ra.json?.agent?.id);
  }
  const agent2 = extraAgentIds[0];
  const agent3 = extraAgentIds[1];
  console.log('uid=' + uid, 'myAgent=' + myAgent, 'agent2=' + agent2, 'agent3=' + agent3);

  for (const mode of MODES) {
    console.log('\n════════ ' + mode + ' ════════');
    const gid = `pm-${mode}-${stamp}`;
    await api('POST', '/api/chats', { token, body: { id: gid, type: 'group', name: 'PM ' + mode } });
    await api('POST', '/api/participants', { token, body: { id: `p-own-${mode}-${stamp}`, chatId: gid, userId: uid, role: 'owner' } });
    await api('POST', '/api/participants', { token, body: { id: `p-a1-${mode}-${stamp}`, chatId: gid, agentId: String(myAgent), role: 'member' } });
    if (agent2) await api('POST', '/api/participants', { token, body: { id: `p-a2-${mode}-${stamp}`, chatId: gid, agentId: String(agent2), role: 'member' } });
    if (agent3) {
      const r3 = await api('POST', '/api/participants', { token, body: { id: `p-a3-${mode}-${stamp}`, chatId: gid, agentId: String(agent3), role: 'member' } });
      if (r3.status !== 200) console.log('  add agent3 ->', r3.status, JSON.stringify(r3.json).slice(0, 150));
    }
    const plist = await api('GET', `/api/chats/${gid}/participants`, { token });
    console.log('  participants:', (plist.json.participants || []).map(p => `${p.agent_id || p.user_id}`).join(','));
    const mr = await api('POST', `/api/chats/${gid}/mode`, { token, body: { mode } });
    console.log('set mode ->', mr.status, JSON.stringify(mr.json).slice(0, 120));

    const ws = new WebSocket(`${WSB}/ws?id=${encodeURIComponent(uid)}&token=${encodeURIComponent(token)}`);
    const events = [];
    const opened = await new Promise(res => {
      const t = setTimeout(() => res(false), 15000);
      ws.onopen = () => { clearTimeout(t); res(true); };
      ws.onerror = () => { clearTimeout(t); res(false); };
    });
    if (!opened) { console.log('  WS FAIL'); continue; }
    ws.onmessage = ev => { try { events.push({ t: Date.now(), ...JSON.parse(ev.data) }); } catch {} };
    ws.send(JSON.stringify({ type: 'subscribe', chatId: gid }));
    await new Promise(r => setTimeout(r, 800));

    const t0 = Date.now();
    let prompt = '对比一下 React 和 Vue 的优缺点';
    if (mode === 'vote') prompt = '方案：方案A/方案B/方案C，你选哪个？';
    if (mode === 'brainstorm') prompt = '给用户增长想几个创意点子';
    if (mode === 'chain') prompt = '写一段 100 字的产品介绍';
    ws.send(JSON.stringify({ type: 'message', chatId: gid, content: prompt }));

    // 等待：直到 10s 无新事件 或 180s
    let last = Date.now();
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 1500));
      const n = events.length;
      await new Promise(r => setTimeout(r, 100));
      if (events.length > n) last = Date.now();
      const starts = events.filter(e => e.type === 'agent.streaming.start').length;
      const ends = events.filter(e => e.type === 'agent.streaming.end').length;
      if (starts > 0 && starts === ends && Date.now() - last > 12000) break;
    }

    const starts = events.filter(e => e.type === 'agent.streaming.start');
    const ends = events.filter(e => e.type === 'agent.streaming.end');
    const msgs = events.filter(e => e.type === 'message.new' && (e.senderType === 'agent' || String(e.senderId || '').startsWith('agent:')));
    const errs = events.filter(e => e.type === 'error');
    const types = {};
    events.forEach(e => types[e.type] = (types[e.type] || 0) + 1);
    console.log('  elapsed=%ds starts=%d ends=%d agentMsgs=%d errors=%d', Math.round((Date.now() - t0) / 1000), starts.length, ends.length, msgs.length, errs.length);
    console.log('  eventTypes:', JSON.stringify(types));
    msgs.forEach((m, i) => {
      const c = String(m.content || '').replace(/\s+/g, ' ');
      console.log(`   [${i + 1}] ${String(m.senderId || '').slice(0, 24)} len=${c.length} :: ${c.slice(0, 110)}`);
    });
    if (errs.length) console.log('  ERR:', JSON.stringify(errs.slice(0, 2)).slice(0, 300));
    ws.close();
    await new Promise(r => setTimeout(r, 2000));
  }
  console.log('\nDONE');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(2); });
