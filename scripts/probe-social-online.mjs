// 线上社交链路探针（只读 + 少量测试账号，跑完告知清理方式）
const B = process.env.BANNER_BASE || 'http://127.0.0.1:3456';
const tag = 'probe' + Date.now().toString(36).slice(-5);
const PW = 'Test123456';
function uid(){ return 'p' + Math.random().toString(36).slice(2,10); }

async function post(path, body, token) {
  const r = await fetch(B + path, {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
    body: JSON.stringify(body || {}),
  });
  let j = null; try { j = await r.json(); } catch { j = null; }
  return { status: r.status, body: j };
}
async function get(path, token) {
  const r = await fetch(B + path, { headers: token ? { Authorization: 'Bearer ' + token } : {} });
  let j = null; try { j = await r.json(); } catch { j = null; }
  return { status: r.status, body: j };
}

async function register(name) {
  for (let i = 0; i < 8; i++) {
    const r = await post('/api/auth/register', {
      email: tag + '-' + name + '@probe.test', password: PW,
      display_name: tag + '-' + name, agent_binding: 'auto_default',
    });
    if (r.status === 429) { await new Promise(s => setTimeout(s, 13000)); continue; }
    return r;
  }
  return { status: 429 };
}

(async () => {
  const out = [];
  const log = (k, v) => { out.push([k, v]); console.log(k, '=>', typeof v === 'string' ? v : JSON.stringify(v)); };

  const a = await register('alice');
  log('register alice', { status: a.status, error: a.body && a.body.error, nid: a.body && a.body.user && a.body.user.numeric_id });
  if (a.status !== 200) return finish(out);
  const b = await register('bob');
  log('register bob', { status: b.status, error: b.body && b.body.error, nid: b.body && b.body.user && b.body.user.numeric_id });
  if (b.status !== 200) return finish(out);

  const tokA = a.body.accessToken || a.body.token;
  const tokB = b.body.accessToken || b.body.token;
  const nidB = Number(b.body.user.numeric_id);

  // 1. Alice 搜 Bob（按 display_name 关键字 + 按数字 ID）
  const s1 = await get('/api/lan/search?q=' + encodeURIComponent(tag + '-bob'), tokA);
  log('search by name', { status: s1.status, count: (s1.body && s1.body.results || []).length, hit: (s1.body && s1.body.results || []).some(u => u.numericId === nidB) });
  const s2 = await get('/api/lan/search?q=' + nidB, tokA);
  log('search by numericId', { status: s2.status, count: (s2.body && s2.body.results || []).length });

  // 2. Alice 加 Bob（前端真实走的 /api/lan/friend-request）
  const fr = await post('/api/lan/friend-request', { fromUserId: String(a.body.user.id), toNumericId: nidB, message: 'hi' }, tokA);
  log('lan/friend-request', { status: fr.status, body: fr.body });

  // 3. Bob 看收到申请
  const reqB = await get('/api/friends/requests?userId=' + encodeURIComponent(String(b.body.user.id)), tokB);
  log('bob requests', { status: reqB.status, incoming: (reqB.body && reqB.body.incoming || []).length, pending: reqB.body && reqB.body.pendingIncoming });
  const reqId = reqB.body && (reqB.body.incoming || [])[0] && reqB.body.incoming[0].id;
  if (reqId) {
    const rp = await post('/api/friends/respond', { requestId: reqId, action: 'accept' }, tokB);
    log('bob accept', { status: rp.status, body: rp.body });
  }
  const listA = await get('/api/friends/list?userId=' + encodeURIComponent(String(a.body.user.id)), tokA);
  log('alice friends', { status: listA.status, count: (listA.body && listA.body.friends || []).length });

  // 4. Alice 建群 + 拉 Bob 进群（前端 showCreateGroup 的真实调用序列）
  const chatId = 'team-' + Date.now().toString(36);
  const c1 = await post('/api/chats', { id: chatId, type: 'group', name: tag + '群' }, tokA);
  log('create chat', { status: c1.status, ok: c1.body && c1.body.ok });
  const p1 = await post('/api/participants', { id: 'p-' + chatId + '-creator', chatId, userId: String(a.body.user.id), role: 'owner' }, tokA);
  log('add owner', { status: p1.status, body: p1.body });
  const p2 = await post('/api/participants', { id: 'p-' + chatId + '-bob', chatId, userId: String(b.body.user.id) }, tokA);
  log('add bob', { status: p2.status, body: p2.body });
  const parts = await get('/api/chats/' + encodeURIComponent(chatId) + '/participants', tokA);
  log('participants', { status: parts.status, count: (parts.body && parts.body.participants || []).length });

  // 5. 可加成员列表（新好友的 AI 是否出现在里面）
  const am = await get('/api/chats/' + encodeURIComponent(chatId) + '/available-members?userId=' + encodeURIComponent(String(a.body.user.id)), tokA);
  log('available-members', { status: am.status, n: (am.body && am.body.members || []).length, kinds: Array.from(new Set((am.body && am.body.members || []).map(m => m.type))) });

  finish(out, { chatId, users: [a.body.user.id, b.body.user.id] });
})();

function finish(out, extra) {
  if (extra) console.log('CLEANUP', JSON.stringify(extra));
  process.exit(0);
}
