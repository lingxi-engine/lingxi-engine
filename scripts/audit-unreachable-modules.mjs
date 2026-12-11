#!/usr/bin/env node
/**
 * scripts/audit-unreachable-modules.mjs
 *
 * 从生产入口出发解析 import 图，找出 src/ 下没有任何生产入口能到达的 TS 模块，
 * 再对照登记册 docs/UNWIRED-MODULES.md 把「故意保留」和「没人管」分开。
 *
 * 现有守卫（api-contract-scan / dead-file-impact / check-junk）全是文本扫描，
 * 这个脚本回答的是另一个问题：「这个文件到底有没有被接线？没接线的话，有人知道吗？」
 *
 * 分类：
 *   live        生产入口可达                                   → 正常
 *   registered  生产不可达，但登记册在册（故意保留 / 待接线）    → 提示，不算缺陷
 *   unregistered 生产不可达，登记册也没有                       → 缺陷，--fail 时 exit 1
 *
 * 用法：
 *   node scripts/audit-unreachable-modules.mjs          # 只报告，exit 0
 *   node scripts/audit-unreachable-modules.mjs --fail   # 存在未登记的不可达模块时 exit 1
 *   node scripts/audit-unreachable-modules.mjs --json   # 机器可读
 *
 * 零依赖。入口清单来自 ./entry-points.mjs（与 api-contract-scan 共用）。
 * 盲点：非字面量的 import(x) / require(x) 无法静态解析，会单独列出来。
 */
import fs from 'node:fs';
import path from 'node:path';
import { ENTRY_POINTS } from './entry-points.mjs';

const toPosix = p => p.split(path.sep).join('/');
const isTs = f => /\.(ts|mts|cts)$/.test(f) && !f.endsWith('.d.ts');
const REGISTRY = 'docs/UNWIRED-MODULES.md';

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p, out); }
    else out.push(toPosix(p));
  }
  return out;
}

// ── 入口 ──────────────────────────────────────────────────────────────────────
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const prodEntries = new Set(ENTRY_POINTS);
for (const b of Object.values(pkg.bin || {})) prodEntries.add(toPosix(b).replace(/^(\.\/)+/, '')); // './src/x.ts' -> 'src/x.ts'，与 walk() 产出对齐
// scripts/ 里 import 了 src/ 的脚本是独立运行的生产入口（CI / 发布 / 运维脚本）
const SCRIPT_SRC_RE = /(?:from|import\(|require\()\s*['"](?:\.\.\/)+src\//; // 允许 ../ 或 ../../（scripts/regression/ 等子目录）
for (const f of walk('scripts')) {
  if (/\.(mjs|cjs|ts|mts|cts)$/.test(f) && SCRIPT_SRC_RE.test(fs.readFileSync(f, 'utf8'))) prodEntries.add(f);
}
const testEntries = [...new Set([
  ...walk('tests'), ...walk('src'),
])].filter(f => isTs(f) && (f.startsWith('tests/') || f.startsWith('src/tests/') || f.includes('/__tests__/')));

// ── 登记册 ────────────────────────────────────────────────────────────────────
// 只读第一张表（表头「| 模块 | 行数 | …」），取首列反引号里的路径
function loadRegistry() {
  if (!fs.existsSync(REGISTRY)) return { registered: new Set(), rows: 0, missing: true };
  const lines = fs.readFileSync(REGISTRY, 'utf8').split(/\r?\n/);
  const start = lines.findIndex(l => /^\|\s*模块\s*\|/.test(l));
  if (start < 0) return { registered: new Set(), rows: 0, missing: true };
  const registered = new Set();
  let i = start + 2; // 跳过表头与分隔行
  for (; i < lines.length && /^\|/.test(lines[i]); i++) {
    const m = lines[i].match(/^\|\s*`([^`]+)`/);
    if (m) registered.add(m[1]);
  }
  return { registered, rows: registered.size, missing: false };
}
const registry = loadRegistry();

// ── import 解析 ────────────────────────────────────────────────────────────────
const blindSpots = [];   // 非字面量动态 import
const broken = [];       // 指向不存在文件的相对 import
function resolve(fromFile, spec) {
  if (!spec.startsWith('.')) return null;                 // 裸包名，不在审计范围
  const base = path.posix.join(path.posix.dirname(fromFile), spec);
  const m = base.match(/^(.*)\.(js|mjs|cjs)$/);
  const cands = m
    ? [m[1] + '.ts', m[1] + '.tsx', m[1] + '.d.ts', m[1] + '.mts', m[1] + '.cts', base]
    : [base + '.ts', base + '.tsx', base + '.d.ts', base + '.mts', base, base + '/index.ts', base + '/index.tsx'];
  for (const c of cands) if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  return undefined;
}
function importsOf(file) {
  const src = fs.readFileSync(file, 'utf8');
  const out = [];
  const lines = src.split(/\r?\n/);
  lines.forEach((line, i) => {
    if (/^\s*(\/\/|\*)/.test(line)) return;                 // 跳过注释行
    for (const re of [/\bfrom\s+['"]([^'"]+)['"]/g, /\bimport\s*\(\s*['"]([^'"]+)['"]/g,
                      /\brequire\s*\(\s*['"]([^'"]+)['"]/g, /^\s*import\s+['"]([^'"]+)['"]/g]) {
      let m;
      while ((m = re.exec(line))) {
        // 匹配点之前若引号个数为奇数，说明它落在某个字符串字面量内部（测试夹具常把
        // "import x from './y.js'" 当样本文本），不是真 import —— 跳过
        const prefix = line.slice(0, m.index);
        const inLiteral = ['"', "'", '`'].some(q => (prefix.split(q).length - 1) % 2 === 1);
        if (!inLiteral) out.push(m[1]);
      }
    }
    if (/\b(?:import|require)\s*\(\s*[^'"\s)]/.test(line)) blindSpots.push(`${file}:${i + 1}  ${line.trim().slice(0, 100)}`);
  });
  return out;
}
function bfs(entries) {
  const seen = new Set();
  const q = [...entries].filter(e => fs.existsSync(e));
  while (q.length) {
    const f = q.shift();
    if (seen.has(f)) continue;
    seen.add(f);
    if (!/\.(ts|mts|cts|js|mjs|cjs)$/.test(f)) continue;
    for (const spec of importsOf(f)) {
      const dep = resolve(f, spec);
      if (dep === null) continue;
      if (dep === undefined) { broken.push(`${f}  ->  ${spec}`); continue; }
      if (!seen.has(dep)) q.push(dep);
    }
  }
  return seen;
}

// ── 跑 ────────────────────────────────────────────────────────────────────────
const prod = bfs(prodEntries);
const test = bfs(testEntries);
const allSrc = walk('src').filter(isTs).filter(f => !f.startsWith('src/tests/') && !f.includes('/__tests__/'));
const testOnly = allSrc.filter(f => !prod.has(f) && test.has(f)).sort();
const unreachable = allSrc.filter(f => !prod.has(f) && !test.has(f)).sort();
const notWired = [...new Set([...testOnly, ...unreachable])].sort();
const registered = notWired.filter(f => registry.registered.has(f));
const unregistered = notWired.filter(f => !registry.registered.has(f));
const staleRegistry = [...registry.registered].filter(f => prod.has(f) || !fs.existsSync(f)).sort(); // 登记册里已接线 / 已删除的条目
const dts = walk('src').filter(f => f.endsWith('.d.ts')).length;

const result = {
  prodEntries: [...prodEntries].sort(),
  registry: { file: REGISTRY, rows: registry.rows, missing: registry.missing },
  srcModules: allSrc.length,
  prodReachable: allSrc.length - notWired.length,
  testOnly, unreachable,
  registered, unregistered, staleRegistry,
  blindSpots: [...new Set(blindSpots)],
  brokenImports: [...new Set(broken)],
  dtsNotAudited: dts,
};
if (process.argv.includes('--json')) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(`生产入口 (${result.prodEntries.length}): ${result.prodEntries.join(', ')}`);
  console.log(`登记册: ${REGISTRY}（${registry.missing ? '⚠️ 未找到或无「模块」表' : registry.rows + ' 条'})`);
  console.log(`src 模块总数: ${result.srcModules}（不含 src/tests、__tests__、${dts} 个 .d.ts）`);
  console.log(`  生产可达:   ${result.prodReachable}`);
  console.log(`  未接线合计: ${notWired.length}（仅测试可达 ${testOnly.length} + 完全不可达 ${unreachable.length}）`);
  console.log(`    已登记:   ${registered.length}`);
  console.log(`    未登记:   ${unregistered.length}${unregistered.length ? '  ❌' : ''}`);
  const list = (title, arr) => { if (arr.length) { console.log(`\n== ${title} (${arr.length}) ==`); for (const f of arr) console.log('  ' + f); } };
  list('未登记的未接线模块（要么接线、要么登记、要么删除）', unregistered);
  list('已登记的未接线模块（故意保留，见登记册）', registered);
  list('登记册里的陈旧条目（已接线或已删除，可从表中移除）', staleRegistry);
  list('解析盲点（非字面量动态 import，需人工确认）', result.blindSpots);
  list('断链的相对 import（指向不存在的文件）', result.brokenImports);
  if (!unregistered.length) console.log('\n✅ 所有未接线模块均在登记册中，没有「没人管」的死代码');
}
if (process.argv.includes('--fail') && unregistered.length) {
  console.error(`\n::error::${unregistered.length} 个 src 模块未接线且未登记到 ${REGISTRY}`);
  process.exit(1);
}
