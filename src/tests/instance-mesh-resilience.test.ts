/**
 * instance-mesh-resilience.test.ts — Mesh 客户端弹性修复回归 (2026-12-30)
 *
 * 事故背景（12-27~12-30 取证）：
 *  - 平台 nginx 502 返回 HTML，心跳 res.json() 抛 "Unexpected token '<'" 刷屏（16649 条）；
 *  - fetch 无超时、WS 无连接超时 → 12-28 全天 WS 卡死 CONNECTING，0 条事件；
 *  - 双入口重复 startInstanceMesh 不清旧 heartbeatTimer → 多倍心跳。
 *
 * 锁定四个修复：FIX-HEARTBEAT-TIMEOUT / FIX-HEARTBEAT-GUARD /
 *              FIX-WS-CONNECT-TIMEOUT / FIX-HEARTBEAT-LEAK
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('ws', async () => {
  const { EventEmitter } = await import('events');
  class FakeWebSocket extends EventEmitter {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    static instances: FakeWebSocket[] = [];
    readyState = FakeWebSocket.CONNECTING;
    url: string;
    terminated = false;
    sent: string[] = [];
    constructor(url: string) { super(); this.url = url; FakeWebSocket.instances.push(this); }
    send(data: string) { this.sent.push(String(data)); }
    terminate() {
      this.terminated = true;
      this.readyState = FakeWebSocket.CLOSED;
      this.emit('close', 1006, Buffer.from(''));
    }
    close(code?: number, reason?: string) {
      this.readyState = FakeWebSocket.CLOSED;
      this.emit('close', code ?? 1000, Buffer.from(reason || ''));
    }
  }
  return { default: FakeWebSocket };
});
vi.mock('../net/lan-discovery.js', () => ({ setMeshInstanceIdProvider: vi.fn() }));
vi.mock('../storage/db.js', () => ({ getDataDir: () => 'workspace/tmp/mesh-test' }));
vi.mock('../core/mesh-security.js', () => ({ signMeshMessage: vi.fn(async (m: any) => m) }));

import WebSocket from 'ws';
import { startInstanceMesh, stopInstanceMesh } from '../core/instance-mesh.js';

const FakeWS = WebSocket as any;
const PLATFORM = 'https://platform.test/mesh-platform';

function mockFetchJson(body: any, status = 200) {
  return vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k: string) => (k.toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => body,
  }));
}

let errSpy: any, logSpy: any, warnSpy: any;

beforeEach(() => {
  vi.useFakeTimers();
  FakeWS.instances.length = 0;
  errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', mockFetchJson({ ok: true, online: 1 }));
});

afterEach(() => {
  try { stopInstanceMesh(); } catch { /* ignore */ }
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const allLogs = (spy: any) => spy.mock.calls.map((c: any[]) => c.join(' ')).join('\n');

describe('Mesh 心跳弹性 (FIX-HEARTBEAT-GUARD / FIX-HEARTBEAT-TIMEOUT)', () => {
  it('平台 502 返回 HTML 时不再抛 Unexpected token，如实上报 HTTP 状态', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false, status: 502,
      headers: { get: () => 'text/html; charset=utf-8' },
      json: async () => { throw new SyntaxError("Unexpected token '<', \"<html>\"... is not valid JSON"); },
    })));
    startInstanceMesh(PLATFORM, 'tok', 3000, ['a']);
    await vi.advanceTimersByTimeAsync(30_000);
    const logs = allLogs(errSpy);
    expect(logs).toContain('HTTP 502');
    expect(logs).not.toContain('Unexpected token');
  }, 15000);

  it('心跳 fetch 携带 AbortSignal 超时（10s），超时走 TimeoutError 分支', async () => {
    const fetchMock = vi.fn(async (_url: any, _opts: any) => { throw Object.assign(new Error('aborted'), { name: 'TimeoutError' }); });
    vi.stubGlobal('fetch', fetchMock);
    startInstanceMesh(PLATFORM, 'tok', 3000, ['a']);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/api/instances/heartbeat');
    expect(opts.signal).toBeInstanceOf(AbortSignal); // FIX-HEARTBEAT-TIMEOUT 接线
    // 2026-12-30 降噪：平台重启期间瞬时网络错误降级 warn（不再 error 刷屏），超时分支文案不变
    expect(allLogs(warnSpy)).toContain('心跳请求超时（10s）');
  }, 15000);

  it('正常 JSON 心跳打印在线实例数', async () => {
    vi.stubGlobal('fetch', mockFetchJson({ ok: true, online: 7 }));
    startInstanceMesh(PLATFORM, 'tok', 3000, ['a']);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(allLogs(logSpy)).toContain('心跳 OK (7 在线实例)');
  }, 15000);
});

describe('Mesh WS 连接超时 (FIX-WS-CONNECT-TIMEOUT)', () => {
  it('20s 仍 CONNECTING → 强制 terminate 并走退避重连', async () => {
    startInstanceMesh(PLATFORM, 'tok', 3000, ['a']);
    expect(FakeWS.instances.length).toBe(1);
    expect(FakeWS.instances[0].url).toBe('wss://platform.test/mesh-platform/mesh');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(FakeWS.instances[0].terminated).toBe(true);
    expect(allLogs(warnSpy)).toContain('连接超时');
    // 退避重连（首次 5s，封顶 60s；给足窗口覆盖历史累计退避）
    await vi.advanceTimersByTimeAsync(61_000);
    expect(FakeWS.instances.length).toBeGreaterThanOrEqual(2);
  }, 15000);
});

describe('Mesh 心跳定时器泄漏 (FIX-HEARTBEAT-LEAK)', () => {
  it('重复 startInstanceMesh 后每 30s 仍只发一次心跳', async () => {
    const fetchMock = mockFetchJson({ ok: true, online: 1 });
    vi.stubGlobal('fetch', fetchMock);
    startInstanceMesh(PLATFORM, 'tok', 3000, ['a']);
    startInstanceMesh(PLATFORM, 'tok', 3000, ['a']); // 模拟 index.ts + misc.ts 双入口
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(1); // 旧实现为 2（定时器泄漏）
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  }, 15000);

  it('stopInstanceMesh 后心跳停止', async () => {
    const fetchMock = mockFetchJson({ ok: true, online: 1 });
    vi.stubGlobal('fetch', fetchMock);
    startInstanceMesh(PLATFORM, 'tok', 3000, ['a']);
    stopInstanceMesh();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(fetchMock).not.toHaveBeenCalled();
  }, 15000);
});

describe('Mesh 单连接保证 (FIX-WS-SINGLETON)', () => {
  it('双入口启动：旧 CONNECTING socket 被拆除，不再孤儿化', async () => {
    startInstanceMesh(PLATFORM, 'tok', 3000, ['a']);
    expect(FakeWS.instances.length).toBe(1);
    startInstanceMesh(PLATFORM, 'tok', 3000, ['a', 'b']); // 模拟 index.ts 二次初始化
    expect(FakeWS.instances.length).toBe(2);
    expect(FakeWS.instances[0].terminated).toBe(true); // 旧 socket 必须被拆（旧实现为 false）
    // 让新连接 open，避免 20s 连接超时走正常重连干扰计数
    const live = FakeWS.instances[1];
    live.readyState = FakeWS.OPEN;
    live.emit('open');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(FakeWS.instances.length).toBe(2); // 孤儿 close 不得触发额外重连
  }, 15000);

  it('孤儿 socket 迟到 open 不会重复发握手（握手只发一次）', async () => {
    startInstanceMesh(PLATFORM, 'tok', 3000, ['a']);
    startInstanceMesh(PLATFORM, 'tok', 3000, ['a']);
    // 旧 socket「迟到连上」：新实现已摘监听，无任何副作用
    FakeWS.instances[0].readyState = FakeWS.OPEN;
    FakeWS.instances[0].emit('open');
    const live = FakeWS.instances[1];
    live.readyState = FakeWS.OPEN;
    live.emit('open');
    const handshakes = live.sent.filter((s: string) => s.includes('mesh.handshake'));
    expect(handshakes.length).toBe(1); // 旧实现为 2（孤儿 open 经模块引用重复发）
    expect(FakeWS.instances[0].sent.length).toBe(0);
  }, 15000);

  it('stopInstanceMesh 取消待执行退避重连，不再复活', async () => {
    startInstanceMesh(PLATFORM, 'tok', 3000, ['a']);
    FakeWS.instances[0].close(1006); // 触发 5s 退避重连
    await vi.advanceTimersByTimeAsync(1000); // 重连定时器挂起中
    stopInstanceMesh();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(FakeWS.instances.length).toBe(1); // 旧实现会再建连接
  }, 15000);
});
