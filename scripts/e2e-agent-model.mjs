/**
 * E2E: 建 AI 时自选模型（FIX-AGENT-MODEL）
 * 验证三件事：
 *   1) 传 model 能生效（返回的 agent.model == 传入值）
 *   2) 传非法 model 被 400 拒绝
 *   3) 不传 model 走默认模型
 */
const BASE = process.env.BASE || 'http://127.0.0.1:3463';

async function api(method, path, { token, body } = {}) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = `Bearer ${token}`;
  try {
    const r = await fetch(BASE + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    let json = null;
    try { json = await r.json(); } catch {}
    return { status: r.status, json };
  } catch (e) {
    return { status: 0, json: null, err: e.message };
  }
}

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
}

const email = 'am_' + Date.now() + '@t.local';
const reg = await api('POST', '/api/auth/register', { body: { email, password: 'Test1234!x', display_name: '模型测试员', agent_binding: 'skip' } });
const token = reg.json && (reg.json.token || reg.json.accessToken);
ok('拿到 token', !!token, reg.json);

const prov = await api('GET', '/api/providers', { token });
let models = (prov.json && prov.json.models) || [];
if (!models.length && prov.json && prov.json.providers) {
  models = prov.json.providers.flatMap(p => (p.models || []).map(m => ({ id: m.id || m.name || m })));
}
const modelIds = models.map(m => m.id || m);
ok('能拿到模型列表（至少 1 个）', modelIds.length >= 1, modelIds.slice(0, 3));

const uid = reg.json && reg.json.user ? (reg.json.user.id || reg.json.user.sub) : 'admin';

// 1) 指定模型
const pick = modelIds[0];
const r1 = await api('POST', '/api/agents/register', {
  token,
  body: { userId: String(uid), displayName: '指定模型测试', personality: '测试用', autonomy: 'semi', model: pick },
});
ok('指定 model 创建成功', r1.status === 200 && r1.json && r1.json.ok, r1.json);
ok('返回的 model 等于传入值', r1.json && r1.json.agent && r1.json.agent.model === pick, r1.json && r1.json.agent && r1.json.agent.model);

// 2) 非法模型
const r2 = await api('POST', '/api/agents/register', {
  token,
  body: { userId: String(uid), displayName: '非法模型测试', personality: '测试用', autonomy: 'semi', model: 'no-such-model-xyz' },
});
ok('非法 model 被拒绝（400）', r2.status === 400, r2.status);
ok('错误信息带可用模型列表', r2.json && Array.isArray(r2.json.availableModels), r2.json && Object.keys(r2.json || {}));

// 3) 不传 model → 默认
const r3 = await api('POST', '/api/agents/register', {
  token,
  body: { userId: String(uid), displayName: '默认模型测试', personality: '测试用', autonomy: 'semi' },
});
ok('不传 model 也能创建', r3.status === 200 && r3.json && r3.json.ok, r3.json);
ok('不传 model 时有默认值（非空）', r3.json && r3.json.agent && !!r3.json.agent.model, r3.json && r3.json.agent && r3.json.agent.model);

console.log(`\n=== 结果: PASS ${pass} / FAIL ${fail} ===`);
process.exit(fail ? 1 : 0);
