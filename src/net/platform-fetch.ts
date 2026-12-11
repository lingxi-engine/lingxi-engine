/**
 * 云平台 / Mesh 平台 HTTP 调用统一出口：超时 + 熔断（2026-12-11）
 *
 * 背景：index.ts 里 7 处直接 `fetch(platformApiUrl + ...)` / `fetch(meshPlatformUrl + ...)`，
 * 既没超时也没熔断。平台一旦「挂了但不拒绝连接」（丢包 / 半死 / 防火墙 DROP），
 * Node 内置 fetch 要等 undici 默认的 300s headersTimeout 才报错。这期间：
 *   - 启动时（main 开头拉平台 admin 用户）整个引擎起不来，要干等 5 分钟才回退 admin-auto
 *   - /api/users/search、/api/user/profile 整个请求挂住，前端一直转圈
 *   - /api/auth/me（平台 JWT 分支）的 res.json 写在 async IIFE 末尾，
 *     所以登录后拉用户信息也会卡住——每次请求都重新等一遍
 *
 * 现在全部改走 fetchPlatform()：
 *   - 默认 3s 超时（AbortSignal.timeout），不再等 300s
 *   - 同一平台地址连续 3 次失败（网络错误 / 超时 / 5xx）后熔断 30s：
 *     期间直接抛 PlatformCircuitOpenError，不碰网络，调用方原有 catch 照常走本地回退
 *   - 成功一次即复位；冷却期过后下一次请求是「半开」试探，失败则再熔断一个周期
 *   - 只在「闭合→熔断」那一次打日志，熔断期间的拒绝不再刷屏
 *
 * 不做：重试。调用方都有自己的本地回退，重试只会把延迟翻倍。
 */

export interface CircuitState {
  /** 连续失败次数（成功一次归零） */
  failures: number;
  /** 熔断到期时间戳（ms），0 = 未熔断 */
  openUntil: number;
}

/**
 * 熔断 / 超时参数。模块级可变，仅为测试提供注入点；生产代码不要改。
 *   failureThreshold：连续失败几次后熔断
 *   cooldownMs：熔断多久后放一个请求过去试探（半开）
 *   timeoutMs：单次请求默认超时
 */
export const PLATFORM_BREAKER = {
  failureThreshold: 3,
  cooldownMs: 30_000,
  timeoutMs: 3_000,
};

/** 熔断打开时抛出；调用方可 instanceof 区分「平台挂了」和「平台返回了错误数据」 */
export class PlatformCircuitOpenError extends Error {
  constructor(readonly origin: string, readonly retryInMs: number) {
    super(`platform circuit open (${origin}), retry in ${Math.ceil(retryInMs / 1000)}s`);
    this.name = 'PlatformCircuitOpenError';
  }
}

/** 按 origin 分组，多个平台地址互不影响 */
const circuits = new Map<string, CircuitState>();

function originOf(url: string): string {
  try { return new URL(url).origin; } catch { return url; }
}

/** 查看某平台地址的熔断状态（只读快照，诊断 / 测试用） */
export function circuitStateFor(url: string): Readonly<CircuitState> {
  return { ...(circuits.get(originOf(url)) ?? { failures: 0, openUntil: 0 }) };
}

/** 清空所有熔断状态（测试用） */
export function resetCircuits(): void {
  circuits.clear();
}

function recordFailure(origin: string): void {
  const st = circuits.get(origin) ?? { failures: 0, openUntil: 0 };
  const wasOpen = st.openUntil > Date.now();
  st.failures += 1;
  if (st.failures >= PLATFORM_BREAKER.failureThreshold) {
    st.openUntil = Date.now() + PLATFORM_BREAKER.cooldownMs;
    if (!wasOpen) {
      console.warn(
        `[Platform] ${origin} 连续失败 ${st.failures} 次，熔断 ${PLATFORM_BREAKER.cooldownMs / 1000}s（期间直接走本地回退）`,
      );
    }
  }
  circuits.set(origin, st);
}

function recordSuccess(origin: string): void {
  circuits.set(origin, { failures: 0, openUntil: 0 });
}

/**
 * 带超时 + 熔断的平台请求。签名对齐 fetch(url, init)，多一个 timeoutMs。
 * - 熔断打开时抛 PlatformCircuitOpenError（不发网络请求）
 * - 网络错误 / 超时 / 5xx 计入失败；4xx 不计（平台活着，只是这次请求不对）
 * - 返回原始 Response，调用方自行 resp.json()
 */
export async function fetchPlatform(
  url: string,
  init: RequestInit = {},
  timeoutMs: number = PLATFORM_BREAKER.timeoutMs,
): Promise<Response> {
  const origin = originOf(url);
  const st = circuits.get(origin);
  if (st && st.openUntil > Date.now()) {
    throw new PlatformCircuitOpenError(origin, st.openUntil - Date.now());
  }

  let resp: Response;
  try {
    resp = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    recordFailure(origin);
    throw e;
  }

  if (resp.status >= 500) recordFailure(origin);
  else recordSuccess(origin);
  return resp;
}
