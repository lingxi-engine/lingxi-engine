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
 *
 * 2026-12-03 审查修复（P0-1）：
 *   登录/找回密码/发码等端点此前完全无限流，可无限撞库 + 验证码轰炸。
 *   - authRateLimit 默认开启 trustProxy（认证端点全是未登录请求，只能按 IP 计数，
 *     不开的话反代后所有人又共用一个桶，5 次/分会把全站用户锁死）
 *   - 新增 keyByBody：登录按「账号」再开一个桶，实现 IP 桶 + 账号桶双维度，
 *     避免公司/校园 NAT 后多人共用出口 IP 被误伤
 *   - 注意：内存桶仅对单实例有效；多实例部署需换 Redis 或按实例数放大额度
 *
 * 2026-12-05 审查修复（P0-NAT）：
 *   authRateLimit 从 5 次/分 放宽到 30 次/分（可配 AUTH_RATE_LIMIT_PER_MIN）。
 *   原因：认证端点全是未登录请求，只能按 IP 计数；而公司/校园/手机基站都是 NAT 出口，
 *   几十上百人共用一个公网 IP。5 次/分意味着「第 6 个人点登录就吃 429」，
 *   实际是把同出口的所有人一起锁死 —— 这是误伤，不是防护。
 *   真正的防撞库职责已由下面三个更严格的桶承担，不依赖这个兜底桶：
 *     - loginAccountRateLimit  单账号 5 次/分（换 IP 也绕不过，跨 login/login-by-id 累计）
 *     - loginIpRateLimit       登录 IP 20 次/分（挡单 IP 大规模扫号）
 *     - codeSendRateLimit      发码/找回 3 次/分，按邮箱/手机计数（挡邮件短信轰炸）
 *   30 次/分/IP/路径只兜底「单 IP 全路径扫描」，NAT 场景下 6 人同时登录也不再误伤。
 */
const TRUST_PROXY = process.env.TRUST_PROXY === 'true' || process.env.TRUST_PROXY === '1';

const buckets = new Map<string, { count: number; resetAt: number }>();
const MAX_BUCKETS = 50000; // 防内存被随机 key 撑爆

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
  /**
   * 额外按请求体字段计数（如 email / numeric_id），与 IP 桶取更严格者。
   * 用于登录类端点的「账号桶」：攻击者换 IP 也绕不过单账号频率限制。
   */
  keyByBody?: string[];
  /** 桶命名空间，避免同 key 不同端点策略互相串桶 */
  namespace?: string;
  /** 返回 true 则完全跳过限流 */
  skip?: (req: any) => boolean;
}

/** 直连对端是否属于本机/内网（只有这样的对端才可能是我们自己的 nginx / 反代） */
function isTrustedPeer(remote: string): boolean {
  if (!remote) return false;
  const ip = String(remote).replace(/^::ffff:/, '').toLowerCase();
  if (ip === '127.0.0.1' || ip === '::1' || ip === 'localhost') return true;
  if (ip.startsWith('10.') || ip.startsWith('192.168.')) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) return true;
  if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // IPv6 ULA
  return false;
}

/**
 * 2026-12-09 审查加固（XFF 伪造绕过）：
 *   authRateLimit / loginIpRateLimit / codeSendRateLimit 都硬编码了 trustProxy:true，
 *   而 clientIp 之前无条件取 X-Forwarded-For 首段。引擎若直接暴露在公网（没走 nginx），
 *   攻击者每次请求带一个随机 XFF 就能把 IP 桶打散 → IP 维度限流形同虚设；
 *   发码接口还能对「不同邮箱」无限轰炸（账号桶只保护单个目标）。
 *   现在：只有直连对端是本机/内网（真实反代场景），或显式 TRUST_PROXY=1 时才采信 XFF；
 *   公网直连时一律按真实对端 IP 计数，伪造头无效。
 */
function clientIp(req: any, trustProxy: boolean): string {
  // 只认 TCP 直连对端：index.ts 里 app.set('trust proxy', 1) 会让 req.ip 取 XFF，
  // 引擎直接暴露公网时 req.ip 同样可被伪造，所以判断与回退都基于 socket。
  const peer = String(req.socket?.remoteAddress || req.ip || 'unknown');
  if (trustProxy) {
    const trusted = TRUST_PROXY || isTrustedPeer(peer);
    const xff = req.headers?.['x-forwarded-for']?.split(',')[0]?.trim();
    if (trusted && xff) return xff;
  }
  return peer;
}

/**
 * 残留风险（需按部署形态决定，未擅自改语义以免线上误伤）：
 *   nginx 用 $proxy_add_x_forwarded_for 时，客户端伪造的 XFF 会排在真实 IP 左侧，
 *   这里取首段 → 攻击者每次换一个伪造值仍可打散 IP 桶。若你的部署是「单层 nginx」，
 *   建议 nginx 改用 `proxy_set_header X-Forwarded-For $remote_addr;`（覆盖而非追加），
 *   即可在不改动本文件的前提下彻底消除该绕过。
 */

/** 从 body 里提取账号标识并归一化（小写、去空格、截断），提取不到返回空串 */
function bodyIdentity(req: any, fields: string[]): string {
  const body = req.body;
  if (!body || typeof body !== 'object') return '';
  for (const f of fields) {
    const v = body[f];
    if (v === undefined || v === null || v === '') continue;
    return String(v).trim().toLowerCase().slice(0, 128);
  }
  return '';
}

export function rateLimit(opts: RateLimitOptions = { windowMs: 60000, max: 30 }) {
  const msg = opts.message || '请求过于频繁，请稍后再试';
  const ns = opts.namespace ? `${opts.namespace}:` : '';
  return (req: any, res: any, next: any) => {
    if (opts.skip && opts.skip(req)) return next();
    const trustProxy = opts.trustProxy === true || TRUST_PROXY;
    const ip = clientIp(req, trustProxy);

    let identity = '';
    if (opts.keyByUser) {
      const u = req.user || {};
      identity = String(u.sub || u.id || u.numeric_id || '');
    }
    // 用户维度独立额度；未登录或未解析身份则退回 IP
    const keys: string[] = [identity ? `${ns}u:${identity}:${req.path}` : `${ns}${ip}:${req.path}`];
    if (opts.keyByBody?.length) {
      const acct = bodyIdentity(req, opts.keyByBody);
      // 账号桶不带 path：同账号在 login / login-by-id 之间切换也累计
      if (acct) keys.push(`${ns}a:${acct}`);
    }

    const now = Date.now();
    let remaining = opts.max;
    for (const key of keys) {
      let bucket = buckets.get(key);
      if (!bucket || bucket.resetAt < now) {
        // 桶数量上限保护：满了先清一遍过期的，仍满则拒绝新增 key（宁可限流不可 OOM）
        if (buckets.size >= MAX_BUCKETS) {
          for (const [k, v] of buckets) { if (v.resetAt < now) buckets.delete(k); }
          if (buckets.size >= MAX_BUCKETS && !buckets.has(key)) {
            return res.status(429).json({ error: msg, retryAfter: 60 });
          }
        }
        bucket = { count: 0, resetAt: now + opts.windowMs };
        buckets.set(key, bucket);
      }
      bucket.count++;
      if (bucket.count > opts.max) {
        return res.status(429).json({ error: msg, retryAfter: Math.ceil((bucket.resetAt - now) / 1000) });
      }
      remaining = Math.min(remaining, opts.max - bucket.count);
    }
    // 概率清理过期条目（10% 概率每次请求）
    if (Math.random() < 0.1) {
      for (const [k, v] of buckets) {
        if (v.resetAt < now) buckets.delete(k);
      }
    }
    res.setHeader('X-RateLimit-Limit', String(opts.max));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, remaining)));
    next();
  };
}

/**
 * Auth 兜底桶：30 次/分钟/IP/路径（可配 AUTH_RATE_LIMIT_PER_MIN）。
 * 挂载在 app.use('/api/auth', authRateLimit)，覆盖所有 /api/auth/* 请求。
 *
 * ⚠️ 不要在各个 auth 路由上再重复挂这个中间件 —— 全局桶已经覆盖，
 * 重复挂载会出现两个不同 key（app.use 下 req.path 去前缀，路由级 req.path 是全路径），
 * 各自计数但额度语义混乱，加了新路由还容易漏挂。敏感端点请用下面专门的桶。
 */
export const authRateLimit = rateLimit({
  windowMs: 60000,
  max: Number(process.env.AUTH_RATE_LIMIT_PER_MIN || 30),
  trustProxy: true, namespace: 'auth',
  message: '认证请求过于频繁，请稍后再试',
});

/** 登录 IP 桶：20 次/分（NAT 后多人共用出口也不至于立刻误伤） */
export const loginIpRateLimit = rateLimit({
  windowMs: 60000, max: 20, trustProxy: true, namespace: 'login-ip',
  message: '当前网络登录尝试过多，请 1 分钟后再试',
});

/** 登录账号桶：5 次/分，跨 login / login-by-id 累计（换 IP 也绕不过） */
export const loginAccountRateLimit = rateLimit({
  windowMs: 60000, max: 5, trustProxy: true, namespace: 'login-acct',
  keyByBody: ['email', 'numeric_id'],
  message: '该账号登录尝试过多，请 1 分钟后再试或找回密码',
});

/**
 * 发码/找回密码：3 次/分，按 email/phone 账号桶 + IP 桶双维度（防邮件/短信轰炸，也是烧钱接口）。
 * 2026-12-05：send-code 端点也从 authRateLimit 改挂这里 —— 发码是烧钱接口，
 * 原来按 IP 5 次/分既挡不住「换 IP 轰炸同一邮箱」，又会在 NAT 下误伤，
 * 改成按邮箱 3 次/分后才是真正有效的防护。
 */
export const codeSendRateLimit = rateLimit({
  windowMs: 60000, max: 3, trustProxy: true, namespace: 'code',
  keyByBody: ['email', 'phone'],
  message: '验证码发送过于频繁，请稍后再试',
});

/** 通用 API 限流：按用户 240 次/分钟（未登录按 IP），见 index.ts 挂载处说明 */
export const apiRateLimit = rateLimit({
  windowMs: 60000,
  max: Number(process.env.API_RATE_LIMIT_PER_MIN || 240),
  trustProxy: true,
  keyByUser: true,
  skip: (req: any) => /^\/(auth|health|features)(\/|$)/.test(String(req.path || '')),
});
