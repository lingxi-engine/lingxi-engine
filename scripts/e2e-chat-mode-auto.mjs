/**
 * auto 协作模式端到端实测（真实 WS，验证「按话题自动选模式」真的生效）
 * 用法: node scripts/e2e-chat-mode-auto.mjs   （BASE 环境变量可指定实例地址）
 */
const BASE = process.env.BASE || 'http://127.0.0.1:3456';
const WSB = BASE.replace(/^http/, 'ws');
const stamp = Date.now().toString().slice(-6);
let pass = 0, fail = 0; const fails = [];
function ok(n, c, d) { if (c) { pass++; console.log('  PASS ' + n); } else { fail++; fails.push(n); console.log('  FAIL ' + n + (d !== undefined ? ' -> ' + JSON.stringify(d).slice(0, 400) : '')); } }

async function api(method, path, { token, body } = {}) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 300) }; }
  return { status: r.status, json: j };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  console.log('\n=== auto 协作模式端到端实测 ===\n');
  let reg;
  for (let i = 0; i < 4; i++) {
    reg = await api('POST', '/api/auth/register', {
      body: { email: `ea_${stamp}@test.local`, password: 'Test123456', display_name: 'EA' + stamp, agent_binding: 'auto_default' },
    });
    if (reg.status !== 429) break;
    await sleep(15000);
  }
  ok('注册成功', reg.status === 200 && !!reg.json.accessToken, reg.status);
  const token = reg.json.accessToken;
  const uid = String(reg.json.user?.id || '');
  const myAgent = reg.json.agent?.id;

  // 同账号再建 2 个 AI（凑 3 个参与 auto 的多角色模式）
  const extra = [];
  for (const nm of ['分析师', '批判者']) {
    const ra = await api('POST', '/api/agents/register', {
      token, body: { userId: uid, displayName: nm + stamp, personality: '你是' + nm, autonomy: 'full' },
    });
    extra.push(ra.json?.agent?.id);
  }
  const allAgents = [myAgent, ...extra].filter(Boolean);

  const gid = `ea-auto-${stamp}`;
  ok('建群', (await api('POST', '/api/chats', { token, body: { id: gid, type: 'group', name: 'Auto群' } })).status === 200);
  await api('POST', '/api/participants', { token, body: { id: `eap-u-${stamp}`, chatId: gid, userId: uid, role: 'owner' } });
  for (let i = 0; i < allAgents.length; i++) {
    await api('POST', '/api/participants', { token, body: { id: `eap-a${i}-${stamp}`, chatId: gid, agentId: String(allAgents[i]), role: 'member' } });
  }

  // 设为 auto
  const mr = await api('POST', `/api/chats/${gid}/mode`, { token, body: { mode: 'auto' } });
  ok('POST /mode auto 被接受', mr.status === 200 && mr.json.mode === 'auto', mr.json);
  const got = await api('GET', `/api/chats/${gid}/mode`, { token });
  ok('GET /mode 读回 auto（持久化）', got.json.mode === 'auto', got.json);
  ok('GET /mode 的 modes 列表含 auto', (got.json.modes || []).includes('auto'), got.json.modes);

  // WS 连接并订阅
  const ws = new WebSocket(`${WSB}/ws?id=${encodeURIComponent(uid)}&token=${encodeURIComponent(token)}`);
  const events = [];
  const opened = await new Promise(res => {
    const t = setTimeout(() => res(false), 15000);
    ws.onopen = () => { clearTimeout(t); res(true); };
    ws.onerror = () => { clearTimeout(t); res(false); };
  });
  ok('WS 连接', opened);
  if (!opened) process.exit(1);
  ws.onmessage = ev => { try { events.push({ t: Date.now(), ...JSON.parse(ev.data) }); } catch {} };
  ws.send(JSON.stringify({ type: 'subscribe', chatId: gid }));
  await sleep(1000);

  const streaming = () => ({
    starts: events.filter(e => e.type === 'agent.streaming.start').length,
    ends: events.filter(e => e.type === 'agent.streaming.end').length,
  });

  /**
   * 等一轮「消息 + 所有 AI 回复 + 后续轮次（汇总/收敛）」真正结束。
   * 结束条件：有流式回复开始过、且 start/end 数量相等（没有 AI 还在打字）、且连续 QUIET_MS 没有任何新事件。
   * 注意：必须用「事件数是否增长」判断有没有新事件（旧版用 events.length>0 判断，永远为真，静默检测从未触发，每个场景都硬等满超时）。
   * 超时后若仍有 AI 在打字，再宽限 GRACE_MS 等它收尾，避免下一条消息和上一轮流程重叠。
   */
  const QUIET_MS = 15000, DEADLINE_MS = 420000, GRACE_MS = 180000;
  async function waitAll(label) {
    const t0 = Date.now();
    const deadline = t0 + DEADLINE_MS;
    let last = Date.now();
    let timedOut = false;
    while (Date.now() < deadline) {
      const prevLen = events.length;
      await sleep(1200);
      if (events.length > prevLen) last = Date.now();
      const { starts, ends } = streaming();
      if (starts > 0 && starts === ends && Date.now() - last > QUIET_MS) break;
    }
    if (Date.now() >= deadline) {
      timedOut = true;
      const graceEnd = Date.now() + GRACE_MS;
      while (Date.now() < graceEnd) {
        const { starts, ends } = streaming();
        if (starts === ends && Date.now() - last > QUIET_MS) break;
        await sleep(1200);
      }
    }
    const secs = Math.round((Date.now() - t0) / 1000);
    console.log(`  [${label}] 等待 ${secs}s${timedOut ? '（超时，已宽限等待收尾）' : ''}`);
    return secs;
  }

  async function scenario(label, content, expectMode) {
    const before = events.length;
    ws.send(JSON.stringify({ type: 'message', chatId: gid, content }));
    await waitAll(label);
    const ev = events.slice(before);
    const auto = ev.find(e => e.type === 'chat.mode.auto');
    const firstStart = ev.find(e => e.type === 'agent.streaming.start');
    const msgs = ev.filter(e => e.type === 'message.new' && (e.senderType === 'agent' || String(e.senderId || '').startsWith('agent:')));
    ok(`${label} → 广播 chat.mode.auto 且 mode=${expectMode}`, !!auto && auto.mode === expectMode, auto);
    // 广播必须在第一条 AI 回复开始之前到达（否则用户要等 AI 全说完才看到"本次按 X 模式协作"）
    ok(`${label} → 广播早于第一条 AI 回复开始`, !!auto && (!firstStart || auto.t <= firstStart.t), auto ? { autoT: auto.t, firstStartT: firstStart?.t } : null);
    return { ev, auto, msgs };
  }

  // ── 场景 1：对比类话题 → 应自动选 debate ──
  const s1 = await scenario('对比话题', '对比一下 React 和 Vue 的优缺点', 'debate');
  ok('对比话题 → 多个 AI 参与（>=2）', s1.msgs.length >= 2, s1.msgs.length);
  ok('对比话题 → 有汇总消息（第一个 AI 出现两次=立场+总结）', (() => {
    const ids = s1.msgs.map(m => String(m.senderId));
    return new Set(ids).size < ids.length;
  })(), s1.msgs.map(m => String(m.senderId).slice(-6)));

  // ── 场景 2：写文案类 → 应自动选 chain ──
  await scenario('写文案话题', '帮我写一段 100 字的产品介绍', 'chain');

  // ── 场景 3：点子类 → brainstorm ──
  await scenario('创意话题', '给用户增长想几个创意点子', 'brainstorm');

  // ── 场景 4：普通问答 → free ──
  await scenario('普通问答', '今天天气怎么样', 'free');

  ws.close();
  console.log(`\n=== 结果: ${pass} 通过 / ${fail} 失败 ===`);
  if (fails.length) console.log('失败项:\n' + fails.map(f => ' - ' + f).join('\n'));
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('异常:', e); process.exit(2); });
