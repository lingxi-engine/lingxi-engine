/**
 * 限流中间件「行为级」回归测试（2026-12-09）
 *
 * 为什么需要：src/tests/auth-hardening-regression.test.ts 锁的是「源码文本契约」
 * （路由上有没有挂限流器），但限流器本身的行为（怎么取 IP、账号桶是否跨 IP 生效、
 * 窗口过期、429 响应体）此前没有任何测试 —— 改 clientIp 不会有人发现。
 *
 * 重点钉死 2026-12-09 的加固：X-Forwarded-For 伪造绕过。
 *   修复前：authRateLimit / loginIpRateLimit / codeSendRateLimit 硬编码 trustProxy:true，
 *   clientIp 无条件取 XFF 首段 → 引擎直接暴露公网时，攻击者每次换一个伪造 XFF
 *   就能把 IP 桶打散，IP 维度限流形同虚设。
 *   修复后：只有直连对端是本机/内网（或显式 TRUST_PROXY=1）才采信 XFF。
 */
import { describe, it, expect } from 'vitest';
import { rateLimit } from '../middleware/rate-limit.js';

const TRUST_ENV = process.env.TRUST_PROXY === 'true' || process.env.TRUST_PROXY === '1';

/** 每个用例独立 namespace，避免共享模块级 buckets 互相串桶 */
let nsSeq = 0;
const ns = (name: string) => `t-${name}-${Date.now()}-${nsSeq++}`;

function makeReq(o: { peer?: string; xff?: string; path?: string; body?: any; user?: any } = {}) {
  const peer = o.peer ?? '203.0.113.9'; // RFC5737 测试网段，视为「公网直连」
  return {
    path: o.path ?? '/api/auth/login',
    headers: o.xff ? { 'x-forwarded-for': o.xff } : {},
    socket: { remoteAddress: peer },
    ip: peer,
    body: o.body,
    user: o.user,
  };
}

function makeRes() {
  return {
    statusCode: 200 as number,
    headers: {} as Record<string, string>,
    body: undefined as any,
    setHeader(k: string, v: string) { this.headers[k] = v; return this; },
    status(c: number) { this.statusCode = c; return this; },
    json(b: any) { this.body = b; return this; },
  };
}

function call(mw: any, req: any) {
  const res = makeRes();
  let nexted = false;
  mw(req, res, () => { nexted = true; });
  return { res, nexted };
}

describe('rateLimit 基础行为', () => {
  it('窗口内放行，超过 max 返回 429 且带 retryAfter / 文案', () => {
    const mw = rateLimit({ windowMs: 60000, max: 2, namespace: ns('basic'), message: '太频繁' });
    expect(call(mw, makeReq()).nexted).toBe(true);
    expect(call(mw, makeReq()).nexted).toBe(true);
    const third = call(mw, makeReq());
    expect(third.nexted).toBe(false);
    expect(third.res.statusCode).toBe(429);
    expect(third.res.body.error).toBe('太频繁');
    expect(third.res.body.retryAfter).toBeGreaterThan(0);
  });

  it('放行时回写 X-RateLimit-Limit / Remaining 响应头', () => {
    const mw = rateLimit({ windowMs: 60000, max: 3, namespace: ns('hdr') });
    const first = call(mw, makeReq());
    expect(first.res.headers['X-RateLimit-Limit']).toBe('3');
    expect(first.res.headers['X-RateLimit-Remaining']).toBe('2');
  });

  it('窗口过期后额度恢复', async () => {
    const mw = rateLimit({ windowMs: 60, max: 1, namespace: ns('expire') });
    expect(call(mw, makeReq()).nexted).toBe(true);
    expect(call(mw, makeReq()).nexted).toBe(false);
    await new Promise((r) => setTimeout(r, 90));
    expect(call(mw, makeReq()).nexted).toBe(true);
  });

  it('skip 返回 true 时完全放行，不消耗额度', () => {
    const mw = rateLimit({ windowMs: 60000, max: 1, namespace: ns('skip'), skip: (req: any) => req.path === '/health' });
    for (let i = 0; i < 5; i++) expect(call(mw, makeReq({ path: '/health' })).nexted).toBe(true);
  });

  it('不同 namespace 的桶互不干扰（同 IP 同 path）', () => {
    const a = rateLimit({ windowMs: 60000, max: 1, namespace: ns('nsA') });
    const b = rateLimit({ windowMs: 60000, max: 1, namespace: ns('nsB') });
    expect(call(a, makeReq()).nexted).toBe(true);
    expect(call(a, makeReq()).nexted).toBe(false);
    expect(call(b, makeReq()).nexted).toBe(true);
  });
});

describe('2026-12-09 加固：X-Forwarded-For 伪造绕过', () => {
  it.skipIf(TRUST_ENV)('公网直连时伪造 XFF 不得打散 IP 桶（每次换 XFF 仍会被限）', () => {
    const mw = rateLimit({ windowMs: 60000, max: 3, trustProxy: true, namespace: ns('spoof') });
    for (let i = 0; i < 3; i++) {
      expect(call(mw, makeReq({ peer: '203.0.113.9', xff: `198.51.100.${i}` })).nexted).toBe(true);
    }
    const blocked = call(mw, makeReq({ peer: '203.0.113.9', xff: '198.51.100.99' }));
    expect(blocked.nexted).toBe(false);
    expect(blocked.res.statusCode).toBe(429);
  });

  it('本机 / 内网对端（nginx 反代）仍然采信 XFF，各自独立计数', () => {
    const mw = rateLimit({ windowMs: 60000, max: 1, trustProxy: true, namespace: ns('proxy') });
    const peers = ['127.0.0.1', '::1', '::ffff:127.0.0.1', '10.1.2.3', '192.168.1.5', '172.16.0.9', '172.31.255.1'];
    // 每个可信对端用「不同」的 XFF：若 XFF 被采信，它们各自独立成桶 → 全部放行。
    // （若 XFF 被忽略，则会按对端 IP 计数；这里对端各不相同，同样放行，
    //   所以再补一条「同一 XFF 二次请求被限」来证明桶的 key 确实是 XFF。）
    peers.forEach((peer, i) => {
      const r = call(mw, makeReq({ peer, xff: `198.51.100.${10 + i}` }));
      expect(r.nexted, `peer=${peer} 应放行`).toBe(true);
    });
    // 同一个 XFF 客户端再来一次 → 命中它自己的桶（证明按 XFF 计数，而非按对端）
    const again = call(mw, makeReq({ peer: '127.0.0.1', xff: '198.51.100.10' }));
    expect(again.nexted).toBe(false);
  });

  it('172.32.x / 172.15.x 不算内网（避免把公网段误判为可信反代）', () => {
    const mw = rateLimit({ windowMs: 60000, max: 1, trustProxy: true, namespace: ns('notprivate') });
    expect(call(mw, makeReq({ peer: '172.32.0.1', xff: '198.51.100.1' })).nexted).toBe(true);
    // 伪造的 XFF 不应被采信 → 同一对端第二次即被限
    expect(call(mw, makeReq({ peer: '172.32.0.1', xff: '198.51.100.2' })).nexted).toBe(false);
  });

  it('trustProxy 未开启时一律忽略 XFF', () => {
    const mw = rateLimit({ windowMs: 60000, max: 1, namespace: ns('noxff') });
    expect(call(mw, makeReq({ peer: '127.0.0.1', xff: '198.51.100.1' })).nexted).toBe(true);
    expect(call(mw, makeReq({ peer: '127.0.0.1', xff: '198.51.100.2' })).nexted).toBe(false);
  });
});

describe('账号桶（keyByBody）：换 IP 也绕不过', () => {
  it('同一账号跨 IP 累计到上限即 429', () => {
    const mw = rateLimit({
      windowMs: 60000, max: 2, trustProxy: true, namespace: ns('acct'),
      keyByBody: ['email', 'numeric_id'], message: '该账号登录尝试过多',
    });
    expect(call(mw, makeReq({ peer: '203.0.113.1', body: { email: 'a@b.com' } })).nexted).toBe(true);
    expect(call(mw, makeReq({ peer: '203.0.113.2', body: { email: 'a@b.com' } })).nexted).toBe(true);
    const third = call(mw, makeReq({ peer: '203.0.113.3', body: { email: 'a@b.com' } }));
    expect(third.nexted).toBe(false);
    expect(third.res.body.error).toBe('该账号登录尝试过多');
  });

  it('账号归一化：大小写 / 首尾空格视为同一账号', () => {
    const mw = rateLimit({ windowMs: 60000, max: 1, trustProxy: true, namespace: ns('acctnorm'), keyByBody: ['email'] });
    expect(call(mw, makeReq({ body: { email: '  User@Example.COM ' } })).nexted).toBe(true);
    expect(call(mw, makeReq({ body: { email: 'user@example.com' } })).nexted).toBe(false);
  });

  it('不同账号互不影响（IP 桶额度充足时）', () => {
    const mw = rateLimit({ windowMs: 60000, max: 5, trustProxy: true, namespace: ns('acctdiff'), keyByBody: ['email'] });
    for (let i = 0; i < 5; i++) {
      expect(call(mw, makeReq({ peer: '203.0.113.9', body: { email: `u${i}@b.com` } })).nexted).toBe(true);
    }
  });

  it('body 缺失 / 字段为空时只走 IP 桶，不产生空账号桶', () => {
    const mw = rateLimit({ windowMs: 60000, max: 2, trustProxy: true, namespace: ns('acctempty'), keyByBody: ['email'] });
    expect(call(mw, makeReq({ body: undefined })).nexted).toBe(true);
    expect(call(mw, makeReq({ body: { email: '' } })).nexted).toBe(true);
    // 第三次仍被 IP 桶拦住（说明没有把空账号当成一个共享桶放过）
    expect(call(mw, makeReq({ body: { other: 1 } })).nexted).toBe(false);
  });
});

describe('用户维度（keyByUser）', () => {
  it('已登录用户按用户计数，不同用户独立额度', () => {
    const mw = rateLimit({ windowMs: 60000, max: 1, keyByUser: true, namespace: ns('user') });
    expect(call(mw, makeReq({ user: { sub: 'user-1' } })).nexted).toBe(true);
    expect(call(mw, makeReq({ user: { sub: 'user-1' } })).nexted).toBe(false);
    expect(call(mw, makeReq({ user: { sub: 'user-2' } })).nexted).toBe(true);
  });

  it('未登录请求退回按 IP 计数', () => {
    const mw = rateLimit({ windowMs: 60000, max: 1, keyByUser: true, namespace: ns('userip') });
    expect(call(mw, makeReq({ peer: '203.0.113.9' })).nexted).toBe(true);
    expect(call(mw, makeReq({ peer: '203.0.113.9' })).nexted).toBe(false);
    expect(call(mw, makeReq({ peer: '203.0.113.10' })).nexted).toBe(true);
  });
});
