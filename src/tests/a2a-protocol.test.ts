/**
 * A2A 协议单元测试
 * 覆盖：Agent Card 构造、JSON-RPC 解析、任务状态机（不真正调 AI，用假 router）、
 *      鉴权中间件 a2aAuth（2026-12-08 新增：上线前补的回归覆盖）
 */
import { describe, it, expect } from 'vitest';
import { buildAgentCard, parseJsonRpc, a2aAuth, normalizeA2aMethod, A2A_METHOD_ALIASES } from '../routes/a2a.js';

describe('A2A buildAgentCard', () => {
  it('生成符合规范的 Agent Card', () => {
    const card = buildAgentCard({
      agentId: 'agent-1',
      name: '灵犀 · 小助手',
      description: 'test',
      url: 'http://localhost:3456/a2a',
      version: '2.0.0',
    });
    expect(card.protocolVersion).toBe('0.3.0');
    expect(card.capabilities.streaming).toBe(true);
    expect(card.authentication.schemes).toContain('bearer');
    expect(card.skills.length).toBeGreaterThan(0);
    expect(card.url).toBe('http://localhost:3456/a2a');
    expect(card.agentId).toBe('agent-1');
  });
});

describe('A2A parseJsonRpc', () => {
  it('合法请求解析成功', () => {
    const r = parseJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tasks/send', params: { message: { parts: [{ type: 'text', text: 'hi' }] } } });
    expect('error' in r).toBe(false);
    if (!('error' in r)) {
      expect(r.method).toBe('tasks/send');
      expect(r.id).toBe(1);
    }
  });

  it('缺 jsonrpc 拒绝', () => {
    const r = parseJsonRpc({ id: 1, method: 'x' });
    expect('error' in r).toBe(true);
  });

  it('数组体拒绝', () => {
    const r = parseJsonRpc([1, 2, 3]);
    expect('error' in r).toBe(true);
  });

  it('缺 method 拒绝', () => {
    const r = parseJsonRpc({ jsonrpc: '2.0', id: 1 });
    expect('error' in r).toBe(true);
  });

  it('id 缺省为 null（通知）', () => {
    const r = parseJsonRpc({ jsonrpc: '2.0', method: 'tasks/get', params: {} });
    if (!('error' in r)) expect(r.id).toBeNull();
  });
});

/** 极简 res 桩：记录 status / json，不真的写 socket */
function mkRes() {
  const res: any = { statusCode: 0, body: null };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: any) => { res.body = b; return res; };
  return res;
}

function withApiKey(key: string | undefined, fn: () => void) {
  const prev = process.env.A2A_API_KEY;
  if (key === undefined) delete process.env.A2A_API_KEY;
  else process.env.A2A_API_KEY = key;
  try { fn(); } finally {
    if (prev === undefined) delete process.env.A2A_API_KEY;
    else process.env.A2A_API_KEY = prev;
  }
}

describe('A2A a2aAuth 鉴权中间件', () => {
  it('无任何凭证 → 401（不得 500）', () => {
    withApiKey(undefined, () => {
      const res = mkRes();
      let called = false;
      a2aAuth({ headers: {} } as any, res, () => { called = true; });
      expect(called).toBe(false);
      expect(res.statusCode).toBe(401);
      expect(res.body?.error?.code).toBe(-32001);
    });
  });

  it('x-api-key 长度与配置不同 → 401（曾因 timingSafeEqual 抛 RangeError 变成 500）', () => {
    withApiKey('super-secret-key', () => {
      const res = mkRes();
      let called = false;
      a2aAuth({ headers: { 'x-api-key': 'short' } } as any, res, () => { called = true; });
      expect(called, '长度不同的 key 绝不能放行').toBe(false);
      expect(res.statusCode, '长度不同的 key 应返回 401 而非 500').toBe(401);
    });
  });

  it('x-api-key 等长但内容不同 → 401', () => {
    withApiKey('super-secret-key', () => {
      const res = mkRes();
      let called = false;
      a2aAuth({ headers: { 'x-api-key': 'super-secret-XXX' } } as any, res, () => { called = true; });
      expect(called).toBe(false);
      expect(res.statusCode).toBe(401);
    });
  });

  it('x-api-key 正确 → next() 且标记为 apiKey', () => {
    withApiKey('super-secret-key', () => {
      const res = mkRes();
      const req: any = { headers: { 'x-api-key': 'super-secret-key' } };
      let called = false;
      a2aAuth(req, res, () => { called = true; });
      expect(called).toBe(true);
      expect(req.a2aCaller?.kind).toBe('apiKey');
    });
  });

  it('未配置 A2A_API_KEY 时，任何 x-api-key 都不放行（不存在的密钥不能当通行证）', () => {
    withApiKey(undefined, () => {
      const res = mkRes();
      let called = false;
      a2aAuth({ headers: { 'x-api-key': 'anything-at-all' } } as any, res, () => { called = true; });
      expect(called).toBe(false);
      expect(res.statusCode).toBe(401);
    });
  });

  it('无效 Bearer token → 401（verifyAccessToken 抛错也不能变成 500）', () => {
    withApiKey(undefined, () => {
      const res = mkRes();
      let called = false;
      a2aAuth({ headers: { authorization: 'Bearer not-a-real-jwt' } } as any, res, () => { called = true; });
      expect(called).toBe(false);
      expect(res.statusCode).toBe(401);
    });
  });
});

/**
 * A2A 方法命名兼容层（2027-01-01）
 * 背景：Card 自述 0.3.0，但内部实现的是 0.2.x 命名（tasks/send …）。
 * 对接方按 0.3.x 文档发 message/send 会直接 Method not found —— 别名表解决这个"连不上"问题。
 */
describe('A2A 方法别名归一化', () => {
  it('0.3.x 命名 message/send → tasks/send', () => {
    expect(normalizeA2aMethod('message/send')).toBe('tasks/send');
  });

  it('0.3.x 命名 message/stream → tasks/sendSubscribe', () => {
    expect(normalizeA2aMethod('message/stream')).toBe('tasks/sendSubscribe');
  });

  it('旧命名与未知方法原样透传（不吞掉 Method not found）', () => {
    expect(normalizeA2aMethod('tasks/send')).toBe('tasks/send');
    expect(normalizeA2aMethod('tasks/get')).toBe('tasks/get');
    expect(normalizeA2aMethod('tasks/list')).toBe('tasks/list');
    expect(normalizeA2aMethod('whatever/nope')).toBe('whatever/nope');
  });

  it('别名词典里不包含语义不同的方法（tasks/resubscribe 不能冒充 tasks/sendSubscribe）', () => {
    expect(Object.keys(A2A_METHOD_ALIASES)).not.toContain('tasks/resubscribe');
  });

  it('Card 声明了 supportedProtocolVersions，覆盖 0.2.5 与 0.3.0', () => {
    const card = buildAgentCard({
      agentId: 'agent-1',
      name: '灵犀 · 小助手',
      description: 'test',
      url: 'http://localhost:3456/a2a',
      version: '2.0.0',
    });
    expect(card.supportedProtocolVersions).toContain('0.3.0');
    expect(card.supportedProtocolVersions).toContain('0.2.5');
    expect(String(card['x-lingxi-note'])).toContain('message/send');
  });
});
