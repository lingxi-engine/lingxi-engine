// 好友私聊链路探针（2026-12-31）
// 覆盖之前唯一没人测的一段：注册（含邮箱验证码）→ 登录 → 加好友 → 打开好友私聊 → 拉消息 → WS 互发消息
// 这一段里 GET /api/chats/:id/messages 曾因「身份口径不一致」（JWT sub 是内部 user-xxx，
// 私聊参与者写的是数字 ID）恒定 403 —— 好友加得上，聊不了天。
// 用法：node scripts/probe-friend-chat.mjs   （PROBE_BASE / BASE 覆盖目标地址，默认 3457）
const B = process.env.PROBE_BASE || process.env.BASE || 'http://127.0.0.1:3457';
const tag = 'fc' + Date.now().toString(36).slice(-5);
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
  console.log(`${pass ? '✅' : '❌'} ${name}${extra !== undefined ? ' :: ' + JSON.stringify(extra) : ''}`);
  if (!pass) fails.push(name);
};

// 走真实注册链路：先取邮箱验证码（本地模式 devCode 直接返回），再注册
async function register(name) {
  const email = `${tag}-${name}@probe.test`;
  for (let i = 0; i < 8; i++) {
    const sc = await req('POST', '/api/auth/send-code', { email, purpose: 'register' });
    if (sc.status === 429) { await sleep(13000); continue; }
    const code = sc.body && (sc.body.devCode || sc.body.code);
    if (!code) return { status: 503, body: { error: 'no devCode (smtp mode?): ' + JSON.stringify(sc.body) } };
    const r = await req('POST', '/api/auth/register', {
      email, password: PW, display_name: `${tag}-${name}`, agent_binding: 'skip', email_code: String(code),
    });
    if (r.status === 429) { await sleep(13000); continue; }
    return Object.assign(r, { emailUsed: email });
  }
  return { status: 429, body: { error: 'rate limited' } };
}

function wsConnect(chatId, idForWs, token) {
  return new Promise((resolve) => {
    const url = B.replace(/^http/, 'ws') + '/ws?id=' + encodeURIComponent(idForWs) + '&token=' + encodeURIComponent(token);
    const ws = new WebSocket(url);
    const inbox = [];
    let settled = false;
    ws.onopen = () => {
      settled = true;
      ws.send(JSON.stringify({ type: 'subscribe', chatId }));
      resolve({ ws, inbox });
    };
    ws.onmessage = (ev) => { try { inbox.push(JSON.parse(String(ev.data))); } catch { /* ignore */ } };
    ws.onerror = () => { if (!settled) { settled = true; resolve({ ws: null, inbox }); } };
    setTimeout(() => { if (!settled) { settled = true; resolve({ ws: null, inbox }); } }, 8000);
  });
}

(async () => {
  const a = await register('alice');
  const b = await register('bob');
  const c = await register('carol');
  log('注册 alice / bob / carol（带邮箱验证码）',
    a.status === 200 && b.status === 200 && c.status === 200,
    { a: a.status, b: b.status, c: c.status, errs: [a, b, c].map(x => x.body && x.body.error).filter(Boolean) });
  if (a.status !== 200 || b.status !== 200 || c.status !== 200) return done();

  let tokA = a.body.accessToken, tokB = b.body.accessToken, tokC = c.body.accessToken;
  const idA = String(a.body.user.id), idB = String(b.body.user.id), idC = String(c.body.user.id);
  const nidA = Number(a.body.user.numericId), nidB = Number(b.body.user.numericId), nidC = Number(c.body.user.numericId);
  log('注册后直接带 token（免二次登录）', !!tokA && !!tokB, { hasA: !!tokA, hasB: !!tokB });

  // ── 登录：注册完不用再收验证码也得能拿新 token ──
  const loginA = await req('POST', '/api/auth/login', { email: a.emailUsed, password: PW });
  const loginTok = (loginA.body && (loginA.body.accessToken || loginA.body.token)) || null;
  log('邮箱+密码登录成功并返回 token', loginA.status === 200 && !!loginTok,
    { status: loginA.status, err: loginA.body && loginA.body.error });
  if (loginTok) tokA = loginTok;
  const me = await req('GET', '/api/auth/me', null, tokA);
  log('登录后的 token 可用（/api/auth/me）', me.status === 200, { status: me.status });

  // ── 加好友 ──
  const fr = await req('POST', '/api/lan/friend-request', { fromUserId: idA, toNumericId: nidB, message: 'hi' }, tokA);
  log('加好友成功', fr.status === 200 && fr.body && fr.body.ok === true,
    { status: fr.status, err: fr.body && fr.body.error });

  // ── 打开好友私聊（与前端 openChatFriend 完全一致：参与者写数字 ID）──
  const chatId = 'chat-platform-' + [String(nidA), String(nidB)].sort().join('-');
  const mk = await req('POST', '/api/chats', { id: chatId, type: 'private', name: 'probe 私聊' }, tokA);
  log('建私聊会话', mk.status === 200 || mk.status === 409, { status: mk.status, err: mk.body && mk.body.error });
  const p1 = await req('POST', '/api/participants', { id: 'p-' + chatId + '-1', chatId, userId: String(nidA) }, tokA);
  const p2 = await req('POST', '/api/participants', { id: 'p-' + chatId + '-2', chatId, userId: String(nidB) }, tokA);
  log('写入两个参与者（数字 ID）', p1.status === 200 && p2.status === 200,
    { p1: p1.status, p2: p2.status, errs: [p1, p2].map(x => x.body && x.body.error).filter(Boolean) });

  // ── 关键回归：双方都能拉消息，第三方不能 ──
  const mA = await req('GET', `/api/chats/${chatId}/messages`, null, tokA);
  log('Alice 拉好友私聊消息（曾恒定 403）', mA.status === 200,
    { status: mA.status, err: mA.body && mA.body.error });
  const mB = await req('GET', `/api/chats/${chatId}/messages`, null, tokB);
  log('Bob 拉好友私聊消息', mB.status === 200, { status: mB.status, err: mB.body && mB.body.error });
  const mC = await req('GET', `/api/chats/${chatId}/messages`, null, tokC);
  log('Carol（非成员）被拒 403', mC.status === 403, { status: mC.status });

  // ── WS 互发：Alice 发，Bob 收 ──
  const connA = await wsConnect(chatId, nidA, tokA);
  const connB = await wsConnect(chatId, nidB, tokB);
  if (connA.ws && connB.ws) {
    await sleep(800);
    connA.ws.send(JSON.stringify({ type: 'message', chatId, content: '好友私聊探针 ' + tag }));
    const deadline = Date.now() + 15000;
    let got = false;
    while (Date.now() < deadline && !got) {
      got = connB.inbox.some((m) => JSON.stringify(m).includes(tag));
      if (!got) await sleep(500);
    }
    const errs = connB.inbox.filter((m) => m.type === 'error' || m.error).map((m) => m.error || m.message || m);
    log('WS：Alice 发消息，Bob 实时收到', got, { types: Array.from(new Set(connB.inbox.map(m => m.type))), errs, errsA: connA.inbox.filter((m) => m.type === 'error').map((m) => m.error || m.message) });
    const after = await req('GET', `/api/chats/${chatId}/messages`, null, tokB);
    const list = (after.body && (after.body.messages || after.body.data || [])) || [];
    log('消息已落库（拉历史能看到）', JSON.stringify(list).includes(tag), { n: list.length });
    const connC = await wsConnect(chatId, nidC, tokC);
    if (connC.ws) {
      await sleep(600);
      connA.ws.send(JSON.stringify({ type: 'message', chatId, content: 'secret-' + tag }));
      await sleep(2500);
      const leaked = connC.inbox.some((m) => JSON.stringify(m).includes('secret-' + tag));
      log('WS：非成员订阅收不到私聊内容', !leaked, { leaked });
      try { connC.ws.close(); } catch {}
    } else {
      log('WS：非成员连接被拒（也可接受）', true);
    }
    try { connA.ws.close(); connB.ws.close(); } catch {}
  } else {
    log('WS 连接建立', false, { a: !!connA.ws, b: !!connB.ws });
  }

  return done();
})().catch((e) => { console.log('FATAL', e); process.exit(1); });

function done() {
  console.log('\n=== 结果 ===');
  if (!fails.length) console.log('全部通过 ✅');
  else console.log('失败项: ' + fails.join(' | '));
  process.exit(0);
}
