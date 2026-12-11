/**
 * fetchPlatform（src/net/platform-fetch.ts）超时 + 熔断行为测试。
 *
 * 这些逻辑只在「平台挂了但不拒绝连接」时才生效——正是最容易被漏测的路径。
 * 全部用 stub 的 fetch，不碰网络；冷却期用 40ms 真实计时，不用 fake timers
 * （AbortSignal.timeout 内部走真实计时器，fake timers 会让超时测试失真）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PLATFORM_BREAKER,
  PlatformCircuitOpenError,
  circuitStateFor,
  fetchPlatform,
  resetCircuits,
} from '../net/platform-fetch.js';

const ORIGIN = 'https://platform.test';
const URL_A = `${ORIGIN}/api/admin/users`;
const URL_B = 'https://other.test/api/x';

const okResp = () => new Response('{}', { status: 200 });
const statusResp = (s: number) => new Response('', { status: s });
const netErr = () => new TypeError('fetch failed');
/** 模拟「连上了但永远不回包」：只在 signal 中止时才 reject，和真实 fetch 行为一致 */
const hang = (_url: string, init: RequestInit) =>
  new Promise<Response>((_resolve, rej) => init.signal!.addEventListener('abort', () => rej(init.signal!.reason)));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetCircuits();
  fetchMock = vi.fn();
  fetchMock.mockResolvedValue(okResp());
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  PLATFORM_BREAKER.failureThreshold = 3;
  PLATFORM_BREAKER.cooldownMs = 30_000;
  PLATFORM_BREAKER.timeoutMs = 3_000;
  resetCircuits();
});

/** 连续失败到阈值，让指定地址的熔断器打开 */
async function trip(url = URL_A): Promise<void> {
  fetchMock.mockRejectedValue(netErr());
  for (let i = 0; i < PLATFORM_BREAKER.failureThreshold; i++) {
    await expect(fetchPlatform(url)).rejects.toThrow('fetch failed');
  }
}

describe('fetchPlatform — 正常路径', () => {
  it('成功请求原样返回 Response，熔断状态保持干净', async () => {
    const r = await fetchPlatform(URL_A);
    expect(r.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(circuitStateFor(URL_A)).toEqual({ failures: 0, openUntil: 0 });
  });

  it('4xx 不计入失败：平台活着，只是这次请求不对', async () => {
    fetchMock.mockResolvedValue(statusResp(404));
    for (let i = 0; i < 5; i++) expect((await fetchPlatform(URL_A)).status).toBe(404);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(circuitStateFor(URL_A)).toEqual({ failures: 0, openUntil: 0 });
  });

  it('不同 origin 的熔断状态互不影响', async () => {
    await trip(URL_A);
    await expect(fetchPlatform(URL_A)).rejects.toBeInstanceOf(PlatformCircuitOpenError);
    fetchMock.mockResolvedValue(okResp());
    expect((await fetchPlatform(URL_B)).status).toBe(200); // B 没失败过，照常发请求
    expect(circuitStateFor(URL_B)).toEqual({ failures: 0, openUntil: 0 });
  });

  it('默认超时取 PLATFORM_BREAKER.timeoutMs，并以 AbortSignal 传给 fetch', async () => {
    await fetchPlatform(URL_A);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.signal!.aborted).toBe(false);
  });
});

describe('fetchPlatform — 熔断', () => {
  it('连续 3 次网络失败后熔断：下一次直接抛 PlatformCircuitOpenError，不碰网络', async () => {
    await trip(URL_A);
    const calls = fetchMock.mock.calls.length;
    await expect(fetchPlatform(URL_A)).rejects.toBeInstanceOf(PlatformCircuitOpenError);
    expect(fetchMock).toHaveBeenCalledTimes(calls); // 没有多出一次真实请求
    const st = circuitStateFor(URL_A);
    expect(st.failures).toBe(PLATFORM_BREAKER.failureThreshold);
    expect(st.openUntil).toBeGreaterThan(Date.now());
  });

  it('熔断错误携带 origin 与剩余冷却时间，调用方可 instanceof 区分', async () => {
    await trip(URL_A);
    const err: any = await fetchPlatform(URL_A).catch((e) => e);
    expect(err).toBeInstanceOf(PlatformCircuitOpenError);
    expect(err.origin).toBe(ORIGIN);
    expect(err.retryInMs).toBeGreaterThan(0);
    expect(err.retryInMs).toBeLessThanOrEqual(PLATFORM_BREAKER.cooldownMs);
    expect(err.message).toContain(ORIGIN);
  });

  it('5xx 计入失败并熔断（平台半死比彻底挂更常见），且 Response 仍原样返回', async () => {
    fetchMock.mockResolvedValue(statusResp(503));
    for (let i = 0; i < PLATFORM_BREAKER.failureThreshold; i++) {
      expect((await fetchPlatform(URL_A)).status).toBe(503);
    }
    await expect(fetchPlatform(URL_A)).rejects.toBeInstanceOf(PlatformCircuitOpenError);
  });

  it('成功一次即复位：失败 2 次 → 成功 → 再失败 2 次也不会熔断', async () => {
    fetchMock.mockRejectedValue(netErr());
    await expect(fetchPlatform(URL_A)).rejects.toThrow('fetch failed');
    await expect(fetchPlatform(URL_A)).rejects.toThrow('fetch failed');
    expect(circuitStateFor(URL_A).failures).toBe(2);
    fetchMock.mockResolvedValue(okResp());
    await fetchPlatform(URL_A);
    expect(circuitStateFor(URL_A)).toEqual({ failures: 0, openUntil: 0 });
    fetchMock.mockRejectedValue(netErr());
    await expect(fetchPlatform(URL_A)).rejects.toThrow('fetch failed');
    await expect(fetchPlatform(URL_A)).rejects.toThrow('fetch failed');
    expect(circuitStateFor(URL_A).openUntil).toBe(0); // 未到阈值
  });

  it('只在「闭合→熔断」那一次打日志，熔断期间的拒绝不刷屏', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await trip(URL_A);
    for (let i = 0; i < 5; i++) await expect(fetchPlatform(URL_A)).rejects.toBeInstanceOf(PlatformCircuitOpenError);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('熔断');
  });

  it('冷却期过后半开：放一个请求过去试探；试探成功则彻底复位', async () => {
    PLATFORM_BREAKER.cooldownMs = 40;
    await trip(URL_A);
    await expect(fetchPlatform(URL_A)).rejects.toBeInstanceOf(PlatformCircuitOpenError);
    const calls = fetchMock.mock.calls.length;
    await sleep(60);
    fetchMock.mockResolvedValue(okResp());
    expect((await fetchPlatform(URL_A)).status).toBe(200); // 半开试探真的发出了请求
    expect(fetchMock).toHaveBeenCalledTimes(calls + 1);
    expect(circuitStateFor(URL_A)).toEqual({ failures: 0, openUntil: 0 });
  });

  it('半开试探失败：再熔断一个周期，并再打一次日志', async () => {
    PLATFORM_BREAKER.cooldownMs = 40;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await trip(URL_A);
    expect(warn).toHaveBeenCalledTimes(1);
    await sleep(60);
    await expect(fetchPlatform(URL_A)).rejects.toThrow('fetch failed'); // 试探失败
    expect(warn).toHaveBeenCalledTimes(2);
    const calls = fetchMock.mock.calls.length;
    await expect(fetchPlatform(URL_A)).rejects.toBeInstanceOf(PlatformCircuitOpenError); // 又熔断了
    expect(fetchMock).toHaveBeenCalledTimes(calls);
  });
});

describe('fetchPlatform — 超时', () => {
  it('挂起的请求在 timeoutMs 后被中止（不再等 undici 默认的 300s），并计入失败', async () => {
    fetchMock.mockImplementation(hang);
    const t0 = Date.now();
    const err: any = await fetchPlatform(URL_A, {}, 30).catch((e) => e);
    expect(err.name).toBe('TimeoutError');
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(circuitStateFor(URL_A).failures).toBe(1);
  });

  it('连续超时同样触发熔断', async () => {
    fetchMock.mockImplementation(hang);
    for (let i = 0; i < PLATFORM_BREAKER.failureThreshold; i++) {
      const err: any = await fetchPlatform(URL_A, {}, 20).catch((e) => e);
      expect(err.name).toBe('TimeoutError');
    }
    await expect(fetchPlatform(URL_A)).rejects.toBeInstanceOf(PlatformCircuitOpenError);
  });
});
