// 群聊 AI 回复：两条路径都验
//  A) 自己家的 AI 在群里 → 直接回复
//  B) 别人的 AI 在群里 → 未授权被拦(设计) → 申请授权 → 主人同意 → 再问能回复
const B = process.env.PROBE_BASE || 'http://127.0.0.1:3457';
const tag = 'gr' + Date.now().toString(36).slice(-5);
const PW = 'Test123456';
const sleep = (ms) => new Promise(s => setTimeout(s, ms));

async function req(method, path, body, token) {
  const hasBody = body !== undefined && body !== null && method !== 'GET' && method !== 'HEAD';
  const r = await fetch(B + path, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
    body: hasBody ? JSON.stringify(body) : undefined,
  });
  let j = null; try { j = await r.json(); } catch { j = null; }
  return { status: r.status, body: j };
}
const ok = (v) => (v ? '✅' : '❌');

async function register(name) {
  for (let i = 0; i < 10; i++) {
    const r = await req('POST', '/api/auth/register', {
      email: tag + '-' + name + '@probe.test', password: PW,
      display_name: tag + '-' + name, agent_binding: 'auto_default',
    });
    if (r.status === 429) { await sleep(13000); continue; }
    return r;
  }
  return { status: 429, body: {} };
}

function connectWs(nid, token) {
  const url = B.replace(/^http/, 'ws') + '/ws?id=' + nid + '&token=' + encodeURIComponent(token);
  const ws = new WebSocket(url);
  const state = { events: [], reply: null, blocked: null };
  ws.onmessage = (ev) => {
    let m; try { m = JSON.parse(String(ev.data)); } catch { return; }
    state.events.push(m.type);
    if (m.type === 'agent_grant.blocked') state.blocked = m;
    const st = String(m.sender_type || m.senderType || (m.message && m.message.sender_type) || '');
    const content = m.content || (m.message && m.message.content) || '';
    if (st === 'agent' && content) state.reply = content;
  };
  return new Promise((resolve, reject) => {
    ws.onopen = () => resolve({ ws, state });
    ws.onerror = () => reject(new Error('ws error'));
    setTimeout(() => reject(new Error('ws open timeout')), 8000);
  });
}

async function askAndWait(conn, chatId, text, ms = 100000) {
  conn.state.events.length = 0; conn.state.reply = null; conn.state.blocked = null;
  conn.ws.send(JSON.stringify({ type: 'subscribe', chatId }));
  await sleep(500);
  conn.ws.send(JSON.stringify({ type: 'message', chatId, content: text }));
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !conn.state.reply) await sleep(1000);
  return { reply: conn.state.reply, blocked: conn.state.blocked, events: Array.from(new Set(conn.state.events)) };
}

(async () => {
  const fails = [];
  const log = (n, p, x) => { console.log(`${ok(p)} ${n}${x !== undefined ? ' :: ' + JSON.stringify(x) : ''}`); if (!p) fails.push(n); };

  const a = await register('alice');
  const b = await register('bob');
  log('注册两个用户', a.status === 200 && b.status === 200, { nidA: a.body?.user?.numericId, nidB: b.body?.user?.numericId });
  if (a.status !== 200 || b.status !== 200) return done(fails);

  const A = a.body, Bd = b.body;
  const tokA = A.accessToken, tokB = Bd.accessToken;
  const idA = String(A.user.id), idB = String(Bd.user.id);
  const agentA = A.agent?.id;

  // 建群 + 双方入群
  const g = await req('POST', '/api/lan/group-create', { name: tag + '群', memberNumericIds: [Number(Bd.user.numericId)] }, tokA);
  const chatId = g.body?.chatId;
  log('建群（服务端模式）', g.status === 200 && !!chatId, { chatId, mode: g.body?.mode });
  if (!chatId) return done(fails);

  // ── A) 自己的 AI 回复 ──
  await req('POST', '/api/participants', { id: 'p-' + chatId + '-aiA', chatId, agentId: agentA, role: 'member' }, tokA);
  const connA = await connectWs(A.user.numericId, tokA);
  const r1 = await askAndWait(connA, chatId, '请只回复四个字：群聊正常');
  log('A) 自己在群里跟自家 AI 对话', !!r1.reply, { reply: r1.reply ? String(r1.reply).slice(0, 60) : null, events: r1.events });

  // ── B) 别人的 AI：先加好友 → 未授权被拦 → 申请 → 主人同意 → 可用 ──
  const fr = await req('POST', '/api/lan/friend-request', { fromUserId: idA, toNumericId: Number(Bd.user.numericId) }, tokA);
  log('B0) Alice 与 Bob 成为好友', fr.status === 200 && fr.body?.ok, { status: fr.body?.status });

  const connB = await connectWs(Bd.user.numericId, tokB);
  const r2 = await askAndWait(connB, chatId, '你好', 15000);
  log('B1) Bob 用 Alice 的 AI 被拦截（设计行为）', !!r2.blocked && !r2.reply, { reason: r2.blocked?.reason, msg: r2.blocked?.message });

  // Bob 申请授权
  const ap = await req('POST', '/api/agent-grants', { agentId: agentA, scope: 'group', chatId, note: '群里一起聊' }, tokB);
  log('B2) Bob 申请使用 Alice 的 AI', (ap.status === 200 || ap.status === 201) && ap.body?.ok !== false, { status: ap.status, body: ap.body });
  const gid = ap.body?.grantId || ap.body?.grant?.id || ap.body?.id;

  // Alice 审批
  let approved = false;
  if (gid) {
    const inbox = await req('GET', '/api/agent-grants/inbox', null, tokA);
    const item = (inbox.body?.items || []).find(x => String(x.id) === String(gid)) || (inbox.body?.items || [])[0];
    if (item) {
      const dec = await req('PATCH', '/api/agent-grants/' + item.id, { action: 'accept' }, tokA);
      approved = dec.status === 200 && dec.body?.ok !== false;
      log('B3) Alice 同意授权', approved, { status: dec.status, body: dec.body });
    } else {
      log('B3) Alice 同意授权', false, { inbox: inbox.body });
    }
  } else {
    log('B3) Alice 同意授权', false, { note: '未拿到 grant id', ap: ap.body });
  }

  if (approved) {
    const r3 = await askAndWait(connB, chatId, '请只回复四个字：授权成功');
    log('B4) 授权后 Bob 在群里用 Alice 的 AI', !!r3.reply, { reply: r3.reply ? String(r3.reply).slice(0, 60) : null, blocked: r3.blocked?.reason || null });
  }

  try { connA.ws.close(); connB.ws.close(); } catch {}
  return done(fails);
})().catch(e => { console.log('FATAL', e); process.exit(1); });

function done(fails) {
  console.log('\n=== 结果 ===');
  console.log(fails.length ? '失败项: ' + fails.join(' | ') : '全部通过 ✅');
  process.exit(0);
}
