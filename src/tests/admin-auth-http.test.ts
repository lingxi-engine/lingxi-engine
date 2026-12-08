/**
 * adminAuth 的 HTTP 层行为契约（2026-12-08）
 *
 * 背景：管理接口的唯一守卫是 src/middleware/admin-auth.ts（index.ts 里
 * `app.use('/api/admin/*', adminAuth)`）。此前只有「读源码断言它被挂载」的测试
 * （route-mount-contracts / auth-hardening-regression），没有任何一条真实 HTTP 用例
 * 锁死它的行为 —— 一旦有人把 503 改成 200、或把恒定时间比较改回 `===`，测试不会红。
 *
 * 本文件分三层锁死：
 *   1) 真实 HTTP（supertest）：fail-secure 语义、错 token / 变体 / 重复 header 全 403、
 *      正确 token 200 且下游 handler 只跑一次；
 *   2) 底层 timingSafeTokenEqual 的边界（空值绝不相等、非字符串不抛异常）；
 *   3) 源码契约：HTTP 层测不出「恒定时间比较被改回 ===」这种只有计时差异的回退，
 *      也测不出「typeof 守卫被删」这种被下层兜住的回退，所以再补一层静态断言。
 *      （变异验证：把比较改回 !==、删掉 typeof 守卫，1)+2) 都不会红，只有 3) 会红。）
 */
import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { adminAuth } from '../middleware/admin-auth.js';
import { timingSafeTokenEqual } from '../security/token-compare.js';

const ORIGINAL = process.env.ADMIN_TOKEN;
const GOOD = 'admin-token-for-test-0123456789abcdef';

function buildApp() {
  const app = express();
  app.use(express.json());
  const state = { hits: 0 };
  app.use('/api/admin', adminAuth);
  app.get('/api/admin/ping', (_req, res) => {
    state.hits++;
    res.json({ ok: true });
  });
  app.post('/api/admin/echo', (req, res) => {
    state.hits++;
    res.json({ ok: true, body: req.body });
  });
  return { app, state };
}

/** 绕过 superagent（它的 .set() 同名 header 是覆盖而非追加），发原始 HTTP 请求 */
function rawGet(port: number, p: string, headers: Record<string, string | string[]>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'GET', headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode || 0));
    });
    req.on('error', reject);
    req.end();
  });
}

afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.ADMIN_TOKEN;
  else process.env.ADMIN_TOKEN = ORIGINAL;
});

describe('adminAuth — fail-secure 契约（真实 HTTP）', () => {
  it('未配置 ADMIN_TOKEN → 503，下游 handler 绝不执行', async () => {
    delete process.env.ADMIN_TOKEN;
    const { app, state } = buildApp();
    const r = await request(app).get('/api/admin/ping');
    expect(r.status).toBe(503);
    expect(r.body?.ok).toBe(false);
    expect(r.body?.error?.code).toBe('admin_token_missing');
    expect(state.hits).toBe(0);
  });

  it('ADMIN_TOKEN 为空串 → 同样 503（空值不算「已配置」）', async () => {
    process.env.ADMIN_TOKEN = '';
    const { app, state } = buildApp();
    const r = await request(app).get('/api/admin/ping');
    expect(r.status).toBe(503);
    expect(state.hits).toBe(0);
  });

  it('未配置 ADMIN_TOKEN 时，即使请求带了 token 也是 503（不存在后门）', async () => {
    delete process.env.ADMIN_TOKEN;
    const { app, state } = buildApp();
    const r = await request(app).get('/api/admin/ping').set('x-admin-token', GOOD);
    expect(r.status).toBe(503);
    expect(state.hits).toBe(0);
  });

  it('缺 X-Admin-Token header → 403', async () => {
    process.env.ADMIN_TOKEN = GOOD;
    const { app, state } = buildApp();
    const r = await request(app).get('/api/admin/ping');
    expect(r.status).toBe(403);
    expect(r.body?.error?.code).toBe('forbidden');
    expect(state.hits).toBe(0);
  });

  it('错误 token → 403', async () => {
    process.env.ADMIN_TOKEN = GOOD;
    const { app, state } = buildApp();
    const r = await request(app).get('/api/admin/ping').set('x-admin-token', 'wrong-token');
    expect(r.status).toBe(403);
    expect(state.hits).toBe(0);
  });

  it('正确 token 的前缀 / 后缀 / 大小写 / 编码变体 → 403（不允许部分匹配）', async () => {
    process.env.ADMIN_TOKEN = GOOD;
    const { app, state } = buildApp();
    // 注意：不加「首尾空格」变体 —— Node 的 HTTP 解析器会裁掉 header 值首尾 OWS，
    // 那种请求本来就等于原 token，断言 403 属于误报。
    const variants = [
      GOOD.slice(0, -1), // 少最后一个字符
      GOOD + 'x', // 多一个字符
      GOOD.slice(1), // 少第一个字符
      GOOD.toUpperCase(), // 大小写
      GOOD.replace('-', '_'), // 同长度不同字符
      Buffer.from(GOOD, 'utf8').toString('base64'), // 编码变体
    ];
    for (const v of variants) {
      const r = await request(app).get('/api/admin/ping').set('x-admin-token', v);
      expect(r.status, `变体不应通过: ${JSON.stringify(v)}`).toBe(403);
    }
    expect(state.hits).toBe(0);
  });

  it('重复同名 header（Node 合并成 "a, b"）→ 403', async () => {
    process.env.ADMIN_TOKEN = GOOD;
    const { app, state } = buildApp();
    const server = app.listen(0);
    try {
      const port = (server.address() as AddressInfo).port;
      // 两条相同的 header 行 → Node 收到后合并为 "token, token" → 不应通过
      expect(await rawGet(port, '/api/admin/ping', { 'x-admin-token': [GOOD, GOOD] })).toBe(403);
      // 两条不同的 header 行（一对一错）→ 同样拒绝
      expect(await rawGet(port, '/api/admin/ping', { 'x-admin-token': [GOOD, 'wrong'] })).toBe(403);
      // 单条正确 header → 放行（对照组，确认上面的 403 不是因为请求本身坏了）
      expect(await rawGet(port, '/api/admin/ping', { 'x-admin-token': GOOD })).toBe(200);
    } finally {
      server.closeAllConnections?.();
      server.close();
    }
    expect(state.hits).toBe(1);
  });

  it('正确 token → 200，且 handler 只执行一次', async () => {
    process.env.ADMIN_TOKEN = GOOD;
    const { app, state } = buildApp();
    const r = await request(app).get('/api/admin/ping').set('x-admin-token', GOOD);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true });
    expect(state.hits).toBe(1);
  });

  it('POST 与 GET 走同一守卫（写操作不会被漏拦）', async () => {
    process.env.ADMIN_TOKEN = GOOD;
    const { app, state } = buildApp();
    const denied = await request(app).post('/api/admin/echo').send({ a: 1 });
    expect(denied.status).toBe(403);
    expect(state.hits).toBe(0);

    const ok = await request(app).post('/api/admin/echo').set('x-admin-token', GOOD).send({ a: 1 });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ ok: true, body: { a: 1 } });
    expect(state.hits).toBe(1);
  });
});

describe('timingSafeTokenEqual — 边界', () => {
  it('完全相等 → true', () => {
    expect(timingSafeTokenEqual(GOOD, GOOD)).toBe(true);
    expect(timingSafeTokenEqual('a', 'a')).toBe(true);
  });

  it('长度不同 → false，且不抛 RangeError', () => {
    expect(() => timingSafeTokenEqual('abc', 'abcd')).not.toThrow();
    expect(timingSafeTokenEqual('abc', 'abcd')).toBe(false);
  });

  it('空值绝不相等（堵死 `\'\' === \'\'` 绕过）', () => {
    expect(timingSafeTokenEqual('', '')).toBe(false);
    expect(timingSafeTokenEqual('', GOOD)).toBe(false);
    expect(timingSafeTokenEqual(GOOD, '')).toBe(false);
    expect(timingSafeTokenEqual(undefined, GOOD)).toBe(false);
    expect(timingSafeTokenEqual(GOOD, undefined)).toBe(false);
    expect(timingSafeTokenEqual(null, null)).toBe(false);
  });

  it('非字符串入参 → false，且不抛异常（Buffer.from(数字) 会抛 TypeError）', () => {
    expect(() => timingSafeTokenEqual(12345 as any, GOOD)).not.toThrow();
    expect(timingSafeTokenEqual(12345 as any, GOOD)).toBe(false);
    expect(timingSafeTokenEqual({} as any, GOOD)).toBe(false);
    expect(timingSafeTokenEqual([] as any, GOOD)).toBe(false);
    expect(timingSafeTokenEqual(['a', 'b'] as any, 'a,b')).toBe(false);
  });

  it('大小写敏感', () => {
    expect(timingSafeTokenEqual('AbC', 'abc')).toBe(false);
  });

  it('多字节字符按 UTF-8 字节比较（长度按字节算）', () => {
    expect(timingSafeTokenEqual('令牌', '令牌')).toBe(true);
    expect(timingSafeTokenEqual('令牌', '令')).toBe(false);
  });
});

describe('adminAuth — 源码契约（HTTP 层测不出的回退）', () => {
  const SRC = fs.readFileSync(path.join(process.cwd(), 'src', 'middleware', 'admin-auth.ts'), 'utf8');
  const CODE = SRC.split(/\r?\n/)
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join('\n');

  it('令牌比较走 timingSafeTokenEqual，没有 === / !== 裸比较（计时侧信道）', () => {
    expect(CODE).toMatch(/import \{ timingSafeTokenEqual \} from '\.\.\/security\/token-compare\.js'/);
    expect(CODE).toMatch(/timingSafeTokenEqual\(token, expected\)/);
    expect(CODE).not.toMatch(/token\s*(===|!==)\s*expected|expected\s*(===|!==)\s*token/);
  });

  it('保留 typeof token !== string 防御（非字符串 header 直接 403）', () => {
    expect(CODE).toMatch(/typeof token !== 'string'/);
    expect(CODE).toMatch(/res\.status\(403\)/);
  });

  it('fail-secure 分支仍在：!expected → 503', () => {
    expect(CODE).toMatch(/if \(!expected\)/);
    expect(CODE).toMatch(/res\.status\(503\)/);
    expect(CODE).toMatch(/admin_token_missing/);
  });
});
