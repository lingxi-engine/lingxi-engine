/**
 * 探针账号清扫器（FIX-20261231-PROBE-ACCOUNT-RESIDUE）
 *
 * 用途：一次性清掉历史遗留在【线上实例】里的探针/E2E 测试账号。
 * 这些账号来自 probe-group-collab / e2e-social-test 等脚本早期版本（跑完不删），
 * 邮箱域固定为 @probe.test / @test.local，或 id 为 probe-user。
 *
 * 用法：
 *   node scripts/cleanup-probe-accounts.mjs            # 干跑：只列出将被删除的账号
 *   node scripts/cleanup-probe-accounts.mjs --apply    # 真删（走管理台同款 DELETE /api/admin/users/:id，级联清理）
 *   node scripts/cleanup-probe-accounts.mjs --base http://127.0.0.1:3456 --apply
 *
 * 安全边界：
 *   - 只按【邮箱域 + 固定 id】精确匹配，绝不模糊删号；
 *   - 无邮箱的 u-* 账号只报告、不删除（可能是真实本地账号）；
 *   - 需要 ADMIN_TOKEN（env 或仓库根 .env）。
 */
import { readAdminToken, cleanupProbeUsers } from './lib/probe-cleanup.mjs';

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const baseIdx = args.indexOf('--base');
const BASE = (baseIdx >= 0 && args[baseIdx + 1]) || process.env.BASE || 'http://127.0.0.1:3456';

const PROBE_DOMAINS = ['@probe.test', '@test.local'];
const PROBE_IDS = new Set(['probe-user']);

function isProbe(u) {
  const email = String(u.email || '').toLowerCase();
  if (PROBE_DOMAINS.some((d) => email.endsWith(d))) return true;
  if (PROBE_IDS.has(String(u.id))) return true;
  return false;
}

async function listUsers(token) {
  const r = await fetch(`${BASE}/api/admin/dashboard`, { headers: { 'X-Admin-Token': token } });
  const j = await r.json().catch(() => null);
  if (!r.ok || j?.ok === false) throw new Error(`拉取用户列表失败 HTTP ${r.status}: ${JSON.stringify(j?.error || j)}`);
  return j?.data?.users || [];
}

function fmt(u) {
  const created = u.created_at ? new Date(Number(u.created_at)).toISOString().slice(0, 16).replace('T', ' ') : '?';
  return `  #${u.numeric_id ?? '?'}  ${String(u.id).padEnd(28)} ${String(u.email || '(无邮箱)').padEnd(42)} ${u.display_name || u.username || ''}  [${created}]`;
}

(async () => {
  console.log(`=== 探针账号清扫 @ ${BASE} （${APPLY ? '执行删除' : '干跑预览'}）===`);
  const token = readAdminToken();
  if (!token) {
    console.error('未找到 ADMIN_TOKEN（env 或仓库根 .env），无法访问管理接口。');
    process.exit(1);
  }

  const users = await listUsers(token);
  const probes = users.filter(isProbe);
  const ambiguous = users.filter((u) => !isProbe(u) && !u.email && String(u.id).startsWith('u-'));

  console.log(`\n用户总数 ${users.length}；命中探针规则 ${probes.length} 个：`);
  for (const u of probes) console.log(fmt(u));

  if (ambiguous.length) {
    console.log(`\n⚠ 另有 ${ambiguous.length} 个无邮箱 u-* 账号，无法判定来源，【只报告不删除】：`);
    for (const u of ambiguous) console.log(fmt(u));
  }

  if (!probes.length) {
    console.log('\n没有需要清理的探针账号。');
    return;
  }
  if (!APPLY) {
    console.log(`\n干跑结束。确认无误后加 --apply 执行删除（将级联清理其智能体/会话/消息/好友关系）。`);
    return;
  }

  console.log('\n开始删除…');
  const res = await cleanupProbeUsers(BASE, probes.map((u) => u.id));
  const after = await listUsers(token);
  const remaining = after.filter(isProbe);
  console.log(`\n=== 结果：删除 ${res.deleted.length}，失败 ${res.failed.length}，剩余探针账号 ${remaining.length} ===`);
  if (remaining.length) {
    console.log('仍残留：');
    for (const u of remaining) console.log(fmt(u));
    process.exit(1);
  }
})().catch((e) => {
  console.error('清扫失败:', e?.message || e);
  process.exit(2);
});
