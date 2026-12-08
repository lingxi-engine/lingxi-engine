#!/usr/bin/env node
/**
 * 死文件影响评估（基于模块 import 图，而非符号名）。
 *
 * 判定规则：某个 src/ 文件是「死文件」当且仅当
 *   1) 没有任何生产文件 import 它（含 from '...' / import('...') / require(...) / export ... from）
 *   2) 也没有被任何生产文件 re-export（export * from / export { x } from）
 * 注意：被测试引用不影响判定 —— 那样反而是「测试在验证不会上线的代码」。
 *
 * 用法：node scripts/dead-file-impact.mjs [--json]
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = /node_modules|[\\/]dist[\\/]|[\\/]\.git[\\/]|coverage|[\\/]workspace[\\/]|_appcheck/;
const JSON_OUT = process.argv.includes('--json');

function walk(dir, acc = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP_DIRS.test(p)) walk(p, acc); }
    else if (/\.(ts|tsx)$/.test(e.name) && !/\.d\.ts$/.test(e.name)) acc.push(p);
  }
  return acc;
}

const rel = (f) => path.relative(ROOT, f).replace(/\\/g, '/');
const files = walk(ROOT);
const prodFiles = files.filter((f) => !/[\\/]tests?[\\/]/.test(f) && !/\.test\.tsx?$/.test(f));
const testFiles = files.filter((f) => /[\\/]tests?[\\/]/.test(f) || /\.test\.tsx?$/.test(f));
const prodSet = new Set(prodFiles.map(rel));
const testTexts = testFiles.map((f) => ({ f, t: fs.readFileSync(f, 'utf8') }));

/** 解析相对模块路径为文件（尝试 .ts/.tsx/index.ts） */
function resolveSpec(fromFile, spec) {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), spec.replace(/\.js$/, '').replace(/\.mjs$/, ''));
  for (const cand of [base + '.ts', base + '.tsx', path.join(base, 'index.ts'), path.join(base, 'index.tsx'), base]) {
    if (prodSet.has(rel(cand))) return rel(cand);
  }
  return null;
}

/** 提取文件里所有 import/export-from/require 的模块说明符 */
function extractSpecs(text) {
  const specs = [];
  const re = /(?:from|import)\s*\(?\s*['"]([^'"]+)['"]\s*\)?/g;
  let m;
  while ((m = re.exec(text))) specs.push(m[1]);
  const reReq = /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  while ((m = reReq.exec(text))) specs.push(m[1]);
  return specs;
}

// 构建 import 图：target -> importers
const importers = new Map();
for (const f of prodFiles) {
  const text = fs.readFileSync(f, 'utf8');
  for (const spec of extractSpecs(text)) {
    const target = resolveSpec(f, spec);
    if (!target) continue;
    if (!importers.has(target)) importers.set(target, []);
    importers.get(target).push(rel(f));
  }
}

const srcFiles = prodFiles.filter((f) => /^src\//.test(rel(f)));
const deadFiles = srcFiles.filter((f) => !importers.has(rel(f)));

let totalLines = 0;
const rows = [];
for (const f of deadFiles) {
  const text = fs.readFileSync(f, 'utf8');
  const lines = text.split('\n').length;
  totalLines += lines;
  const base = path.basename(f).replace(/\.tsx?$/, '');
  const usedByTests = testTexts
    .filter(({ t }) => new RegExp(`['"][^'"]*${base}\\.js['"]`).test(t))
    .map(({ f: tf }) => rel(tf));
  const routeCount = (text.match(/\b(?:app|router)\.(get|post|put|delete|patch)\s*\(/g) || []).length;
  const exportCount = (text.match(/\bexport\s/g) || []).length;
  rows.push({ file: rel(f), lines, routeCount, exportCount, usedByTests });
}

rows.sort((a, b) => b.lines - a.lines);

if (JSON_OUT) {
  console.log(JSON.stringify({ deadFiles: rows, totalFiles: rows.length, totalLines }, null, 2));
} else {
  console.log('=== 死文件清单（无任何生产文件 import）===');
  console.log('文件'.padEnd(40) + '行数'.padStart(7) + '路由'.padStart(6) + '导出'.padStart(6) + '  测试引用');
  for (const r of rows) {
    console.log(
      r.file.padEnd(40) +
      String(r.lines).padStart(8) +
      String(r.routeCount).padStart(7) +
      String(r.exportCount).padStart(7) +
      '  ' + (r.usedByTests.length ? `${r.usedByTests.length} 个测试` : '—')
    );
  }
  const withRoutes = rows.filter((r) => r.routeCount > 0);
  const tested = rows.filter((r) => r.usedByTests.length > 0);
  console.log(`\n合计: ${rows.length} 个死文件 / ${srcFiles.length} 个 src 文件，共 ${totalLines} 行`);
  console.log(`其中 ${withRoutes.length} 个定义了 HTTP 路由（合计 ${withRoutes.reduce((s, r) => s + r.routeCount, 0)} 条不会上线的端点）`);
  console.log(`其中 ${tested.length} 个被测试覆盖 —— 这些测试在验证不会上线的代码`);
}
