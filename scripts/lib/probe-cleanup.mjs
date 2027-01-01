/**
 * 探针/E2E 脚本共用清理助手（FIX-20261231-PROBE-ACCOUNT-RESIDUE）
 *
 * 背景：probe-group-collab / e2e-social-test 等脚本默认打线上实例（127.0.0.1:3456），
 * 注册的测试账号（*@probe.test / *@test.local）跑完不删，越积越多，
 * 管理台用户列表被探针账号刷屏。本助手提供「跑完即清」的统一入口。
 *
 * 设计原则：
 *  - best-effort：清理失败只告警，绝不让测试脚本本身因此报错/改退出码；
 *  - 需要 ADMIN_TOKEN（env 或仓库根 .env），拿不到就跳过并打印原因；
 *  - 只删传入的 id，不做任何模糊匹配（模糊清扫见 scripts/cleanup-probe-accounts.mjs）。
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(HERE, '..', '..');

/** 读 ADMIN_TOKEN：优先环境变量，其次仓库根 .env（不引入 dotenv 依赖）。 */
export function readAdminToken() {
  if (process.env.ADMIN_TOKEN) return process.env.ADMIN_TOKEN.trim();
  const envPath = join(REPO_ROOT, '.env');
  if (!existsSync(envPath)) return '';
  try {
    for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*ADMIN_TOKEN\s*=\s*(.+?)\s*$/);
      if (m) return m[1].replace(/^["']|["']$/g, '');
    }
  } catch { /* 读不到就当没有 */ }
  return '';
}

/** 统一提取错误文案：后端有时回 {error:{message}}，有时回 {error:'字符串'}。 */
function errText(j) {
  const e = j?.error;
  if (!e) return '';
  if (typeof e === 'string') return e;
  return e.message || e.code || JSON.stringify(e);
}

/**
 * 删除指定测试账号（管理台同款接口 DELETE /api/admin/users/:id）。
 * 注意：该接口要求请求体带 { confirm: true }（admin-console.ts 的防误删守卫），缺了会 400。
 * @param {string} base  实例地址，如 http://127.0.0.1:3456
 * @param {Array<string|number>} userIds 要删的用户 id（字符串/数字均可）
 * @returns {Promise<{deleted:string[], failed:Array<{id:string,status:number,error?:string}>, skipped:boolean}>}
 */
export async function cleanupProbeUsers(base, userIds) {
  const ids = [...new Set((userIds || []).filter(Boolean).map(String))];
  const out = { deleted: [], failed: [], skipped: false };
  if (!ids.length) return out;
  const token = readAdminToken();
  if (!token) {
    console.log('  [cleanup] 跳过账号清理：未找到 ADMIN_TOKEN（env 或 .env）');
    out.skipped = true;
    return out;
  }
  for (const id of ids) {
    try {
      const r = await fetch(`${base}/api/admin/users/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { 'X-Admin-Token': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: true }),
      });
      let j = null;
      try { j = await r.json(); } catch { /* ignore */ }
      if (r.ok && j?.ok !== false) {
        out.deleted.push(id);
      } else {
        out.failed.push({ id, status: r.status, error: errText(j) });
      }
    } catch (e) {
      out.failed.push({ id, status: 0, error: String(e?.message || e) });
    }
  }
  if (out.deleted.length) console.log(`  [cleanup] 已删除测试账号 ${out.deleted.length} 个: ${out.deleted.join(', ')}`);
  for (const f of out.failed) console.log(`  [cleanup] 账号 ${f.id} 删除失败 HTTP ${f.status} ${f.error || ''}`);
  return out;
}

/**
 * 删除测试会话（用创建者自己的 token，走普通 DELETE /api/chats/:id）。
 * best-effort，失败只告警。
 */
export async function cleanupProbeChats(base, chatIds, token) {
  const ids = [...new Set((chatIds || []).filter(Boolean).map(String))];
  if (!ids.length || !token) return;
  for (const id of ids) {
    try {
      const r = await fetch(`${base}/api/chats/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!r.ok) console.log(`  [cleanup] 会话 ${id} 删除失败 HTTP ${r.status}`);
    } catch (e) {
      console.log(`  [cleanup] 会话 ${id} 删除异常: ${e?.message || e}`);
    }
  }
}
