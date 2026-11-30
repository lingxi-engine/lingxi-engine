// 前端 UI 端到端：真实浏览器里走「加好友搜索 → 建群选择器搜索 → 建群成功」
const puppeteer = require('puppeteer-core');

const BASE = process.env.PROBE_BASE || 'http://127.0.0.1:3458';
const PW = 'Test123456';
const tag = 'ui' + Date.now().toString(36).slice(-5);
const sleep = (ms) => new Promise(s => setTimeout(s, ms));

async function api(method, path, body, token) {
  const hasBody = body != null && method !== 'GET';
  const r = await fetch(BASE + path, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
    body: hasBody ? JSON.stringify(body) : undefined,
  });
  let j = null; try { j = await r.json(); } catch {}
  return { status: r.status, body: j };
}
async function reg(name) {
  for (let i = 0; i < 10; i++) {
    const r = await api('POST', '/api/auth/register', { email: `${tag}-${name}@probe.test`, password: PW, display_name: `${tag}-${name}`, agent_binding: 'auto_default' });
    if (r.status === 429) { await sleep(13000); continue; }
    return r;
  }
  throw new Error('register rate limited');
}

function findChrome() {
  const c = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ];
  const fs = require('fs');
  for (const p of c) if (fs.existsSync(p)) return p;
  throw new Error('找不到 Chrome/Edge');
}

(async () => {
  const fails = [];
  const check = (n, p, x) => { console.log(`${p ? '✅' : '❌'} ${n}${x ? ' :: ' + JSON.stringify(x) : ''}`); if (!p) fails.push(n); };

  const a = await reg('alice');
  const b = await reg('bob');
  check('准备两个账号', a.status === 200 && b.status === 200, { nidA: a.body?.user?.numericId, nidB: b.body?.user?.numericId });
  const tokA = a.body.accessToken;
  const nidB = Number(b.body.user.numericId);
  const idA = String(a.body.user.id);

  const browser = await puppeteer.launch({ executablePath: findChrome(), headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const page = await browser.newPage();
  const errs = [];
  page.on('pageerror', e => errs.push(String(e.message).slice(0, 160)));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  // 注入登录态
  await page.evaluate((tok, uid, nid) => {
    localStorage.setItem('lingxi_token', tok);
    localStorage.setItem('lingxi_access_token', tok);
    localStorage.setItem('lingxi_client_id', String(nid));
    window.__probe = { tok, uid, nid };
  }, tokA, idA, a.body.user.numericId);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await sleep(4000);

  // 1) 加好友搜索：直接用页面里的函数（等价于用户在「加好友」框输入）
  const searchRes = await page.evaluate(async (nid) => {
    const d = await api('/api/lan/search?q=' + nid, 'GET');
    return { ok: !!d, results: (d && d.results) || [] };
  }, nidB);
  check('页面内搜索接口可用', searchRes.ok && searchRes.results.some(u => Number(u.numericId) === nidB), { total: searchRes.results.length });

  // 2) 建群选择器：打开 → 搜索 Bob → 勾选 → 创建
  const pickerOk = await page.evaluate((nid) => {
    if (typeof showLanMemberPicker !== 'function') return { err: 'showLanMemberPicker 不存在' };
    showLanMemberPicker('UI测试群');
    const hasQuery = !!document.getElementById('lanPickerQuery');
    const hasSearchBox = !!document.getElementById('lanPickerSearchResult');
    document.getElementById('lanPickerQuery').value = String(nid);
    return { hasQuery, hasSearchBox };
  }, nidB);
  check('建群面板有搜索框', !pickerOk.err && pickerOk.hasQuery && pickerOk.hasSearchBox, pickerOk);

  await page.evaluate(() => lanPickerSearch());
  await sleep(1500);
  const found = await page.evaluate((nid) => {
    const boxes = Array.prototype.slice.call(document.querySelectorAll('.lanPickerCb2'));
    return { n: boxes.length, values: boxes.map(b => b.value), hit: boxes.some(b => b.value === String(nid)) };
  }, nidB);
  check('搜索结果里能勾选 Bob', found.hit, found);

  const created = await page.evaluate(async (nid) => {
    // 勾上并同步到主列表，然后照用户操作点「创建群组」
    const cb = Array.prototype.slice.call(document.querySelectorAll('.lanPickerCb2')).find(b => b.value === String(nid));
    if (cb) { cb.checked = true; lanPickerSyncSearch(cb); }
    await lanPickerCreate();
    await new Promise(r => setTimeout(r, 1500));
    return { promptGone: !document.getElementById('lanPickerWrap') };
  }, nidB);
  check('点创建群组后弹窗关闭', created.promptGone, created);

  // 3) 服务端确认真实建群成功且 Bob 在里面
  const chats = await api('GET', '/api/chats?userId=' + idA, null, tokA);
  const groups = (chats.body?.chats || []).filter(c => c.type === 'group' && c.name === 'UI测试群');
  check('服务端存在新建的群', groups.length >= 1, { groups: groups.map(g => g.id) });
  if (groups[0]) {
    const parts = await api('GET', '/api/chats/' + groups[0].id + '/participants', null, tokA);
    const list = (parts.body?.participants || []);
    check('群成员含 Alice 和 Bob', list.some(p => String(p.user_id) === idA) && list.some(p => String(p.user_id) === String(b.body.user.id)), { list: list.map(p => p.user_id) });
  }

  check('页面无 JS 报错', errs.filter(e => !/ResizeObserver|favicon/i.test(e)).length === 0, errs.slice(0, 3));
  await browser.close();
  console.log('\n=== 结果 ===');
  console.log(fails.length ? '失败项: ' + fails.join(' | ') : '全部通过 ✅');
  process.exit(0);
})().catch(e => { console.log('FATAL', e.message); process.exit(1); });
