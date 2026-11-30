// 同实例社交链路探针 v2：注册→搜索→加好友→建群→拉人→群聊，全部真实 HTTP/WS
const B = process.env.PROBE_BASE || 'http://127.0.0.1:3457';
const tag = 'pb' + Date.now().toString(36).slice(-5);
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
  return { status: 429, body: { error: 'rate limited' } };
}

(async () => {
  const fails = [];
  const log = (name, pass, extra) => {
    console.log(`${ok(pass)} ${name}${extra !== undefined ? ' :: ' + JSON.stringify(extra) : ''}`);
    if (!pass) fails.push(name);
  };

  const a = await register('alice');
  log('注册 alice', a.status === 200, { status: a.status, nid: a.body && a.body.user && a.body.user.numericId, err: a.body && a.body.error });
  const b = await register('bob');
  log('注册 bob', b.status === 200, { status: b.status, nid: b.body && b.body.user && b.body.user.numericId, err: b.body && b.body.error });
  if (a.status !== 200 || b.status !== 200) return done(fails);

  const A = a.body, Bb = b.body;
  const tokA = A.accessToken, tokB = Bb.accessToken;
  const idA = String(A.user.id), idB = String(Bb.user.id);
  const nidA = Number(A.user.numericId), nidB = Number(Bb.user.numericId);

  // 1. 搜索：按数字 ID + 按昵称，双方都能搜到对方
  const s1 = await req('GET', '/api/lan/search?q=' + nidB, null, tokA);
  const hit1 = (s1.body && s1.body.results || []).find(u => Number(u.numericId) === nidB);
  log('Alice 按数字ID搜到 Bob', s1.status === 200 && !!hit1, { total: s1.body && s1.body.total, isSelf: hit1 && hit1.isSelf });
  const s2 = await req('GET', '/api/lan/search?q=' + encodeURIComponent(tag + '-alice'), null, tokB);
  const hit2 = (s2.body && s2.body.results || []).find(u => Number(u.numericId) === nidA);
  log('Bob 按昵称搜到 Alice', s2.status === 200 && !!hit2, { total: s2.body && s2.body.total });
  const s3 = await req('GET', '/api/lan/search?q=' + nidA, null, tokA);
  const selfHit = (s3.body && s3.body.results || []).find(u => Number(u.numericId) === nidA);
  log('搜自己时标记 isSelf', !!selfHit && selfHit.isSelf === true, { isSelf: selfHit && selfHit.isSelf });

  // 2. 加好友（前端真实调用 /api/lan/friend-request）
  const fr = await req('POST', '/api/lan/friend-request', { fromUserId: idA, toNumericId: nidB, message: '你好' }, tokA);
  log('Alice 加 Bob 为好友', fr.status === 200 && fr.body && fr.body.ok === true, { status: fr.status, status2: fr.body && fr.body.status, same: fr.body && fr.body.sameInstance, err: fr.body && fr.body.error });

  // 3. 双方好友列表都能看到对方
  const fa = await req('GET', '/api/friends/list?userId=' + idA, null, tokA);
  const fb = await req('GET', '/api/friends/list?userId=' + idB, null, tokB);
  log('Alice 好友列表含 Bob', ((fa.body && fa.body.friends) || []).some(f => String(f.friendId) === idB), { n: ((fa.body && fa.body.friends) || []).length });
  log('Bob 好友列表含 Alice', ((fb.body && fb.body.friends) || []).some(f => String(f.friendId) === idA), { n: ((fb.body && fb.body.friends) || []).length });

  // 4. 重复加好友不应 500
  const fr2 = await req('POST', '/api/lan/friend-request', { fromUserId: idA, toNumericId: nidB, message: '' }, tokA);
  log('重复加好友不崩（200/400 均可，非 500）', fr2.status !== 500, { status: fr2.status, msg: fr2.body && fr2.body.error });

  // 5. 不能加自己
  const selfAdd = await req('POST', '/api/lan/friend-request', { fromUserId: idA, toNumericId: nidA }, tokA);
  log('加自己应被拒（400）', selfAdd.status === 400, { status: selfAdd.status });

  // 6. 服务端建群（同实例，无 LAN 邻居）
  const g = await req('POST', '/api/lan/group-create', { name: tag + '群', memberNumericIds: [nidB] }, tokA);
  log('建群成功（服务端模式）', g.status === 200 && g.body && g.body.ok === true, { status: g.status, mode: g.body && g.body.mode, chatId: g.body && g.body.chatId, err: g.body && g.body.error });
  const chatId = g.body && g.body.chatId;

  if (chatId) {
    const parts = await req('GET', '/api/chats/' + chatId + '/participants', null, tokA);
    const list = (parts.body && parts.body.participants) || [];
    log('群成员包含 Alice 与 Bob', list.some(p => String(p.user_id) === idA) && list.some(p => String(p.user_id) === idB), { n: list.length, roles: list.map(p => p.role) });

    // 7. Bob 能看到这个群
    const bobChats = await req('GET', '/api/chats?userId=' + idB, null, tokB);
    log('Bob 会话列表含该群', ((bobChats.body && bobChats.body.chats) || []).some(c => c.id === chatId), { n: ((bobChats.body && bobChats.body.chats) || []).length });

    // 8. 群里发消息 + AI 回复（WS）
    const ws = await wsChat(chatId, tokB, nidB);
    log('WS 群聊：Bob 发消息，AI 在群里回复', ws.ok, ws.detail);
  }

  return done(fails);
})().catch(e => { console.log('FATAL', e); process.exit(1); });

function done(fails) {
  console.log('\n=== 结果 ===');
  if (!fails.length) console.log('全部通过 ✅');
  else console.log('失败项: ' + fails.join(' | '));
  process.exit(0);
}

async function wsChat(chatId, token, nid) {
  const url = B.replace(/^http/, 'ws') + '/ws?id=' + nid + '&token=' + encodeURIComponent(token);
  const ws = new WebSocket(url);
  const got = [];
  let agentReply = null;
  const waitOpen = new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = (e) => rej(new Error('ws error'));
    setTimeout(() => rej(new Error('ws open timeout')), 8000);
  });
  try { await waitOpen; } catch (e) { return { ok: false, detail: 'WS 连接失败: ' + e.message }; }

  ws.onmessage = (ev) => {
    let m; try { m = JSON.parse(String(ev.data)); } catch { return; }
    got.push(m.type);
    const isAgent = String(m.sender_type || m.senderType || '') === 'agent'
      || (m.message && String(m.message.sender_type || '') === 'agent');
    if (isAgent && (m.content || (m.message && m.message.content))) {
      agentReply = (m.content || m.message.content);
    }
  };
  ws.send(JSON.stringify({ type: 'subscribe', chatId }));
  await sleep(800);
  ws.send(JSON.stringify({ type: 'message', chatId, content: '你好，请只回复四个字：群聊正常' }));

  const deadline = Date.now() + 90000;
  while (Date.now() < deadline && !agentReply) await sleep(1000);
  try { ws.close(); } catch {}
  return {
    ok: !!agentReply,
    detail: { events: Array.from(new Set(got)), reply: agentReply ? String(agentReply).slice(0, 80) : null },
  };
}
