#!/usr/bin/env node
/**
 * 死代码扫描：找出 src/ 下从未被任何生产代码引用的导出。
 *
 * 动机（2026-12-08）：发现 src/routes/lan.ts 的 registerLanRoutes 从未被调用，
 * 整份 30 条路由是死代码副本 —— 里面的安全修复（S8/S9/S10/S11）若只在副本里改，
 * 线上完全不生效，且后续维护者会改错文件。
 *
 * 用法：node scripts/find-dead-exports.mjs [--json] [--all]
 *   --all  报告所有未引用导出（默认只报 register / create / setup / mount / init 这类装配入口）
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = /node_modules|[\\/]dist[\\/]|[\\/]\.git[\\/]|coverage|[\\/]workspace[\\/]|_appcheck|[\\/]tests?[\\/]/;
const args = process.argv.slice(2);
const JSON_OUT = args.includes('--json');
const ALL = args.includes('--all');

function walk(dir, acc = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.test(p)) walk(p, acc);
    } else if (/\.(ts|tsx)$/.test(e.name) && !/\.d\.ts$/.test(e.name)) {
      acc.push(p);
    }
  }
  return acc;
}

const files = walk(ROOT);
const prodFiles = files.filter((f) => !/[\\/]tests?[\\/]/.test(f) && !/\.test\.tsx?$/.test(f));
const rel = (f) => path.relative(ROOT, f).replace(/\\/g, '/');

// 入口：index.ts / src/index.ts / src/server.ts
const entries = prodFiles.filter((f) => /^(index\.ts|src\/index\.ts|src\/server\.ts)$/.test(rel(f)));
const entryText = entries.map((f) => fs.readFileSync(f, 'utf8')).join('\n');

// 收集导出
const exports = [];
for (const f of prodFiles) {
  if (!/^src\//.test(rel(f))) continue;
  const text = fs.readFileSync(f, 'utf8');
  let m;
  const reFn = /export\s+(?:async\s+)?function\s+([A-Za-z0-9_]+)/g;
  while ((m = reFn.exec(text))) exports.push({ name: m[1], file: f });
  const reConst = /export\s+const\s+([A-Za-z0-9_]+)\s*[:=]/g;
  while ((m = reConst.exec(text))) exports.push({ name: m[1], file: f });
}

// 引用图：name -> 引用它的文件（排除自身定义处）
const usage = new Map();
for (const f of prodFiles) {
  const text = fs.readFileSync(f, 'utf8');
  for (const e of exports) {
    if (f === e.file) continue;
    if (new RegExp(`\\b${e.name}\\b`).test(text)) {
      if (!usage.has(e.name)) usage.set(e.name, []);
      usage.get(e.name).push(rel(f));
    }
  }
}

const isEntryLike = (n) => /^(register|create|setup|mount|init)[A-Z]/.test(n);
const dead = exports.filter((e) => {
  if (!ALL && !isEntryLike(e.name)) return false;
  if (usage.has(e.name)) return false;
  // 被入口文件引用也算活
  return !new RegExp(`\\b${e.name}\\b`).test(entryText);
});

const byFile = new Map();
for (const d of dead) {
  if (!byFile.has(d.file)) byFile.set(d.file, []);
  byFile.get(d.file).push(d.name);
}

if (JSON_OUT) {
  console.log(JSON.stringify({
    entries: entries.map(rel),
    dead: [...byFile].map(([f, names]) => ({ file: rel(f), names })),
    total: dead.length,
  }, null, 2));
} else {
  console.log(`入口文件: ${entries.map(rel).join(', ') || '(未找到)'}`);
  console.log(`扫描生产文件: ${prodFiles.length} 个，导出符号: ${exports.length} 个`);
  console.log(`\n=== 未被任何生产代码引用的${ALL ? '导出' : '装配入口 (register/create/setup/mount/init)'} ===`);
  if (byFile.size === 0) console.log('（无）');
  for (const [f, names] of [...byFile].sort()) {
    console.log(`\n${rel(f)}  [${names.length}]`);
    for (const n of names) console.log(`  - ${n}`);
  }
  console.log(`\n总计: ${dead.length} 个死导出，涉及 ${byFile.size} 个文件`);
}
