/**
 * 中继信任边界回归 · 2026-12-11 安全审计
 * ================================================================
 * 审计发现的接管链（三道闸门各自独立成立，缺任何一道链路都通）：
 *   Hub 侧任何登录用户 → POST /api/app/relay/proxy（不带 ticket 即跳过校验）
 *   → relayRequest 默认剥掉 Authorization
 *   → 电脑端 handleRelayRequest 转发到 http://127.0.0.1:port
 *   → isTrustedLocalSource 看到 loopback → 内网免登录 → admin
 *
 * 合法手机流程（/api/app/relay/x/* + relayKey + keepAuth）会透传电脑端签发的
 * 本地登录 token，所以关掉中继请求的「本机信任」不会影响正常功能。
 *
 * 中继排除必须放在 isTrustedLocalSource 内部而不是 jwtAuth 调用点：
 * misc.ts / /metrics / localOnly 等直接调用点不经过 jwtAuth。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { AppConnectService, sanitizeRelayHeaders } from '../routes/app-connect.js';
import { jwtAuth, isTrustedLocalSource } from '../middleware/jwt-auth.js';
import { initDB, closeDB, db as dbApi } from '../storage/db.js';

let _seq = 0;
async function makeDb(): Promise<any> {
  try { await closeDB(); } catch { /* 上一轮可能没开 */ }
  const f = join(mkdtempSync(join(tmpdir(), 'lingxi-relayguard-')), `db${_seq++}.db`);
  await initDB(f);
  return dbApi;
}
function makeDeps(dataDir: string, db: any) {
  return { dataDir, port: 3456, version: 'test', requireAuth: (_q: any, _s: any, n: any) => n(), db, nextNumericId: () => 20001 };
}
function loopbackReq(extraHeaders: Record<string, string> = {}): any {
  return { headers: extraHeaders, socket: { remoteAddress: '127.0.0.1' }, method: 'GET', path: '/x' };
}

describe('中继信任边界（2026-12-11 安全审计）', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'lingxi-rg-')); });
  afterEach(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });

  it('闸门 1：register() 不允许非 owner 覆盖已登记实例', async () => {
    const db = await makeDb();
    const svc = new AppConnectService(makeDeps(dir, db));
    svc.register({ sub: 'u1', email: 'owner@x.com' }, { instanceId: 'pc-1', endpoint: 'http://a:3456' }, 'desktop');
    expect(() => svc.register({ sub: 'u2', email: 'attacker@x.com' }, { instanceId: 'pc-1', endpoint: 'http://evil:3456' }, 'desktop'))
      .toThrow('not_your_instance');
    // 原 owner 重新登记（重连/换 endpoint）必须仍然允许
    expect(() => svc.register({ sub: 'u1', email: 'owner@x.com' }, { instanceId: 'pc-1', endpoint: 'http://b:3456' }, 'desktop')).not.toThrow();
  });

  it('闸门 2：handleRelayRequest 必须给转发请求打上 x-lingxi-relayed 标记', async () => {
    const db = await makeDb();
    const svc = new AppConnectService(makeDeps(dir, db));
    const seen: any[] = [];
    const orig = (globalThis as any).fetch;
    (globalThis as any).fetch = async (url: any, init: any) => {
      seen.push({ url: String(url), headers: init.headers });
      return new Response('{}', { status: 200 });
    };
    try {
      await (svc as any).handleRelayRequest({ method: 'GET', path: '/api/auth/me', headers: { accept: 'application/json' } });
    } finally { (globalThis as any).fetch = orig; }
    expect(seen.length).toBe(1);
    expect(seen[0].url).toBe('http://127.0.0.1:3456/api/auth/me');
    expect(seen[0].headers['x-lingxi-relayed']).toBe('1');
    expect(seen[0].headers.accept).toBe('application/json'); // 原有头不丢
  });

  it('闸门 3a：isTrustedLocalSource 对带 x-lingxi-relayed 的 loopback 请求返回 false', () => {
    const savedMode = process.env.TRUSTED_LOCAL_MODE; delete process.env.TRUSTED_LOCAL_MODE; // 默认 all
    try {
      expect(isTrustedLocalSource(loopbackReq())).toBe(true); // 对照：不带标记 → 本机信任（既有行为）
      expect(isTrustedLocalSource(loopbackReq({ 'x-lingxi-relayed': '1' }))).toBe(false);
    } finally { if (savedMode !== undefined) process.env.TRUSTED_LOCAL_MODE = savedMode; }
  });

  it('闸门 3b：jwtAuth 对带 x-lingxi-relayed 的 loopback 请求不再免登录放行', () => {
    const savedAdmin = process.env.ADMIN_TOKEN; delete process.env.ADMIN_TOKEN;
    const savedMode = process.env.TRUSTED_LOCAL_MODE; delete process.env.TRUSTED_LOCAL_MODE; // 默认 all
    try {
      const mw = jwtAuth({ required: true });
      const mkRes = () => { const r: any = { code: 0 }; r.status = (c: number) => { r.code = c; return r; }; r.json = () => r; return r; };
      // 对照组：不带标记的 loopback 请求 → 内网免登录放行（既有行为，auth-trust.test.ts 已覆盖）
      const r0 = mkRes(); let n0 = 0;
      mw(loopbackReq(), r0, () => n0++);
      expect(n0).toBe(1); expect(r0.code).toBe(0);
      // 实验组：带标记 → 必须有真凭证
      const r1 = mkRes(); let n1 = 0;
      mw(loopbackReq({ 'x-lingxi-relayed': '1' }), r1, () => n1++);
      expect(n1).toBe(0); expect(r1.code).toBe(401);
    } finally {
      if (savedAdmin !== undefined) process.env.ADMIN_TOKEN = savedAdmin;
      if (savedMode !== undefined) process.env.TRUSTED_LOCAL_MODE = savedMode;
    }
  });

  it('闸门 3c：不经过 jwtAuth 的直接调用点同样被覆盖（/metrics 式的 isTrustedLocalSource 直调）', () => {
    const savedMode = process.env.TRUSTED_LOCAL_MODE; delete process.env.TRUSTED_LOCAL_MODE;
    try {
      // 模拟 /metrics 的写法：if (!isTrustedLocalSource(req) && !adminOk) → 403
      const gate = (req: any, adminOk = false) => isTrustedLocalSource(req) || adminOk;
      expect(gate(loopbackReq())).toBe(true); // 本机直连可以看 metrics
      expect(gate(loopbackReq({ 'x-lingxi-relayed': '1' }))).toBe(false); // 中继来的不行
      expect(gate(loopbackReq({ 'x-lingxi-relayed': '1' }), true)).toBe(true); // 带 admin token 仍然可以
    } finally { if (savedMode !== undefined) process.env.TRUSTED_LOCAL_MODE = savedMode; }
  });

  it('闸门 4（源码契约）：/api/update 的「本机」判定必须看 X-Forwarded-For', () => {
    const src = readFileSync(join(process.cwd(), 'index.ts'), 'utf8');
    const m = src.match(/app\.post\('\/api\/update'[\s\S]*?const isLocal = ([^\n]*);/);
    expect(m).toBeTruthy();
    expect(m![1]).toContain("req.headers['x-forwarded-for']"); // 反代后面人人都是 127.0.0.1
    expect(m![1]).not.toMatch(/req\.socket\.remoteAddress/);
  });

  it('闸门 5（源码契约）：relay/proxy 的 ticket 必填、ticket 有归属校验、unlink 真正解绑', () => {
    const src = readFileSync(join(process.cwd(), 'src/routes/app-connect.ts'), 'utf8');
    expect(src).toMatch(/if \(!ticket\) return res\.status\(401\)\.json\(\{ ok: false, error: 'ticket_required' \}\)/);
    expect(src).toMatch(/app\.post\('\/api\/app\/ticket'[\s\S]{0,1500}?it\.ownerKey !== self\.ownerKeyOf\(req\.user\)/);
    expect(src).toMatch(/app\.post\('\/api\/app\/unlink'[\s\S]{0,1500}?unlinkSync\(self\.linkFile\)/);
    expect(src).toMatch(/app\.post\('\/api\/app\/unlink'[\s\S]{0,800}?includes\('admin'\)/);
  });

  it('闸门 6（源码契约）：中继排除必须定义在 isTrustedLocalSource 内部，而不是某个调用点', () => {
    const src = readFileSync(join(process.cwd(), 'src/middleware/jwt-auth.ts'), 'utf8');
    const fn = src.match(/export function isTrustedLocalSource[\s\S]*?\n}/);
    expect(fn).toBeTruthy();
    expect(fn![0]).toContain("req.headers['x-lingxi-relayed']");
    // 调用点不得再各自手写一遍（否则将来有人加新调用点又会漏）
    expect((src.match(/req\.headers\['x-lingxi-relayed'\]/g) || []).length).toBe(1); // 代码只能有一处定义，注释不计
  });

  it('闸门 7：sanitizeRelayHeaders 的 keepAuth 契约 —— 整个安全论证的前提', () => {
    const h = { authorization: 'Bearer local-token', cookie: 'sid=1', host: 'hub:3456', 'x-instance-secret': 's', accept: 'application/json', 'x-lingxi-relayed': '0' };
    // keepAuth=true（合法手机流程 /relay/x/* 用）：Authorization 必须保留，否则手机每个接口都 401
    const kept = sanitizeRelayHeaders(h, true);
    expect(kept.authorization).toBe('Bearer local-token');
    expect(kept.accept).toBe('application/json');
    // 无论哪种模式，这些永远不能穿透到电脑端
    for (const k of ['cookie', 'host', 'x-instance-secret']) expect(kept[k]).toBeUndefined();
    // keepAuth=false（默认）：Authorization 必须被剥掉 —— 所以 /relay/proxy 才必须要求 ticket
    const stripped = sanitizeRelayHeaders(h, false);
    expect(stripped.authorization).toBeUndefined();
    expect(stripped.accept).toBe('application/json');
    for (const k of ['cookie', 'host', 'x-instance-secret']) expect(stripped[k]).toBeUndefined();
  });
});
