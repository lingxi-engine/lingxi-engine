/**
 * 语法守卫：所有 .ts 源文件（生产代码 + 测试文件）必须能被 esbuild 解析。
 *
 * 背景（2026-12-05 真实事故，两次）：
 *   1) index.ts 里两处 SQL 字符串写成 'UPDATE ... display_name = ''访客'' ...'，
 *      把 SQL 的「双单引号转义」搬进了 JS —— JS 不认这种写法，tsc 直接报 TS1005，
 *      `tsx index.ts` 起不来。而 route-mount-contracts.test.ts 那类「读文件做文本扫描」
 *      的守卫对语法错误完全无感，于是它在全绿的测试里躺了很久。
 *   2) 同一天改 route-mount-contracts.test.ts 时把 `, () => {` 弄丢了 → 该文件导入失败，
 *      但 vitest 只是把它算作 1 个 failed suite，其余 745 个测试照样全绿，
 *      **那个文件里的 7 条守卫等于静默失效**。所以测试文件本身也必须受语法检查。
 *
 * 这条守卫用 esbuild（= tsx / vitest 实际使用的解析器）逐文件解析，
 * 任何语法错误都会在 CI 里立刻变红。
 *
 * 注意：这里只查语法，不查类型。类型错误（例：catch 块引用 try 内声明的变量）
 * 由 `npm run typecheck` 负责，两者互补（`npm run verify` 会串起来跑）。
 */
import { describe, it, expect } from 'vitest';
import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
/** 跳过的是「非源码」目录；注意**不能**跳过 tests —— 测试文件语法坏了等于守卫静默失效 */
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'coverage',
  '.tmp', '.next', '.cache', 'workspace', 'bench',
]);

function collect(dir: string, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      collect(full, out);
      continue;
    }
    if (/\.(ts|mts|cts|tsx)$/.test(e.name) && !/\.d\.ts$/.test(e.name)) out.push(full);
  }
  return out;
}

function rel(f: string): string {
  return path.relative(ROOT, f).replace(/\\/g, '/');
}

function parseErrors(file: string): string[] {
  const code = fs.readFileSync(file, 'utf8');
  try {
    esbuild.transformSync(code, {
      loader: file.endsWith('.tsx') ? 'tsx' : 'ts',
      sourcefile: rel(file),
      minify: false,
      sourcemap: false,
    });
    return [];
  } catch (e: any) {
    const errs = e?.errors ?? [];
    if (errs.length) {
      return errs.map((x: any) => {
        const loc = x.location ? `${x.location.line}:${x.location.column}` : '?';
        return `${rel(file)}:${loc}: ${x.text}`;
      });
    }
    return [`${rel(file)}: ${e?.message ?? String(e)}`];
  }
}

const FIX_HINT =
  `修复提示：JS 单引号字符串里表示单引号要用 \\' 或改用反引号；` +
  `SQL 的 ''x'' 双单引号写法在 JS 里是语法错误。`;

describe('源码语法守卫（esbuild 解析）', () => {
  it('入口 index.ts 必须能被 esbuild 解析（否则 tsx index.ts 直接起不来）', () => {
    const entry = path.join(ROOT, 'index.ts');
    expect(fs.existsSync(entry), '找不到入口文件 index.ts').toBe(true);
    const errs = parseErrors(entry);
    expect(errs, `index.ts 存在语法错误，服务无法启动：\n  ${errs.join('\n  ')}\n${FIX_HINT}`).toEqual([]);
  });

  it('src/ 下所有生产源文件必须能被 esbuild 解析', () => {
    const srcDir = path.join(ROOT, 'src');
    expect(fs.existsSync(srcDir), '找不到 src/ 目录').toBe(true);
    const files = collect(srcDir).filter((f) => !/[\\/]tests?[\\/]/.test(rel(f)));
    expect(files.length, 'src/ 下没有扫描到任何生产 .ts 源文件（扫描逻辑可能坏了）').toBeGreaterThan(5);

    const all: string[] = [];
    for (const f of files) all.push(...parseErrors(f));
    expect(all, `以下生产源文件存在语法错误：\n  ${all.join('\n  ')}\n${FIX_HINT}`).toEqual([]);
  });

  it('src/tests/ 下所有测试文件必须能被 esbuild 解析（否则守卫会静默失效）', () => {
    const testDir = path.join(ROOT, 'src', 'tests');
    expect(fs.existsSync(testDir), '找不到 src/tests 目录').toBe(true);
    const files = collect(testDir);
    expect(files.length, 'src/tests 下没扫到测试文件（扫描逻辑可能坏了）').toBeGreaterThan(5);

    const all: string[] = [];
    for (const f of files) all.push(...parseErrors(f));
    expect(
      all,
      `以下测试文件存在语法错误（该文件里的守卫会静默失效，vitest 只会报 1 个 failed suite）：\n` +
        `  ${all.join('\n  ')}\n${FIX_HINT}`,
    ).toEqual([]);
  });

  it('语法守卫自身有效：故意写错语法必须被抓到（防守卫失效）', () => {
    const broken = "const s = 'a''b';"; // SQL 式转义，JS 语法错误
    let caught = false;
    try {
      esbuild.transformSync(broken, { loader: 'ts', sourcefile: 'broken.ts' });
    } catch {
      caught = true;
    }
    expect(caught, 'esbuild 没有拒绝明显错误的语法，语法守卫形同虚设').toBe(true);
  });
});
