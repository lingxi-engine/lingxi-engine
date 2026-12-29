/**
 * 回归守卫：deploy/site-server.js 的 WebSocket 升级行为。
 *
 * 背景（2026-12-29 审查发现的死代码 bug）：
 *   文件末尾曾注册了「两个」server.on('upgrade') 监听器，
 *   第一个无条件 socket.destroy()，导致第二个 /ws 代理永远轮不到
 *   → 经官网的 WebSocket 通道恒为死路（线上 wsConnections:0 与之吻合）。
 *
 * 修复后的契约（本测试锁定）：
 *   1. 默认 fail-closed：无 ALLOW_WS_PROXY=1 时，/ws 与 /m/ws 一律直接断开，且不触碰引擎；
 *   2. ALLOW_WS_PROXY=1 时 /ws 正常透传到引擎，101 与尾随字节原样转发，可双向收发；
 *   3. /m/ws 剥掉 /m 前缀后转发为 /ws；
 *   4. 非 /ws 路径即使开了开关也仍然拒绝；
 *   5. 只改写 Host 头（不重复、不泄露公网 Host）。
 *
 * 测试方式：读取真实文件，仅替换 PORT / ENGINE_PORT / ROOT 三个常量后落到
 * os.tmpdir() 以 .cjs 形式 spawn，避免占用线上 8080/3456 与 /var/www/lingxi。
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SRC_FILE = path.join(REPO_ROOT, 'deploy', 'site-server.js');

const SITE_PORT = 18080;
const ENG_PORT = 13456;

const WS_HANDSHAKE = (p: string, host = 'www.lingxi-engine.com') =>
  `GET ${p} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
  'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n';

let testCopy = '';
const children: ChildProcess[] = [];
let fakeEngine: net.Server;
let seenRaw: string | null = null;

function buildTestCopy(): string {
  let src = fs.readFileSync(SRC_FILE, 'utf8');
  src = src.replace('const PORT = 8080;', `const PORT = ${SITE_PORT};`);
  src = src.replace('const ENGINE_PORT = 3456;', `const ENGINE_PORT = ${ENG_PORT};`);
  src = src.replace(
    "const ROOT = '/var/www/lingxi';",
    `const ROOT = ${JSON.stringify(path.join(os.tmpdir(), 'lx-site-no-such-root'))};`
  );
  const out = path.join(os.tmpdir(), `lx-site-server-test-${process.pid}.cjs`);
  fs.writeFileSync(out, src, 'utf8');
  return out;
}

function startSite(env: Record<string, string>): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [testCopy], { env: { ...process.env, ...env } });
    children.push(p);
    const timer = setTimeout(() => reject(new Error('site-server start timeout')), 8000);
    p.stdout?.on('data', (d) => {
      if (String(d).includes('running on port')) {
        clearTimeout(timer);
        resolve(p);
      }
    });
    p.stderr?.on('data', (d) => console.error('[site-server] ' + d));
    p.on('exit', (c) => {
      clearTimeout(timer);
      reject(new Error('site-server exited ' + c));
    });
  });
}

/** 发一次升级请求，收集原始响应字节直到对端关闭 / 超时 */
function rawUpgrade(p: string): Promise<{ status: string; text: string; closed: boolean }> {
  return new Promise((resolve) => {
    const s = net.connect(SITE_PORT, '127.0.0.1', () => s.write(WS_HANDSHAKE(p)));
    let buf = '';
    const finish = (closed: boolean) => {
      s.destroy();
      resolve({
        status: buf.split('\r\n')[0] || '(none)',
        text: buf,
        closed,
      });
    };
    s.on('data', (d) => (buf += d.toString('utf8')));
    s.on('error', () => finish(true));
    s.on('close', () => finish(true));
    setTimeout(() => finish(false), 1500);
  });
}

/** 轮询等待端口释放，避免下一个用例 EADDRINUSE */
function waitPortFree(port: number, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const probe = () =>
    new Promise<boolean>((resolve) => {
      const s = net.connect(port, '127.0.0.1');
      s.once('connect', () => {
        s.destroy();
        resolve(true); // 还在监听
      });
      const done = () => {
        s.destroy();
        resolve(false);
      };
      s.once('error', done);
      setTimeout(done, 300);
    });
  return (async () => {
    while (Date.now() < deadline) {
      if (!(await probe())) return;
      await new Promise((r) => setTimeout(r, 100));
    }
  })();
}

describe('deploy/site-server.js WebSocket 升级契约', () => {
  beforeAll(async () => {
    testCopy = buildTestCopy();
    fakeEngine = net.createServer((sock) => {
      sock.on('error', () => {});
      sock.once('data', (d) => {
        seenRaw = d.toString('utf8');
        sock.write(
          'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
            'Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n'
        );
        sock.write('ENGINE_HELLO');
        sock.on('data', (x) => sock.write(x));
      });
    });
    await new Promise<void>((r) => fakeEngine.listen(ENG_PORT, '127.0.0.1', () => r()));
  }, 20000);

  afterEach(async () => {
    for (const c of children.splice(0)) {
      try {
        c.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }
    await waitPortFree(SITE_PORT);
  });

  afterAll(async () => {
    for (const c of children) c.kill();
    await new Promise<void>((r) => fakeEngine.close(() => r()));
    try {
      fs.unlinkSync(testCopy);
    } catch {
      /* ignore */
    }
  });

  it('默认 fail-closed：/ws 与 /m/ws 直接断开，且不触碰引擎', async () => {
    await startSite({ ALLOW_WS_PROXY: '' });
    seenRaw = null;

    const a = await rawUpgrade('/ws');
    expect(a.status).not.toContain('101');
    expect(a.closed).toBe(true);
    expect(seenRaw).toBeNull();

    const b = await rawUpgrade('/m/ws');
    expect(b.closed).toBe(true);
    expect(seenRaw).toBeNull();
  });

  it('ALLOW_WS_PROXY=1：/ws 透传 101 + 尾随字节 + 双向收发', async () => {
    const site = await startSite({ ALLOW_WS_PROXY: '1' });
    seenRaw = null;

    const got = await new Promise<string>((resolve) => {
      const s = net.connect(SITE_PORT, '127.0.0.1', () => s.write(WS_HANDSHAKE('/ws?room=1')));
      let buf = '';
      s.on('data', (d) => {
        buf += d.toString('utf8');
        if (buf.includes('ENGINE_HELLO')) s.write('PING');
        if (buf.includes('PING')) {
          const snapshot = buf;
          s.destroy();
          resolve(snapshot);
        }
      });
      s.on('error', () => resolve(buf));
      s.on('close', () => resolve(buf));
      setTimeout(() => {
        s.destroy();
        resolve(buf);
      }, 2000);
    });

    expect(got).toContain('101 Switching Protocols');
    expect(got).toContain('ENGINE_HELLO'); // 与 101 同批到达的尾随字节不能丢
    expect(got).toContain('PING'); // 双向透传

    // 原路径保留 + Host 改写为引擎地址、且不重复
    expect(String(seenRaw).split('\r\n')[0]).toBe('GET /ws?room=1 HTTP/1.1');
    const hosts = String(seenRaw).match(/^Host:/gim) || [];
    expect(hosts).toHaveLength(1);
    expect(String(seenRaw)).toMatch(/Host: 127\.0\.0\.1:13456/i);
    expect(String(seenRaw)).not.toContain('lingxi-engine.com');

    site.kill();
  });

  it('ALLOW_WS_PROXY=1：/m/ws 剥前缀转发为 /ws', async () => {
    await startSite({ ALLOW_WS_PROXY: '1' });
    seenRaw = null;

    await rawUpgrade('/m/ws?room=2');

    expect(String(seenRaw).split('\r\n')[0]).toBe('GET /ws?room=2 HTTP/1.1');
  });

  it('ALLOW_WS_PROXY=1：非 /ws 路径仍然拒绝', async () => {
    await startSite({ ALLOW_WS_PROXY: '1' });
    seenRaw = null;

    const r = await rawUpgrade('/socket.io/');
    expect(r.closed).toBe(true);
    expect(String(seenRaw)).not.toContain('socket.io'); // 引擎未被触碰
  });

  it('upgrade 监听器只有一个（防双监听回归）', () => {
    const src = fs.readFileSync(SRC_FILE, 'utf8');
    const hits = src.match(/server\.on\(\s*['"]upgrade['"]/g) || [];
    expect(hits).toHaveLength(1);
  });
});
