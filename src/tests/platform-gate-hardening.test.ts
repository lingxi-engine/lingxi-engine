/**
 * platform-server 令牌比较 / JWT 校验加固回归（2026-12-08）
 *
 * 背景（真实绕过，不是理论风险）：
 *   platform-server.ts 的全局访问网关原来是
 *     `if (h === PUBLIC_ACCESS_TOKEN || h === PLATFORM_ADMIN_TOKEN) return next();`
 *   而 `PLATFORM_ADMIN_TOKEN = process.env.PLATFORM_ADMIN_TOKEN || ''`。未配置时它是空串，
 *   无 token 的请求 `h` 也是空串 → `'' === ''` 命中 → 除 /api/health 外**所有接口裸奔**。
 *   同时 `===` 是非常量时间比较（计时侧信道）。
 *
 * 修复：全部改走 timingSafeTokenEqual（空值一律 false）；jwt.verify 显式锁定 HS256。
 *
 * platform-server.ts 是独立进程（import 即 listen），无法在单测里直接 import，
 * 因此这里用「源码契约 + 底层函数行为」两层锁死，防止回退。
 * 注意：所有负向断言都只扫**代码行**（剥掉注释），否则会被修复说明里的原文示例误伤。
 */
import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { timingSafeTokenEqual } from '../security/token-compare.js';

const FILE = path.join(process.cwd(), 'src', 'platform-server.ts');
const SRC = fs.readFileSync(FILE, 'utf8');
const CODE_LINES = SRC.split(/\r?\n/)
  .map((l, i) => ({ n: i + 1, l }))
  .filter(({ l }) => !/^\s*(\/\/|\*|\/\*)/.test(l)); // 去掉注释行
const CODE = CODE_LINES.map((o) => o.l).join('\n');

describe('platform-server：令牌比较必须恒定时间', () => {
  it('不存在令牌/密钥的 === 或 !== 裸比较', () => {
    const offenders = CODE_LINES.filter(({ l }) =>
      /(TOKEN|SECRET|token|secret)\s*(===|!==)|(===|!==)\s*[A-Za-z_.]*(TOKEN|SECRET)/.test(l),
    );
    expect(offenders.map((o) => `${o.n}: ${o.l.trim()}`)).toEqual([]);
  });

  it('全局访问网关走 timingSafeTokenEqual（空 PLATFORM_ADMIN_TOKEN 不再放行无 token 请求）', () => {
    expect(CODE).not.toMatch(/h\s*===\s*PUBLIC_ACCESS_TOKEN/);
    expect(CODE).not.toMatch(/h\s*===\s*PLATFORM_ADMIN_TOKEN/);
    const gate = CODE_LINES.filter(({ l }) => /timingSafeTokenEqual\(h,\s*PUBLIC_ACCESS_TOKEN\)/.test(l));
    expect(gate.length).toBe(1);
    const gateLine = gate[0].l;
    expect(gateLine).toMatch(/timingSafeTokenEqual\(h,\s*PLATFORM_ADMIN_TOKEN\)/);
    expect(gateLine).toMatch(/return next\(\)/);
  });

  it('网关拿到空 header 时不放行（复现原绕过场景）', () => {
    // 修复前：'' === '' → true（放行）；修复后必须是 false
    expect(timingSafeTokenEqual('', '')).toBe(false);
    expect(timingSafeTokenEqual('', 'mesh-token')).toBe(false);
    expect(timingSafeTokenEqual('mesh-token', '')).toBe(false);
  });

  it('MESH_TOKEN 相关的 5 个 HTTP 路由 + 1 个 WS 握手全部改用恒定时间比较', () => {
    const meshChecks = CODE_LINES.filter(({ l }) => /timingSafeTokenEqual\([^)]*MESH_TOKEN\)/.test(l));
    // 全局网关 1 处（PUBLIC_ACCESS_TOKEN 是 MESH_TOKEN 别名，不计入）。
    // 路由 5 处：/api/instances/heartbeat、/api/users/register、/api/instances/list、
    //           /api/instances/find-user、/api/users/find（2026-12-30 核对：此前断言写 4 条，
    //           实际源码早已是 5 条，计数过时导致误报；新增 MESH_TOKEN 路由时同步更新此数）
    // WS 握手 1 处 → 合计 6
    expect(meshChecks.length).toBe(6);
  });

  it('管理后台鉴权 platformAdminAuth 用恒定时间比较，且未配置时仍 503', () => {
    expect(CODE).toMatch(/if \(!PLATFORM_ADMIN_TOKEN\) return res\.status\(503\)/);
    expect(CODE).toMatch(/if \(!timingSafeTokenEqual\(provided, PLATFORM_ADMIN_TOKEN\)\) return res\.status\(401\)/);
  });

  it('旧版 sha256 密码比对仍是恒定时间（timingSafeEqual + 长度先判）', () => {
    expect(CODE).toMatch(/a\.length === b\.length && timingSafeEqual\(a, b\)/);
  });
});

describe('platform-server：JWT 校验锁定算法', () => {
  it('jwt.verify 显式限定 algorithms: [HS256]（防 alg=none / RS256→HMAC 算法混淆）', () => {
    const verifies = CODE_LINES.filter(({ l }) => /jwt\.verify\(/.test(l));
    expect(verifies.length).toBeGreaterThan(0);
    for (const v of verifies) {
      expect(v.l, `第 ${v.n} 行未锁定算法: ${v.l.trim()}`).toMatch(/algorithms:\s*\['HS256'\]/);
    }
  });

  it('jwt.sign 不指定其它算法（默认 HS256，与 verify 一致）', () => {
    const signs = CODE_LINES.filter(({ l }) => /jwt\.sign\(/.test(l));
    expect(signs.length).toBeGreaterThan(0);
    for (const s of signs) {
      expect(s.l).not.toMatch(/algorithm:\s*['"](?!HS256)/);
    }
  });
});
