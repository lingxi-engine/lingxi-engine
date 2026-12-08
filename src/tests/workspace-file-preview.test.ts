/**
 * GET /api/workspace/file + POST /api/workspace-mode — 工作区相关路由（v2.1.x）
 *
 * 安全边界回归：
 *   1. workspace 内文本文件可读，支持子目录
 *   2. `../` 逃逸、绝对路径逃逸一律拒绝（沙箱开关不影响）
 *   3. 扩展名白名单：.exe/.pdf 等非文本类型 415
 *   4. 含 NUL 字节的"伪文本"按二进制拒绝
 *   5. 不存在 → 404；空 path → 400
 *   6. 鉴权：复用 jwt-auth 的 isTrustedLocalSource（TRUSTED_LOCAL_MODE）
 *      - 非可信来源无 token → 401
 *      - 公网直连伪造 X-Forwarded-For: 127.0.0.1 → 仍然 401（socket 双重复核）
 *      - 反代场景按 XFF 链尾判定真实客户端
 *   7. POST /api/workspace-mode 必须鉴权 + 路径校验（2026-12-04 修复）
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';

let tmpWs: string;
let app: any;
let builtin: any;
const prevTrust = process.env.TRUSTED_LOCAL_MODE;
const prevWsRoot = (globalThis as any).__workspaceRoot;
const prevWsMode = (globalThis as any).__workspaceMode;

beforeAll(async () => {
  tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-file-preview-'));
  fs.writeFileSync(path.join(tmpWs, 'README.md'), '# hello\n灵犀', 'utf8');
  fs.mkdirSync(path.join(tmpWs, 'docs', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(tmpWs, 'docs', 'sub', 'report.txt'), 'line1\nline2', 'utf8');
  fs.writeFileSync(path.join(tmpWs, 'tool.exe'), 'MZ fake', 'utf8');
  fs.writeFileSync(path.join(tmpWs, 'fake.txt'), Buffer.from([0x41, 0x00, 0x42]), 'utf8');
  // 放一个 workspace 外的文件，验证逃逸读不到
  fs.writeFileSync(path.join(os.tmpdir(), 'ws-outside-secret.md'), 'SECRET', 'utf8');

  builtin = await import('../tools/builtin.js');
  builtin.setWorkspaceRoot(tmpWs);

  const misc = await import('../routes/misc.js');
  const ctx: any = { db: {}, manager: {}, router: {}, broadcast: () => {}, dataDir: tmpWs };
  app = express();
  app.use(express.json());
  // 与 index.ts 保持一致：生产开启 trust proxy=1，req.ip 来自 X-Forwarded-For
  app.set('trust proxy', 1);
  // 测试钩子：用 X-Test-IP 覆盖 socket 与 req.ip（模拟真实来源），X-Test-User 模拟已登录
  app.use((req: any, _res: any, next: any) => {
    const ip = req.headers['x-test-ip'];
    if (ip) {
      Object.defineProperty(req.socket, 'remoteAddress', { value: ip, configurable: true });
      Object.defineProperty(req, 'ip', { value: ip, configurable: true });
    }
    if (req.headers['x-test-user']) req.user = { sub: req.headers['x-test-user'] };
    next();
  });
  app.use('/api', misc.createMiscRoutes(ctx));
});

afterAll(() => {
  fs.rmSync(tmpWs, { recursive: true, force: true });
  try { fs.rmSync(path.join(os.tmpdir(), 'ws-outside-secret.md'), { force: true }); } catch {}
  if (prevTrust === undefined) delete process.env.TRUSTED_LOCAL_MODE; else process.env.TRUSTED_LOCAL_MODE = prevTrust;
  if (prevWsRoot === undefined) delete (globalThis as any).__workspaceRoot; else (globalThis as any).__workspaceRoot = prevWsRoot;
  if (prevWsMode === undefined) delete (globalThis as any).__workspaceMode; else (globalThis as any).__workspaceMode = prevWsMode;
});

describe('GET /api/workspace/file', () => {
  it('reads a text file inside workspace', async () => {
    const r = await request(app).get('/api/workspace/file').query({ path: 'README.md' });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.content).toContain('灵犀');
    expect(r.body.ext).toBe('.md');
  });

  it('reads nested subdirectory files', async () => {
    const r = await request(app).get('/api/workspace/file').query({ path: 'docs/sub/report.txt' });
    expect(r.status).toBe(200);
    expect(r.body.content).toBe('line1\nline2');
  });

  it('rejects ../ traversal (never leaks outside files)', async () => {
    for (const p of ['../ws-outside-secret.md', 'docs/../../ws-outside-secret.md', '..\\..\\ws-outside-secret.md']) {
      const r = await request(app).get('/api/workspace/file').query({ path: p });
      expect([403, 404]).toContain(r.status);
      expect(JSON.stringify(r.body)).not.toContain('SECRET');
    }
  });

  it('rejects absolute paths pointing outside workspace', async () => {
    const outside = path.join(os.tmpdir(), 'ws-outside-secret.md');
    const r = await request(app).get('/api/workspace/file').query({ path: outside });
    expect([403, 404]).toContain(r.status);
    expect(JSON.stringify(r.body)).not.toContain('SECRET');
  });

  it('rejects non-text extensions with 415', async () => {
    const r = await request(app).get('/api/workspace/file').query({ path: 'tool.exe' });
    expect(r.status).toBe(415);
    expect(r.body.ok).toBe(false);
  });

  it('rejects binary content disguised as .txt', async () => {
    const r = await request(app).get('/api/workspace/file').query({ path: 'fake.txt' });
    expect(r.status).toBe(415);
    expect(r.body.error).toMatch(/二进制/);
  });

  it('returns 404 for missing file', async () => {
    const r = await request(app).get('/api/workspace/file').query({ path: 'docs/nope.md' });
    expect(r.status).toBe(404);
  });

  it('returns 400 for empty path', async () => {
    const r = await request(app).get('/api/workspace/file').query({ path: '' });
    expect(r.status).toBe(400);
  });

  describe('auth (TRUSTED_LOCAL_MODE)', () => {
    it('public IP without token → 401', async () => {
      const r = await request(app).get('/api/workspace/file').query({ path: 'README.md' }).set('X-Test-IP', '8.8.8.8');
      expect(r.status).toBe(401);
    });

    it('public IP with login → 200', async () => {
      const r = await request(app).get('/api/workspace/file').query({ path: 'README.md' }).set('X-Test-IP', '8.8.8.8').set('X-Test-User', 'u-1');
      expect(r.status).toBe(200);
    });

    it('LAN IP without token → 200 (default mode=all)', async () => {
      const r = await request(app).get('/api/workspace/file').query({ path: 'README.md' }).set('X-Test-IP', '192.168.1.20');
      expect(r.status).toBe(200);
    });

    it('LAN IP without token → 401 when TRUSTED_LOCAL_MODE=loopback', async () => {
      process.env.TRUSTED_LOCAL_MODE = 'loopback';
      try {
        const r = await request(app).get('/api/workspace/file').query({ path: 'README.md' }).set('X-Test-IP', '192.168.1.20');
        expect(r.status).toBe(401);
      } finally {
        process.env.TRUSTED_LOCAL_MODE = prevTrust ?? 'all';
      }
    });

    it('loopback without token → 401 when TRUSTED_LOCAL_MODE=none', async () => {
      process.env.TRUSTED_LOCAL_MODE = 'none';
      try {
        const r = await request(app).get('/api/workspace/file').query({ path: 'README.md' }).set('X-Test-IP', '127.0.0.1');
        expect(r.status).toBe(401);
      } finally {
        process.env.TRUSTED_LOCAL_MODE = prevTrust ?? 'all';
      }
    });

    // 回归：旧实现在本文件里自带简化版信任判定，只看 req.ip，
    // 公网直连带 X-Forwarded-For: 127.0.0.1 即可伪装成本机读取工作区文件。
    it('spoofed X-Forwarded-For from a public socket → 401', async () => {
      const r = await request(app).get('/api/workspace/file')
        .query({ path: 'README.md' })
        .set('X-Test-IP', '8.8.8.8')
        .set('X-Forwarded-For', '127.0.0.1');
      expect(r.status).toBe(401);
      expect(JSON.stringify(r.body)).not.toContain('灵犀');
    });

    it('XFF chain tail decides (proxy appended real client) → 401', async () => {
      const r = await request(app).get('/api/workspace/file')
        .query({ path: 'README.md' })
        .set('X-Test-IP', '127.0.0.1')          // 本机 nginx
        .set('X-Forwarded-For', '127.0.0.1, 8.8.8.8'); // 链尾=真实公网客户端
      expect(r.status).toBe(401);
    });

    it('XFF chain tail is loopback (trusted client behind proxy) → 200', async () => {
      const r = await request(app).get('/api/workspace/file')
        .query({ path: 'README.md' })
        .set('X-Test-IP', '127.0.0.1')
        .set('X-Forwarded-For', '8.8.8.8, 127.0.0.1');
      expect(r.status).toBe(200);
    });
  });
});

describe('POST /api/workspace-mode', () => {
  it('public IP without token → 401 and workspace root untouched', async () => {
    (globalThis as any).__workspaceRoot = 'SENTINEL';
    const r = await request(app).post('/api/workspace-mode')
      .set('X-Test-IP', '8.8.8.8')
      .send({ mode: 'collab', workspaceRoot: 'C:\\Windows' });
    expect(r.status).toBe(401);
    expect((globalThis as any).__workspaceRoot).toBe('SENTINEL');
  });

  it('LAN IP → 200 and applies a valid absolute directory', async () => {
    const r = await request(app).post('/api/workspace-mode')
      .set('X-Test-IP', '192.168.1.20')
      .send({ mode: 'collab', workspaceRoot: tmpWs });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.mode).toBe('collab');
    expect(r.body.workspaceRoot).toBe(path.resolve(tmpWs));
    expect((globalThis as any).__workspaceRoot).toBe(path.resolve(tmpWs));
  });

  it('rejects a relative workspaceRoot', async () => {
    const r = await request(app).post('/api/workspace-mode')
      .set('X-Test-IP', '192.168.1.20')
      .send({ mode: 'personal', workspaceRoot: 'docs' });
    expect(r.status).toBe(400);
    expect(r.body.ok).toBe(false);
  });

  it('rejects a non-existent directory', async () => {
    const r = await request(app).post('/api/workspace-mode')
      .set('X-Test-IP', '192.168.1.20')
      .send({ mode: 'personal', workspaceRoot: path.join(tmpWs, 'no-such-dir') });
    expect(r.status).toBe(400);
  });

  it('rejects a path that is a file, not a directory', async () => {
    const r = await request(app).post('/api/workspace-mode')
      .set('X-Test-IP', '192.168.1.20')
      .send({ mode: 'personal', workspaceRoot: path.join(tmpWs, 'README.md') });
    expect(r.status).toBe(400);
  });

  it('rejects control characters in the path', async () => {
    const r = await request(app).post('/api/workspace-mode')
      .set('X-Test-IP', '192.168.1.20')
      .send({ mode: 'personal', workspaceRoot: tmpWs + '\u0000evil' });
    expect(r.status).toBe(400);
  });

  it('omitted workspaceRoot falls back to process.cwd()', async () => {
    const r = await request(app).post('/api/workspace-mode')
      .set('X-Test-IP', '192.168.1.20')
      .send({ mode: 'personal' });
    expect(r.status).toBe(200);
    expect(r.body.workspaceRoot).toBe(process.cwd());
  });
});

describe('POST /api/chats/:id/mode (defense in depth)', () => {
  it('public IP without token → 401 before touching the DB', async () => {
    const r = await request(app).post('/api/chats/chat-1/mode')
      .set('X-Test-IP', '8.8.8.8')
      .send({ mode: 'group' });
    expect(r.status).toBe(401);
  });
});
