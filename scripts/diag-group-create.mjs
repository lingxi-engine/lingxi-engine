// 诊断：直接调 group-create，看真实响应
const BASE = process.env.PROBE_BASE || 'http://127.0.0.1:3458';
const PW = 'Test123456';
const tag = 'dg' + Date.now().toString(36).slice(-5);
const sleep = ms => new Promise(s => setTimeout(s, ms));
async function api(method, path, body, token) {
  const hasBody = body != null && method !== 'GET';
  const r = await fetch(BASE + path, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}), body: hasBody ? JSON.stringify(body) : undefined });
  let j = null; try { j = await r.json(); } catch {}
  return { status: r.status, body: j };
}
async function reg(n) {
  for (let i = 0; i < 10; i++) {
    const r = await api('POST', '/api/auth/register', { email: `${tag}-${n}@probe.test`, password: PW, display_name: `${tag}-${n}`, agent_binding: 'auto_default' });
    if (r.status === 429) { await sleep(13000); continue; }
    return r;
  }
}
(async () => {
  const a = await reg('a'); const b = await reg('b');
  console.log('A', a.body.user.id, a.body.user.numericId, 'B', b.body.user.id, b.body.user.numericId);
  const tok = a.body.accessToken;
  // 1) 与前端一致：ownerUserId = lanMyId()（前端可能是 clientId 'u-xxx'）
  for (const owner of [a.body.user.id, String(a.body.user.numericId), 'u-testclient']) {
    const r = await api('POST', '/api/lan/group-create', { ownerUserId: owner, name: 'dg群', memberNumericIds: [Number(b.body.user.numericId)], chatMode: 'free' }, tok);
    console.log('owner=' + owner, '=>', r.status, JSON.stringify(r.body).slice(0, 200));
  }
  // 2) 建群后查会话
  const chats = await api('GET', '/api/chats?userId=' + a.body.user.id, null, tok);
  console.log('chats:', (chats.body?.chats || []).map(c => ({ id: c.id, type: c.type, name: c.name })));
})();
