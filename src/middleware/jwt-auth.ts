/**
 * V7 — JWT 鉴权中间件
 *
 * 从 Authorization: Bearer *** 取 JWT，验证后注入 req.user
 * 可选：无 token 时不拦截（用于兼容旧 demo 模式）
 *
 * 修复 v2 报告 P0：把 req.user 类型补上，给出明确 useAuth 取数辅助
 */

import type { Request } from 'express';
import { verifyAccessToken, type JwtPayload } from '../auth/index.js';
import { isDevMode, timingSafeTokenEqual } from '../security/token-compare.js';

export interface AuthOptions {
  required?: boolean; // true = 必须 token，false = 可选
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: JwtPayload;
    }
  }
}

export interface AuthedRequest extends Request {
  user: JwtPayload;
}

/**
 * v2.0.7 安全加固：判断请求是否来自本地/内网（loopback 或 RFC1918 私有地址）。
 * admin-auto 无 token 放行仅限内网来源；公网来源必须携带有效凭证。
 */
let lastPublicWarn = 0; // 公网无凭证拒绝日志限频：每 60s 最多一条，防日志洪水
export function isTrustedLocalSource(req: Request): boolean {
  // 显式开启公网免登录（不推荐，仅向后兼容）；生产模式下一律无效
  const allowPublicAuto = process.env.ALLOW_PUBLIC_ADMIN_AUTO === '1' || process.env.ALLOW_PUBLIC_ADMIN_AUTO === 'true';
  if (allowPublicAuto && isDevMode()) return true;

  // v2.0.29 TRUSTED_LOCAL_MODE switch:
  //   all      (default) trust loopback + RFC1918 LAN
  //   loopback            trust 127.0.0.0/8 and ::1 only
  //   none                trust nobody (credentials always required)
  const mode = String(process.env.TRUSTED_LOCAL_MODE || 'all').trim().toLowerCase();
  const normalize = (addr: unknown): string => {
    let a = String(addr ?? '').trim();
    if (!a) return '';
    if (a.startsWith('[')) {
      a = a.replace(/^\[/, '').replace(/\](:\d+)?$/, ''); // [::1]:1234 -> ::1
    } else {
      // 仅剥 IPv4:port；裸 IPv6（如 ::1）不能按 :数字 处理，否则 ::1 会被切坏
      a = a.replace(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/, '$1');
    }
    a = a.replace(/^::ffff:/i, ''); // IPv4-mapped IPv6
    return a.toLowerCase();
  };
  const isLoopback = (addr: string): boolean =>
    addr === '::1' || addr === 'localhost' || addr.startsWith('127.');
  const isPrivate = (addr: string): boolean =>
    addr.startsWith('192.168.') || addr.startsWith('10.') || /^172\.(1[6-9]|2\d|3[01])\./.test(addr);
  const inScope = (addr: string): boolean => {
    if (!addr) return false;
    if (mode === 'none') return false;
    if (mode === 'loopback') return isLoopback(addr);
    if (mode === 'all') return isLoopback(addr) || isPrivate(addr);
    // Unknown value: fail-closed so a typo never silently opens the door.
    console.warn(`[Auth] TRUSTED_LOCAL_MODE invalid value=${mode}, treated as none (fail-closed)`);
    return false;
  };

  const socketAddr = normalize(req.socket?.remoteAddress);
  if (!socketAddr) return false; // fail-closed when the source cannot be determined

  // ════════════════════════════════════════════════════════════════════
  // 安全修复（P0 未授权访问）：反代场景下必须用 XFF「链尾」判定真实客户端。
  //
  // nginx 用 $proxy_add_x_forwarded_for 时，请求头是
  //   客户端自带的 XFF + ", " + 真实 $remote_addr
  // 原实现取 split(',')[0]（链首，完全由客户端控制），攻击者只要带上
  //   X-Forwarded-For: 127.0.0.1
  // 本函数就返回 true，从而在无任何凭证时拿到 roles:['admin']，读取任意用户会话。
  // 链首永远不可信；链尾才是最近一级受信代理追加的地址。
  // ════════════════════════════════════════════════════════════════════
  const trustProxy = req.app?.get?.('trust proxy');
  let clientAddr = socketAddr;
  if (trustProxy) {
    const rawXff = req.headers['x-forwarded-for'];
    const xffStr = Array.isArray(rawXff) ? rawXff.join(',') : String(rawXff ?? '');
    const hops = xffStr.split(',').map((h) => normalize(h)).filter(Boolean);
    if (hops.length > 0) {
      clientAddr = hops[hops.length - 1]; // 链尾：最近受信代理追加，客户端不可伪造
    } else {
      const expressIp = normalize((req as any).ip);
      if (expressIp) clientAddr = expressIp; // 无 XFF 时用 express 的 proxy-aware 解析
    }
  }

  // 真实客户端必须在受信范围内
  if (!inScope(clientAddr)) return false;
  // 纵深防御：socket 本身也必须在受信范围内，避免将来配置漂移把公网直连洗白
  if (!inScope(socketAddr)) return false;
  // 2026-12-11 安全审计：反向中继转发的请求（app-connect handleRelayRequest 注入 x-lingxi-relayed）
  // 在电脑端恒为 127.0.0.1 来源，但真实来源是 Hub 另一头的远程用户 —— 不是本机，不得享受本机信任。
  // 检查放在这里而不是 jwtAuth 调用点：misc.ts / /metrics / localOnly 等 5 处直接调用点全部自动覆盖。
  if (req.headers['x-lingxi-relayed']) return false;
  return true;
}

export function jwtAuth(options: AuthOptions = {}) {
  return (req: Request, res: any, next: any) => {
    const authHeader = (req.headers['authorization']) as string | undefined;
    const adminTokenHeader = (req.headers['x-admin-token']) as string | undefined;
    const adminToken = process.env.ADMIN_TOKEN;

    // v1.9.9: ADMIN_TOKEN 快速通道——无需注册登录，适合个人/单机使用
    if (adminToken) {
      // 显式携带 token（Bearer 或 x-admin-token）
      const providedToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : adminTokenHeader;
      if (timingSafeTokenEqual(providedToken, adminToken)) {
        (req as any).user = { sub: 'admin', numeric_id: 0, sid: 'admin-token', iat: 0, exp: 0, roles: ['admin'] };
        return next();
      }
    }

    // v2.0.5: 个人本地引擎兜底——未携带任何认证头时自动放行
    // 本地部署无需登录即可使用；v2.0.7 收紧：仅限本地/内网来源，公网来源不放行
    if (!authHeader && !adminTokenHeader) {
      // 中继转发的请求已在 isTrustedLocalSource 内排除（x-lingxi-relayed），不享受内网免登录
      if (isTrustedLocalSource(req)) {
        const platformAdmin = (globalThis as any).__platformAdminUser;
        if (platformAdmin) {
          // 平台模式：使用平台 admin 用户信息
          (req as any).user = {
            sub: String(platformAdmin.id),
            numeric_id: platformAdmin.id,
            sid: 'platform-admin',
            iat: 0, exp: 0,
            roles: ['admin'],
            username: platformAdmin.username,
            email: platformAdmin.email || '',
            points: platformAdmin.points,
            status: platformAdmin.status || 'active',
          };
        } else {
          // 本地回退模式
          (req as any).user = { sub: 'admin', numeric_id: 0, sid: 'admin-auto', iat: 0, exp: 0, roles: ['admin'] };
        }
        return next();
      }
      // 公网来源且无任何凭证：按是否必需处理（不再静默以 admin 放行）
      if (options.required) {
        const now = Date.now();
        if (now - lastPublicWarn > 60000) {
          lastPublicWarn = now;
          console.warn(`[Auth] 公网来源无凭证请求已拒绝: ${req.method} ${req.path} 来源=${req.socket?.remoteAddress || '未知'}（内网免登录仅限本机/内网；如需公网免登录请设 ALLOW_PUBLIC_ADMIN_AUTO=1，不推荐）`);
        }
        return res.status(401).json({ ok: false, error: { code: 'unauthorized', message: '未登录' } });
      }
      return next();
    }

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      if (options.required) return res.status(401).json({ ok: false, error: { code: 'unauthorized', message: '未登录' } });
      return next();
    }

    const token = authHeader.slice(7);
    const payload = verifyAccessToken(token);
    if (!payload) {
      if (options.required) return res.status(401).json({ ok: false, error: { code: 'token_invalid', message: 'token 无效或已过期' } });
      return next();
    }

    (req as any).user = payload;
    next();
  };
}

/**
 * 在 handler 内断言 req.user 存在（由 jwtAuth({required:true}) 守门时才有）
 */
export function requireUser(req: Request): JwtPayload {
  if (!req.user) {
    const err: any = new Error('user_required');
    err.statusCode = 401;
    throw err;
  }
  return req.user;
}
