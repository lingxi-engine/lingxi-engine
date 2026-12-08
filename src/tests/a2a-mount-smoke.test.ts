/**
 * A2A 路由挂载冒烟测试（2026-12-08）
 *
 * 背景：src/routes/a2a.ts 有 375 行完整实现、也有单测覆盖 buildAgentCard/parseJsonRpc，
 * 但主入口 index.ts 从未调用 registerA2ARoutes → 生产环境 /.well-known/agent.json 与 /a2a 全部 404。
 * 这类「写好没挂载」事故靠单测抓不到（单测只 import 纯函数，不经过 Express），
 * 所以这里用真实 HTTP 打一次：随机端口起一个最小 app，确认端点真的存在且鉴权生效。
 *
 * 不碰生产端口（3456），只读数据库（listAgents），无副作用。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import http from 'http';
import { registerA2ARoutes } from '../routes/a2a.js';

function listen(app: express.Express): Promise<{ server: http.Server; base: string }> {
  return new Promise(resolve => {
    const server = http.createServer(app as any);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as any;
      resolve({ server, base: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe('A2A 路由挂载冒烟', () => {
  let server: http.Server;
  let base = '';

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    registerA2ARoutes(app, { router: {} as any, manager: {} as any });
    const r = await listen(app);
    server = r.server;
    base = r.base;
  });

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  it('GET /.well-known/agent.json → 200 且是合法 Agent Card（免鉴权发现端点）', async () => {
    const r = await fetch(`${base}/.well-known/agent.json`);
    expect(r.status).toBe(200);
    const card: any = await r.json();
    expect(card.protocolVersion).toBe('0.3.0');
    expect(typeof card.url).toBe('string');
    expect(card.url.endsWith('/a2a')).toBe(true);
  });

  it('POST /a2a 无凭证 → 401（不是 404 / 500）', async () => {
    const r = await fetch(`${base}/a2a`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tasks/send', params: {} }),
    });
    expect(r.status).toBe(401);
    const body: any = await r.json();
    expect(body.error?.code).toBe(-32001);
  });

  it('GET /a2a/agents 无凭证 → 401', async () => {
    const r = await fetch(`${base}/a2a/agents`);
    expect(r.status).toBe(401);
  });

  it('未配置 A2A_API_KEY 时，随便一个 x-api-key 也进不去 → 401', async () => {
    const prev = process.env.A2A_API_KEY;
    delete process.env.A2A_API_KEY;
    try {
      const r = await fetch(`${base}/a2a`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'whatever' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tasks/get', params: { id: 'x' } }),
      });
      expect(r.status).toBe(401);
    } finally {
      if (prev !== undefined) process.env.A2A_API_KEY = prev;
    }
  });
});

describe('A2A 开关', () => {
  it('A2A_ENABLED=false → 不注册任何端点（404）', async () => {
    const prev = process.env.A2A_ENABLED;
    process.env.A2A_ENABLED = 'false';
    let server: http.Server | null = null;
    try {
      const app = express();
      app.use(express.json());
      registerA2ARoutes(app, { router: {} as any, manager: {} as any });
      const r = await listen(app);
      server = r.server;
      const res = await fetch(`${r.base}/.well-known/agent.json`);
      expect(res.status).toBe(404);
    } finally {
      if (prev === undefined) delete process.env.A2A_ENABLED;
      else process.env.A2A_ENABLED = prev;
      if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    }
  });
});
