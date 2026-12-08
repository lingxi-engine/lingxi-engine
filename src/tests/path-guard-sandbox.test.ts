/**
 * 路径沙箱回归测试（2026-12-09）
 *
 * 钉死 2026-12-03 审查 P0-2 的修复 —— src/core/path-guard.ts 此前**零测试覆盖**：
 *   旧实现 `resolved.startsWith(base)`：base = C:\data\ws 时，
 *   C:\data\ws-evil\x 同样匹配前缀 → 兄弟目录直接逃出沙箱；
 *   且 resolve 只消除 `..`，识别不了目录符号链接 / junction。
 *
 * 覆盖矩阵：
 *   1) isInsideBase：分隔符边界（兄弟目录、.. 穿越、绝对路径）
 *   2) realpathInsideBase：junction / 符号链接指向外部
 *   3) guardToolPath 沙箱开启：相对/绝对/兄弟目录/.. / 不存在的新文件 / 链接逃逸
 *   4) guardToolPath 沙箱关闭：敏感位置黑名单（.ssh / .env / Windows 系统目录）
 *   5) 会话隔离（sessionIsolated）：沙箱关闭时绝对路径仍必须留在 base 内
 *   6) 源码契约：builtin.ts / misc.ts 必须复用 path-guard，不得再出现前缀判断
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, realpathSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { readFileSync } from 'fs';
import { isInsideBase, realpathInsideBase, guardToolPath } from '../core/path-guard.js';

// ⚠️ 必须在模块顶层同步建好临时目录与链接：`it.skipIf(cond)` 在**收集期**求值，
//    写在 beforeAll 里的话条件恒为 false，链接用例会被静默跳过（2026-12-09 踩过）。
const raw = mkdtempSync(join(tmpdir(), 'lingxi-pg-'));
// Windows 下 mkdtemp 可能给 8.3 短名，统一成真实路径，避免 realpath 比较出现假阴性
const root = realpathSync.native(raw);
const base = join(root, 'ws');              // 沙箱工作区
const sibling = join(root, 'ws-evil');      // 兄弟目录 —— P0-2 的绕过载体
const outside = join(root, 'outside');      // 外部目录
let dirLinkOk = false;
let fileLinkOk = false;

mkdirSync(base, { recursive: true });
mkdirSync(sibling, { recursive: true });
mkdirSync(outside, { recursive: true });
writeFileSync(join(base, 'inside.txt'), 'ok', 'utf8');
writeFileSync(join(sibling, 'evil.txt'), 'evil', 'utf8');
writeFileSync(join(outside, 'secret.txt'), 'secret', 'utf8');
writeFileSync(join(outside, 'inner.txt'), 'inner', 'utf8');

// 目录链接：<base>/escape → <outside>（Windows 用 junction，无需管理员权限）
try {
  symlinkSync(outside, join(base, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  dirLinkOk = true;
} catch { dirLinkOk = false; }

// 文件链接：<base>/link.txt → <outside>/secret.txt（Windows 需要管理员/开发者模式）
try {
  symlinkSync(join(outside, 'secret.txt'), join(base, 'link.txt'), 'file');
  fileLinkOk = true;
} catch { fileLinkOk = false; }

afterAll(() => {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('测试前置自检（防止 skipIf 静默跳过）', () => {
  it('临时工作区与三类目录都已建好', () => {
    expect(base.length).toBeGreaterThan(0);
    expect(sibling.startsWith(base)).toBe(true); // 仅验证命名关系：ws-evil 以 ws 为前缀
  });

  it('目录链接必须创建成功（junction/dir symlink 不需要特权）', () => {
    // 若这里失败，说明链接用例被 skipIf 静默跳过了，P0-2 的核心断言等于没跑
    expect(dirLinkOk).toBe(true);
  });

  it('文件符号链接创建成功（本机具备权限时）', () => {
    if (!fileLinkOk) {
      console.warn('[path-guard] 文件符号链接不可用（Windows 需管理员/开发者模式），相关用例跳过');
    }
    expect(typeof fileLinkOk).toBe('boolean');
  });
});
describe('isInsideBase：分隔符边界', () => {
  it('base 自身与子路径算在内', () => {
    expect(isInsideBase(base, base)).toBe(true);
    expect(isInsideBase(join(base, 'a.txt'), base)).toBe(true);
    expect(isInsideBase(join(base, 'sub', 'deep', 'a.txt'), base)).toBe(true);
  });

  it('P0-2 核心：兄弟目录 ws-evil 不算在内（前缀相同但无分隔符边界）', () => {
    expect(isInsideBase(sibling, base)).toBe(false);
    expect(isInsideBase(join(sibling, 'evil.txt'), base)).toBe(false);
  });

  it('.. 穿越与外部绝对路径不算在内', () => {
    expect(isInsideBase(resolve(base, '..', 'outside', 'secret.txt'), base)).toBe(false);
    expect(isInsideBase(join(outside, 'secret.txt'), base)).toBe(false);
  });

  it('base 为空时一律拒绝（防止配置缺失时全放开）', () => {
    expect(isInsideBase(join(base, 'a.txt'), '')).toBe(false);
  });
});

describe('realpathInsideBase：链接逃逸', () => {
  it('普通内部文件通过', () => {
    expect(realpathInsideBase(join(base, 'inside.txt'), base)).toBe(true);
  });

  it.skipIf(!dirLinkOk)('目录 junction 指向外部 → 拒绝（文件已存在）', () => {
    expect(realpathInsideBase(join(base, 'escape', 'inner.txt'), base)).toBe(false);
  });

  it.skipIf(!dirLinkOk)('目录 junction 指向外部 → 拒绝（文件尚不存在，走祖先回溯）', () => {
    expect(realpathInsideBase(join(base, 'escape', 'not-created-yet.txt'), base)).toBe(false);
  });

  it.skipIf(!fileLinkOk)('文件符号链接指向外部 → 拒绝', () => {
    expect(realpathInsideBase(join(base, 'link.txt'), base)).toBe(false);
  });

  it('base 内尚未创建的新文件允许（写文件场景）', () => {
    expect(realpathInsideBase(join(base, 'new-dir', 'new.txt'), base)).toBe(true);
  });
});

describe('guardToolPath：沙箱开启', () => {

  it('相对路径解析到 base 内并返回绝对路径', () => {
    const p = guardToolPath('inside.txt', { base, sandboxEnabled: true });
    expect(p).toBe(join(base, 'inside.txt'));
  });

  it('base 内的绝对路径放行', () => {
    expect(guardToolPath(join(base, 'inside.txt'), { base, sandboxEnabled: true })).toBe(join(base, 'inside.txt'));
  });

  it('P0-2 核心：兄弟目录绝对路径必须抛错', () => {
    expect(() => guardToolPath(join(sibling, 'evil.txt'), { base, sandboxEnabled: true })).toThrow();
    expect(() => guardToolPath(sibling, { base, sandboxEnabled: true })).toThrow();
  });

  it('.. 穿越必须抛错', () => {
    expect(() => guardToolPath('../outside/secret.txt', { base, sandboxEnabled: true })).toThrow();
    expect(() => guardToolPath('sub/../../outside/secret.txt', { base, sandboxEnabled: true })).toThrow();
  });

  it('外部绝对路径必须抛错', () => {
    expect(() => guardToolPath(join(outside, 'secret.txt'), { base, sandboxEnabled: true })).toThrow();
  });

  it('空路径必须抛错', () => {
    expect(() => guardToolPath('', { base, sandboxEnabled: true })).toThrow();
  });

  it.skipIf(!dirLinkOk)('通过 junction 读外部文件必须抛错', () => {
    expect(() => guardToolPath('escape/inner.txt', { base, sandboxEnabled: true })).toThrow(/符号链接|外部/);
    expect(() => guardToolPath(join(base, 'escape', 'inner.txt'), { base, sandboxEnabled: true })).toThrow();
  });

  it.skipIf(!fileLinkOk)('通过文件符号链接读外部文件必须抛错', () => {
    expect(() => guardToolPath('link.txt', { base, sandboxEnabled: true })).toThrow();
  });
});

describe('guardToolPath：沙箱关闭', () => {
  it('相对路径仍解析到 base', () => {
    expect(guardToolPath('notes/a.txt', { base, sandboxEnabled: false })).toBe(join(base, 'notes', 'a.txt'));
  });

  it('普通绝对路径放行（个人本机模式）', () => {
    const p = join(outside, 'secret.txt');
    expect(guardToolPath(p, { base, sandboxEnabled: false })).toBe(p);
  });

  it('凭据类敏感路径即使沙箱关闭也拒绝', () => {
    const cases = [
      join(root, '.ssh', 'id_rsa'),
      join(root, 'proj', '.env'),
      join(root, '.aws', 'credentials'),
      join(root, '.kube', 'config'),
    ];
    for (const p of cases) {
      expect(() => guardToolPath(p, { base, sandboxEnabled: false }), p).toThrow(/敏感位置/);
    }
  });

  it.skipIf(process.platform !== 'win32')('Windows 系统目录拒绝', () => {
    expect(() => guardToolPath('C:\\Windows\\System32\\cmd.exe', { base, sandboxEnabled: false })).toThrow(/敏感位置/);
  });

  it('Windows 风格敏感路径（反斜杠）在任意平台都被识别', () => {
    expect(() => guardToolPath('C:\\Users\\bob\\.ssh\\id_rsa', { base, sandboxEnabled: false })).toThrow(/敏感位置/);
  });
});

describe('guardToolPath：会话隔离（sessionIsolated）', () => {
  it('沙箱关闭 + 会话隔离：外部绝对路径仍拒绝', () => {
    expect(() => guardToolPath(join(outside, 'secret.txt'), { base, sandboxEnabled: false, sessionIsolated: true })).toThrow();
  });

  it('沙箱关闭 + 会话隔离：相对路径照常解析到 base', () => {
    expect(guardToolPath('a.txt', { base, sandboxEnabled: false, sessionIsolated: true })).toBe(join(base, 'a.txt'));
  });
});

describe('源码契约：路径校验只有一份实现', () => {
  const ROOT = join(__dirname, '..', '..');
  const builtin = readFileSync(join(ROOT, 'src', 'tools', 'builtin.ts'), 'utf8');
  const misc = readFileSync(join(ROOT, 'src', 'routes', 'misc.ts'), 'utf8');

  it('builtin.ts 必须复用 path-guard', () => {
    expect(builtin).toMatch(/from '\.\.\/core\/path-guard\.js'/);
    expect(builtin).toMatch(/guardToolPath\(/);
  });

  it('builtin.ts 不得再出现 startsWith 前缀判断（否则 P0-2 复发）', () => {
    expect(builtin).not.toMatch(/startsWith\(\s*base\s*\)/);
    expect(builtin).not.toMatch(/resolved\.startsWith\(/);
    expect(builtin).not.toMatch(/absPath\.startsWith\(/);
  });

  it('misc.ts（HTTP 文件预览）必须复用 path-guard 的边界 + realpath 校验', () => {
    expect(misc).toMatch(/from '\.\.\/core\/path-guard\.js'/);
    expect(misc).toMatch(/isInsideBase\(/);
    expect(misc).toMatch(/realpathInsideBase\(/);
  });
});
