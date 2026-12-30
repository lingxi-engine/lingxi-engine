// 群聊协作模式 + 群成员新建 AI 探针（2026-12-31）
// 对应两个用户反馈的端到端回归：
//   1. 新建群聊后免刷新即显示协作模式（API 侧：建群立即进列表、type=group、mode=collab）
//   2. 群成员面板「新建 AI」不再 403「无权替别人建立 agent」（ID 变体 / 缺省 userId / 越权仍拒）
// 另覆盖：available-members 候选接口、按 userId 加好友入群、改名 WS 广播。
// 用法：node scripts/probe-group-collab.mjs   （PROBE_BASE / BASE 覆盖目标地址，默认 3456）
const B = process.env.PROBE_BASE || process.env.BASE || 'http://127.0.0.1:3456';
const tag = 'gc' + Date.now().toString(36).slice(-5);
const PW = 'Test123456';
const sleep = (ms) => new Promise((s) => setTimeout(s, ms));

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

const fails = [];
const log = (name, pass, extra) => {
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${extra !== undefined ? ' :: ' + JSON.stringify(extra) : ''}`);
  if (!pass) fails.push(name);
};

async function register(name) {
  const email = `${tag}-${name}@probe.test`;
  for (let i = 0; i < 8; i++) {
    const sc = await req('POST', '/api/auth/send-code', { email, purpose: 'register' });
    if (sc.status === 429) { await sleep(13000); continue; }
    const code = sc.body && (sc.body.devCode || sc.body.code);
    if (!code) return { status: 503, body: { error: 'no devCode: ' + JSON.stringify(sc.body) } };
    const r = await req('POST', '/api/auth/register', {
      email, password: PW, display_name: `${tag}-${name}`, agent_binding: 'skip', email_code: String(code),
    });
    if (r.status === 429) { await sleep(13000); continue; }
    return r;
  }
  return { status: 429, body: { error: 'rate limited' } };
}

function wsConnect(chatId, idForWs, token) {
  return new Promise((resolve) => {
    const url = B.replace(/^http/, 'ws') + '/ws?id=' + encodeURIComponent(idForWs) + '&token=' + encodeURIComponent(token);
    const ws = new WebSocket(url);
    const inbox = [];
    let settled = false;
    ws.onopen = () => { settled = true; ws.send(JSON.stringify({ type: 'subscribe', chatId })); resolve({ ws, inbox }); };
    ws.onmessage = (ev) => { try { inbox.push(JSON.parse(String(ev.data))); } catch { /* ignore */ } };
    ws.onerror = () => { if (!settled) { settled = true; resolve({ ws: null, inbox }); } };
    setTimeout(() => { if (!settled) { settled = true; resolve({ ws: null, inbox }); } }, 8000);
  });
}

(async () => {
  const a = await register('alice');
  const b = await register('bob');
  log('注册 alice / bob', a.status === 200 && b.status === 200, { a: a.status, b: b.status, errs: [a, b].map(x => x.body && x.body.error).filter(Boolean) });
  if (a.status !== 200 || b.status !== 200) return done();
  const tokA = a.body.accessToken, tokB = b.body.accessToken;
  const idA = String(a.body.user.id), nidA = Number(a.body.user.numericId);
  const idB = String(b.body.user.id), nidB = Number(b.body.user.numericId);

  // ── 反馈 1：建群立即出现在列表，type=group / mode=collab ──
  const gid = 'team-probe-' + tag;
  const mk = await req('POST', '/api/chats', { id: gid, type: 'group', name: '探针群-' + tag }, tokA);
  log('建群成功', mk.status === 200 || mk.status === 201, { status: mk.status, err: mk.body && mk.body.error, mode: mk.body && (mk.body.mode || (mk.body.chat && mk.body.chat.mode)) });
  const list = await req('GET', '/api/chats', null, tokA);
  const chats = (list.body && (list.body.chats || list.body.data)) || [];
  const mine = chats.find((c) => c.id === gid);
  log('建群后免刷新即在会话列表（type=group）', !!mine && mine.type === 'group', { found: !!mine, type: mine && mine.type, mode: mine && mine.mode });
  log('群聊默认协作模式（mode=collab）', !!mine && mine.mode === 'collab', { mode: mine && mine.mode });

  // ── 反馈 2：群成员面板「新建 AI」各种 ID 口径都不再 403 ──
  const createdAgents = [];
  const tryRegister = async (label, body, expectOk) => {
    const r = await req('POST', '/api/agents/register', Object.assign({ displayName: '探针AI-' + label + '-' + tag, autonomy: 'semi' }, body), tokA);
    const ok = r.status === 200 && r.body && r.body.ok === true;
    log('新建AI ' + label, expectOk ? ok : (r.status === 403), { status: r.status, err: r.body && r.body.error });
    if (ok && r.body.agent && r.body.agent.id) createdAgents.push(r.body.agent.id);
    return r;
  };
  await tryRegister('内部ID(user-xxx)', { userId: idA }, true);
  await tryRegister('数字ID', { userId: String(nidA) }, true);
  await tryRegister('user-前缀变体', { userId: 'user-' + nidA }, true);
  await tryRegister('缺省userId(落到调用者)', {}, true);
  await tryRegister('替他人创建(应仍403)', { userId: idB }, false);

  // ── available-members 候选接口 ──
  const am = await req('GET', `/api/chats/${gid}/available-members`, null, tokA);
  const members = (am.body && am.body.members) || [];
  log('available-members 返回候选', am.status === 200 && Array.isArray(members), { status: am.status, n: members.length, types: Array.from(new Set(members.map(m => m.type))) });

  // ── 按 userId 加好友入群（PICKER-KIND）──
  const pf = await req('POST', '/api/participants', { id: 'p-' + gid + '-bob', chatId: gid, userId: String(nidB), role: 'member' }, tokA);
  log('好友按 userId 入群', pf.status === 200 && pf.body && pf.body.ok !== false, { status: pf.status, err: pf.body && pf.body.error });

  // ── 改名 WS 广播（BROADCAST-SYNC 后端侧）──
  const connB = await wsConnect(gid, nidB, tokB);
  if (connB.ws) {
    await sleep(600);
    const rn = await req('PATCH', `/api/chats/${gid}`, { name: '探针群改名-' + tag }, tokA);
    const deadline = Date.now() + 8000;
    let got = false;
    while (Date.now() < deadline && !got) {
      got = connB.inbox.some((m) => m.type === 'chat.renamed' && m.chatId === gid);
      if (!got) await sleep(300);
    }
    log('改名广播 chat.renamed 实时到达成员端', rn.status === 200 && got, { rename: rn.status, got, types: Array.from(new Set(connB.inbox.map(m => m.type))) });
    try { connB.ws.close(); } catch { /* ignore */ }
  } else {
    log('成员 WS 连接建立', false);
  }

  // ── 清理：删探针群与探针 AI（尽力而为）──
  for (const aid of createdAgents) { try { await req('DELETE', '/api/agents/' + encodeURIComponent(aid), null, tokA); } catch { /* ignore */ } }
  try { await req('DELETE', '/api/chats/' + gid, null, tokA); } catch { /* ignore */ }
  done();

  function done() {
    console.log(fails.length ? `\n${fails.length} FAILED: ${fails.join(' | ')}` : '\nALL PASS');
    process.exit(fails.length ? 1 : 0);
  }
})();
