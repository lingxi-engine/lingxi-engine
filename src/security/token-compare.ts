import { timingSafeEqual } from 'crypto';

/**
 * 恒定时间比较 token。
 *
 * - 非字符串 / 空值一律 false（空值不算秘密，但绝不能「空 === 空」放行 ——
 *   2026-12-08 修复：platform-server 全局网关曾因 `'' === ''` 被无 token 请求绕过）。
 * - 长度不等直接返回 false（长度本身不是秘密，避免 timingSafeEqual 抛 RangeError）。
 */
export function timingSafeTokenEqual(provided: unknown, expected: unknown): boolean {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/**
 * 是否处于开发模式。NODE_ENV=production 时一律视为 false，
 * 避免「线上误开 ALLOW_PUBLIC_ADMIN_AUTO 之类」的开关因为残留的 DEV_MODE=true 而真的生效。
 */
export function isDevMode(): boolean {
  if (process.env.NODE_ENV === 'production') return false;
  if (process.env.DEV_MODE === 'false') return false;
  return true;
}
