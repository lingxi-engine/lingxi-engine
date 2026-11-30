/**
 * 简单内存限流中间件
 * 按 key（用户 / IP + 路径）分组，窗口内限制最大请求数
 *
 * 2026-11-30 公开部署适配（单实例几千~几万用户）：
 *   旧实现按 `${ip}:${path}` 计数，而线上所有请求都经 nginx 反代 → ip 恒为 127.0.0.1，
 *   全站用户共用一个桶，30 次/分钟瞬间打满 → 用户点几下就 429「请求过于频繁」。
 *   现在支持：
 *     - trustProxy: 信任 X-Forwarded-For（nginx 会设置真实客户端 IP）
 *     - keyByUser:  已登录（req.user 有 sub/numeric_id）按用户计数，每人独立额度
 *     - skip:       跳过某些路径（如 /auth、/health，它们有各自的更严格限流）
 */
const TRUST_PROXY = process.env.TRUST_PROXY === 'true' || process.env.TRUST_PROXY === '1';

const buckets = new Map<string, { count: number; resetAt: number }>();

// 确定性清理：每 60 秒清除过期桶（公开部署下单机桶数可能上万，及时回收内存）
setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of buckets) {
    if (now < bucket.resetAt) continue;
    buckets.delete(key);
  }
}, 60000).unref?.();

export interface RateLimitOptions {
  windowMs: number;
  max: number;
  message?: string;
  /** 信任 X-Forwarded-For（nginx 反代场景必须开启，否则所有人共用 127.0.0.1） */
  trustProxy?: boolean;
  /** 已登录用户按用户 ID 计数，未登录才按 IP */
  keyByUser?: boolean;
  /** 返回 true 则完全跳过限流 */
  skip?: (req: any) => boolean;
}

export function rateLimit(opts: RateLimitOptions = { windowMs: 60000, max: 30 }) {
  const msg = opts.message || '请求过于频繁，请稍后再试';
  return (req: any, res: any, next: any) => {
    if (opts.skip && opts.skip(req)) return next();
    const trustProxy = opts.trustProxy === true || TRUST_PROXY;
    const ip = (trustProxy ? req.headers['x-forwarded-for']?.split(',')[0]?.trim() : null)
      || req.ip || req.socket?.remoteAddress || 'unknown';

    let identity = '';
    if (opts.keyByUser) {
      const u = req.user || {};
      identity = String(u.sub || u.id || u.numeric_id || '');
    }
    // 用户维度独立额度；未登录或未解析身份则退回 IP
    const key = identity ? `u:${identity}:${req.path}` : `${ip}:${req.path}`;

    const now = Date.now();
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt < now) {
      bucket = { count: 0, resetAt: now + opts.windowMs };
      buckets.set(key, bucket);
    }
    // 概率清理过期条目（10% 概率每次请求）
    if (Math.random() < 0.1) {
      for (const [k, v] of buckets) {
        if (v.resetAt < now) buckets.delete(k);
      }
    }
    bucket.count++;
    if (bucket.count > opts.max) {
      return res.status(429).json({ error: msg, retryAfter: Math.ceil((bucket.resetAt - now) / 1000) });
    }
    res.setHeader('X-RateLimit-Limit', String(opts.max));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, opts.max - bucket.count)));
    next();
  };
}

/** Auth 端点严格限流：5 次/分钟（防撞库/注册刷号） */
export const authRateLimit = rateLimit({ windowMs: 60000, max: 5, message: '认证请求过于频繁，请 1 分钟后再试' });

/** 通用 API 限流：按用户 240 次/分钟（未登录按 IP），见 index.ts 挂载处说明 */
export const apiRateLimit = rateLimit({
  windowMs: 60000,
  max: Number(process.env.API_RATE_LIMIT_PER_MIN || 240),
  trustProxy: true,
  keyByUser: true,
  skip: (req: any) => /^\/(auth|health|features)(\/|$)/.test(String(req.path || '')),
});
