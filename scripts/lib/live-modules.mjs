/**
 * 公共工具：从入口 index.ts 出发求「生产活模块闭包」。
 *
 * 背景（2026-12-08）：既有的 API 契约守卫 / DB API 审计都只做文本扫描，
 * 不解析生产依赖图 —— 于是「实现躺在从未被 import 的死文件里」这类缺陷
 * 能长期躺在全绿测试里（backup.ts 就是典型）。
 *
 * 规则：
 *   - 只看生产文件（排除 tests/、__tests__/、*.test.ts）
 *   - 只跟随相对路径 import（含 `from '..'`、动态 import()、裸副作用 import '..'）
 *   - 第三方包（裸说明符）不追
 *   - 扩展名按 TS 源码解析（'.js' → '.ts'，兼容 ESM 写法）
 */
import fs from 'fs';
import path from 'path';

export const SKIP_DIRS = /node_modules|[\\/]dist[\\/]|[\\/]\.git[\\/]|coverage|[\\/]workspace[\\/]|_appcheck/;
export const TEST_FILE = /[\\/]tests?[\\/]|\.test\.tsx?$|__tests__/;

export function walk(dir, acc = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP_DIRS.test(p)) walk(p, acc); }
    else if (/\.(ts|tsx)$/.test(e.name) && !/\.d\.ts$/.test(e.name)) acc.push(p);
  }
  return acc;
}

export const makeRel = (root) => (f) => path.relative(root, f).replace(/\\/g, '/');

/**
 * @param {string} root 仓库根
 * @param {string} entryRel 入口（相对 root，如 'index.ts'）
 * @returns {{ live: Set<string>, prodSet: Set<string>, rel: (f:string)=>string }}
 */
export function computeLiveModules(root, entryRel = 'index.ts') {
  const rel = makeRel(root);
  const allFiles = walk(root);
  const prodFiles = allFiles.filter((f) => !TEST_FILE.test(f));
  const prodSet = new Set(prodFiles.map(rel));
  const entry = path.join(root, entryRel);

  const resolveSpec = (fromFile, spec) => {
    if (!spec.startsWith('.')) return null; // 第三方包：跳过
    const base = path.resolve(path.dirname(fromFile), spec.replace(/\.(js|mjs|cjs)$/, ''));
    for (const cand of [
      base + '.ts',
      base + '.tsx',
      path.join(base, 'index.ts'),
      path.join(base, 'index.tsx'),
      base,
    ]) {
      if (prodSet.has(rel(cand))) return cand;
    }
    return null;
  };

  const live = new Set([entry]);
  const queue = [entry];
  while (queue.length) {
    const f = queue.pop();
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    const specs = [
      ...[...text.matchAll(/from\s+['"](\.[^'"]+)['"]/g)].map((m) => m[1]),
      ...[...text.matchAll(/import\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g)].map((m) => m[1]),
      ...[...text.matchAll(/import\s+['"](\.[^'"]+)['"]/g)].map((m) => m[1]), // 裸副作用导入
    ];
    for (const spec of specs) {
      const t = resolveSpec(f, spec);
      if (t && !live.has(t)) { live.add(t); queue.push(t); }
    }
  }

  return { live, prodSet, rel };
}
