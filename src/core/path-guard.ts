/**
 * 路径越界统一校验（2026-12-03 审查修复 P0-2）
 *
 * 为什么单独抽出来：
 *   src/tools/builtin.ts 的 safePath 用 `resolved.startsWith(base)` 判断越界，
 *   base = C:\data\ws 时，C:\data\ws-evil\x 前缀同样匹配 → 兄弟目录直接逃逸；
 *   且 `..` 虽被 resolve 消除，目录符号链接（mklink /D）仍能指向工作区外。
 *   src/core/sandbox.ts 早已用「分隔符边界 + realpath」写法，两处各写一遍 → 修 A 忘 B。
 *   现在只保留这一份实现，其它模块调用即可。
 */
import { realpathSync } from 'fs';
import { resolve, sep, isAbsolute, win32 as winPath, posix as posixPath } from 'path';

/** 沙箱关闭时仍然禁止访问的敏感位置（小写、正斜杠、子串匹配） */
const BLOCKED_WHEN_SANDBOX_OFF = [
  'c:/windows/', 'c:/windows/system32',
  '/etc/shadow', '/etc/passwd', '/proc/kcore', '/sys/firmware',
  // 审查补充：凭据与密钥目录，避免 Agent 误读/误传
  '/.ssh/', '/.gnupg/', '/.aws/credentials', '/.kube/config',
  '/appdata/roaming/microsoft/credentials',
  '/appdata/local/google/chrome/user data/default/login data',
  '/.env', '/.dbkey', '/id_rsa', '/id_ed25519',
];

/**
 * 跨平台绝对路径判定。
 * 为什么不能只用 path.isAbsolute：在 Linux 上 isAbsolute('C:\Windows\x') === false，
 * 而安全判断（敏感路径拦截）必须对「Windows 风格路径」也生效 —— 否则同一段
 * 测试在 Windows 绿、在 CI(Linux) 红（2026-12-23 修）。
 */
function isAbsoluteAnyOS(p: string): boolean {
  return isAbsolute(p) || winPath.isAbsolute(p) || posixPath.isAbsolute(p);
}

/** base 自身或以 base + 分隔符开头，才算在目录内（挡住 ws-evil 这类兄弟目录） */
export function isInsideBase(resolvedPath: string, base: string): boolean {
  if (!base) return false;
  const normBase = resolve(base);
  const normPath = resolve(resolvedPath);
  if (normPath === normBase) return true;
  const withSep = normBase.endsWith(sep) ? normBase : normBase + sep;
  return normPath.startsWith(withSep);
}

/**
 * realpath 复核：resolve 只消除 `..`，不能识别符号链接 / junction。
 * 目标不存在时（新建文件场景）退回到最近的已存在父目录做校验。
 */
export function realpathInsideBase(target: string, base: string): boolean {
  let realTarget = target;
  let realBase = base;
  try { realBase = realpathSync.native(base); } catch { /* base 不存在则按原样 */ }
  try {
    realTarget = realpathSync.native(target);
  } catch {
    // 文件不存在：向上找已存在的祖先目录，防止「父目录是指向外部的链接」
    let cursor = target;
    for (let i = 0; i < 32; i++) {
      const parent = resolve(cursor, '..');
      if (parent === cursor) break;
      cursor = parent;
      try {
        realTarget = resolve(realpathSync.native(cursor), target.slice(cursor.length + 1));
        break;
      } catch { /* 继续向上 */ }
    }
  }
  return isInsideBase(realTarget, realBase);
}

export interface GuardToolPathOptions {
  /** 工作区（含会话子目录）根 */
  base: string;
  /** 工作区沙箱是否开启 */
  sandboxEnabled: boolean;
  /** 会话子目录隔离中：即使沙箱关闭，绝对路径也必须留在 base 内 */
  sessionIsolated?: boolean;
}

/**
 * 工具层文件路径统一入口。
 * - 沙箱开启：必须落在 base 内（含 realpath 复核）
 * - 沙箱关闭 + 会话隔离：同样限制在 base 内
 * - 沙箱关闭：相对路径解析到 base；绝对路径放行，但拦截系统目录与凭据文件
 */
export function guardToolPath(inputPath: string, opts: GuardToolPathOptions): string {
  const base = opts.base;
  const raw = String(inputPath ?? '');
  if (!raw) throw new Error('路径不能为空');

  if (opts.sandboxEnabled || (opts.sessionIsolated && isAbsoluteAnyOS(raw))) {
    const resolved = resolve(base, raw);
    if (!isInsideBase(resolved, base)) {
      throw new Error(opts.sandboxEnabled
        ? `安全沙箱已开启：禁止访问工作区外部。当前 workspace: ${base}。如需访问其他目录，请切换到个人模式。`
        : `安全限制：会话沙箱内禁止访问外部目录 (${base})`);
    }
    if (!realpathInsideBase(resolved, base)) {
      throw new Error(`安全限制：目标通过符号链接指向工作区外部，已拒绝 (${base})`);
    }
    return resolved;
  }

  if (!opts.sandboxEnabled) {
    if (!isAbsoluteAnyOS(raw)) return resolve(base, raw);
    const normalized = raw.replace(/\\/g, '/').toLowerCase();
    for (const b of BLOCKED_WHEN_SANDBOX_OFF) {
      if (normalized.includes(b)) throw new Error(`安全限制：禁止访问敏感位置 (${b})`);
    }
    return raw;
  }

  return resolve(base, raw);
}
