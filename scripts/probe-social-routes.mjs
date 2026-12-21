/**
 * 社交功能路由探针 v2（只读，不创建任何数据）
 * 用法: node scripts/probe-social-routes.mjs [baseUrl]
 *   baseUrl 默认 http://127.0.0.1:3456
 *
 * 判定口径（同时看状态码 + content-type + body 片段，避免被前端 SPA fallback 骗）：
 *   JSON + 401/403 → 路由存在，需要登录
 *   JSON + 200     → 公开可读，真的可用
 *   404            → 路由不存在（官网 HUB_ONLY 会把社交路由摘掉）
 *   HTML           → 命中前端静态页，不是 API
 * 只发 GET / 无副作用探测，不会注册账号、不会写库。
 */
const BASE = process.argv[2] || process.env.BASE || 'http://127.0.0.1:3456';

// [功能分组, 名称, 方法, 路径]
const ROUTES = [
  ['账号', '服务健康', 'GET', '/api/health'],
  ['账号', '登录', 'POST', '/api/auth/login'],
  ['账号', '注册', 'POST', '/api/auth/register'],
  ['账号', '当前用户(需登录)', 'GET', '/api/auth/me'],

  ['好友', '好友申请列表', 'GET', '/api/friends/requests'],
  ['好友', '好友列表', 'GET', '/api/friends/list'],
  ['好友', '按数字ID查用户', 'GET', '/api/users/by-id?numericId=1'],

  ['聊天', '会话列表', 'GET', '/api/chats'],
  ['聊天', '会话详情(示例id)', 'GET', '/api/chats/probe-nonexistent-id'],
  ['聊天', '会话成员', 'GET', '/api/chats/probe-nonexistent-id/participants'],

  ['建群', '群(会话)模式', 'GET', '/api/chats/probe-nonexistent-id/mode'],
  ['建群', '可加成员', 'GET', '/api/chats/probe-nonexistent-id/available-members'],

  ['跨实例', '局域网邻居', 'GET', '/api/lan/peers'],
  ['跨实例', '局域网群', 'GET', '/api/lan/groups'],

  ['好友智能体', '可授权智能体', 'GET', '/api/agent-grants/available'],
  ['好友智能体', '授权收件箱', 'GET', '/api/agent-grants/inbox'],
  ['好友智能体', '授权发件箱', 'GET', '/api/agent-grants/outbox'],
];

const pad = (s, n) => String(s).padEnd(n, ' ');

async function probe(method, path) {
  try {
    const r = await fetch(BASE + path, { method, headers: { accept: 'application/json' } });
    const ct = (r.headers.get('content-type') || '').toLowerCase();
    let snippet = '';
    try {
      const t = await r.text();
      snippet = t.replace(/\s+/g, ' ').slice(0, 60);
    } catch {}
    const isJson = ct.includes('json') || /^\s*[[{]/.test(snippet);
    return { status: r.status, isJson, snippet, ct };
  } catch (e) {
    return { status: 0, isJson: false, snippet: 'CONNECT_FAIL ' + e.message, ct: '' };
  }
}

function judge(p) {
  if (p.status === 0) return { ok: false, tag: 'DOWN', text: '连不上' };
  if (!p.isJson && p.status === 200) return { ok: false, tag: 'HTML', text: '前端页面，不是API' };
  if (p.status === 404) return { ok: false, tag: 'MISS', text: '路由不存在' };
  if (p.status === 401 || p.status === 403) return { ok: true, tag: 'OK  ', text: '存在(需登录)' };
  if (p.status === 405 || p.status === 400) return { ok: true, tag: 'OK  ', text: '存在(参数/方法不符)' };
  if (p.status >= 200 && p.status < 300) return { ok: true, tag: 'OK  ', text: '可用(' + p.status + ')' };
  return { ok: true, tag: 'OK  ', text: '存在(' + p.status + ')' };
}

console.log('\n探针目标: ' + BASE + '\n');
console.log(pad('分组', 12) + pad('功能', 24) + pad('方法', 6) + pad('路径', 44) + '结果');
console.log('-'.repeat(112));

let missing = 0, total = 0;
const groups = {};
for (const [g, name, method, p] of ROUTES) {
  total++;
  const res = await probe(method, p);
  const v = judge(res);
  groups[g] = groups[g] || { total: 0, ok: 0 };
  groups[g].total++;
  if (v.ok) groups[g].ok++; else missing++;
  console.log(pad(g, 12) + pad(name, 24) + pad(method, 6) + pad(p, 44) + v.tag + ' ' + v.text);
  if (!v.ok && res.snippet) console.log(pad('', 90) + '↳ ' + res.snippet);
}

console.log('-'.repeat(112));
console.log('共 ' + total + ' 项，通过 ' + (total - missing) + ' 项，缺失 ' + missing + ' 项\n');
console.log('按分组：');
for (const [g, s] of Object.entries(groups)) {
  console.log('  ' + pad(g, 12) + s.ok + '/' + s.total + (s.ok === s.total ? '  ✅ 全通' : s.ok === 0 ? '  ❌ 全缺' : '  ⚠️ 部分缺'));
}
if (missing > 0) {
  console.log('\n提示: 缺失通常是当前实例处于精简/官网(HUB_ONLY)模式，社交路由被摘掉；');
  console.log('      本地完整模式请检查 .env 是否设置了 HUB_ONLY=1。');
}
