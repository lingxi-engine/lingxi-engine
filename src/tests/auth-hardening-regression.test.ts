/**
 * 回归测试：登录限流加固 + 管理后台端点挂载（2026-12-04，2026-12-05 更新限流契约）
 *
 * 背景 1（安全）：登录接口原先只有全局 `app.use('/api/auth', authRateLimit)`，
 *   即「同 IP 每分钟 5 次」。NAT/反代下所有用户共用一个桶（误伤），
 *   而分布式撞库（多 IP 打同一账号）完全不受限。加固后登录路由额外挂
 *   IP 桶 + 账号桶，找回密码/发码按邮箱/手机号限流（防邮件/短信轰炸）。
 *
 *   2026-12-05：原先 reset-password / register / register-with-email 在全局兜底桶之外
 *   又各挂了一次 authRateLimit —— 同一个限流器被挂两次会各自独立计数，
 *   「每分钟 5 次」实际变成两个互不相干的桶，额度语义混乱且难以排查。
 *   已统一收敛为「全局兜底桶 + 敏感端点专属桶」两层，路由级不再重复挂。
 *
 * 背景 2（管理后台）：/api/admin/dashboard 与 /api/admin/usage 此前只存在于
 *   一个从未被挂载的死文件（admin-routes-dead.ts）里，且死文件用的是 sql.js 风格
 *   API（st.bind/step/getAsObject），与线上 better-sqlite3 不兼容 —— 照抄会静默返回
 *   全 0。现在两端点已按 better-sqlite3 写法挂进 index.ts。
 *
 * 这些断言锁的是「源码文本契约」，防止后续重构把加固/端点悄悄删掉。
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..');
const src = readFileSync(join(ROOT, 'index.ts'), 'utf8');
/** admin 路由实现（2026-12-09 从 index.ts 抽出）；守卫与挂载顺序仍看 index.ts */
const admin = readFileSync(join(ROOT, 'src', 'routes', 'admin-console.ts'), 'utf8');

describe('登录限流加固', () => {
  it('两个登录入口都挂了 IP 桶 + 账号桶', () => {
    for (const route of ['/api/auth/login', '/api/auth/login-by-id']) {
      const re = new RegExp("app\\.post\\('" + route + "',\\s*loginIpRateLimit,\\s*loginAccountRateLimit,");
      expect(src, route + ' 缺少限流中间件（IP 桶 / 账号桶）').toMatch(re);
    }
  });

  it('找回密码按邮箱/手机号限流，防止邮件/短信轰炸', () => {
    expect(src).toMatch(/app\.post\('\/api\/auth\/forgot-password',\s*codeSendRateLimit,/);
  });

  it('发码端点同样按邮箱/手机号限流（烧钱接口）', () => {
    expect(src).toMatch(/app\.post\('\/api\/auth\/send-code',\s*codeSendRateLimit,/);
  });

  it('所有 /api/auth 端点都被全局 authRateLimit 兜底桶覆盖（不裸奔）', () => {
    // 锁的是「兜底桶必须存在，且早于所有 auth 路由注册」，
    // 而不是「必须挂在每个路由上」这种实现细节。
    const guard = src.indexOf("app.use('/api/auth', authRateLimit)");
    expect(guard, '缺少 /api/auth 全局限流兜底桶').toBeGreaterThan(-1);
    for (const route of [
      '/api/auth/register',
      '/api/auth/login',
      '/api/auth/reset-password',
      '/api/auth/register-with-email',
    ]) {
      const at = src.indexOf("app.post('" + route + "'");
      expect(at, route + ' 未找到').toBeGreaterThan(guard);
    }
  });

  it('auth 路由上不得重复挂 authRateLimit（双桶各自计数，额度语义混乱）', () => {
    expect(src).not.toMatch(/app\.post\('\/api\/auth\/[^']+',\s*authRateLimit,/);
  });

  it('限流器来自 src/middleware/rate-limit.js（单一来源，不在 index.ts 内联）', () => {
    expect(src).toMatch(/import \{[^}]*loginIpRateLimit[^}]*\} from '\.\/src\/middleware\/rate-limit\.js'/);
    expect(src).toMatch(/import \{[^}]*codeSendRateLimit[^}]*\} from '\.\/src\/middleware\/rate-limit\.js'/);
  });
});

describe('管理后台端点：实现在 src/routes/admin-console.ts，由入口在 adminAuth 守卫之后挂载', () => {
  // 2026-12-09：admin 路由从 index.ts 抽到 src/routes/admin-console.ts（index.ts 5066 → 4807 行）。
  // 契约随之升级为两条：① 路由实现确实在模块里；② 入口导入并在守卫之后调用注册函数。
  // 只满足 ① 不满足 ② 就是「写好没挂载」；只满足 ② 不满足 ① 是空壳。
  const REGISTER_RE = /registerAdminConsoleRoutes\s*\(\s*app\b/;
  // 只看代码、不看注释：模块文件头部的说明里会提到 app.use(...)，剥掉注释再判定
  const stripComments = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

  it('入口导入 registerAdminConsoleRoutes，且调用点在 adminAuth 守卫之后', () => {
    expect(src).toMatch(/import \{ registerAdminConsoleRoutes \} from '\.\/src\/routes\/admin-console\.js'/);
    const guard = src.indexOf("app.use('/api/admin/*', adminAuth)");
    expect(guard, 'index.ts 缺少 adminAuth 守卫').toBeGreaterThan(-1);
    const call = src.search(REGISTER_RE);
    expect(call, 'index.ts 未调用 registerAdminConsoleRoutes(app, ...)').toBeGreaterThan(guard);
    // 守卫单一来源在入口：模块内不得再挂 app.use（避免「路由在前、守卫在后」的假安全）
    expect(stripComments(admin)).not.toMatch(/\bapp\.use\(/);
  });

  it('dashboard / usage / ban / unban / delete 都在 admin-console.ts', () => {
    expect(admin).toContain("app.get('/api/admin/dashboard'");
    expect(admin).toContain("app.get('/api/admin/usage'");
    expect(admin).toContain("app.post('/api/admin/users/:id/ban'");
    expect(admin).toContain("app.post('/api/admin/users/:id/unban'");
    expect(admin).toContain("app.delete('/api/admin/users/:id'");
  });

  it('dashboard 用 better-sqlite3 写法，不含 sql.js 风格 API', () => {
    const i = admin.indexOf("app.get('/api/admin/dashboard'");
    const chunk = admin.slice(i, i + 2500);
    expect(chunk).toMatch(/getDB\(\)\.prepare\(/);
    expect(chunk).not.toMatch(/getAsObject|\.step\(\)/);
  });

  it('dashboard 用户列表显式选列，不泄露 password_hash', () => {
    const i = admin.indexOf("app.get('/api/admin/dashboard'");
    const chunk = admin.slice(i, i + 2500);
    expect(chunk).toMatch(/SELECT id, numeric_id, display_name, email, username, status, email_verified, created_at, last_active_at FROM users/);
    expect(chunk).not.toMatch(/SELECT \* FROM users/);
  });

  it('删除接口必须要求 confirm:true', () => {
    const i = admin.indexOf("app.delete('/api/admin/users/:id'");
    const chunk = admin.slice(i, i + 600);
    expect(chunk).toMatch(/req\.body\.confirm !== true/);
  });

  it('删除顺序：先收集独占会话，再清理 participants（顺序 bug 回归）', () => {
    const i = admin.indexOf("app.delete('/api/admin/users/:id'");
    const chunk = admin.slice(i, i + 4000);
    const collect = chunk.indexOf('let doomed: string[] = []');
    const sweep = chunk.indexOf('PRAGMA table_info');
    const deleteUser = chunk.indexOf('DELETE FROM users WHERE id = ?');
    expect(collect).toBeGreaterThan(-1);
    expect(sweep).toBeGreaterThan(collect);
    expect(deleteUser).toBeGreaterThan(sweep);
  });

  it('封禁必须吊销该用户全部未吊销会话', () => {
    const i = admin.indexOf("app.post('/api/admin/users/:id/ban'");
    const chunk = admin.slice(i, i + 900);
    expect(chunk).toMatch(/UPDATE user_sessions SET revoked_at/);
    expect(chunk).toMatch(/status = 'banned'/);
  });
});
