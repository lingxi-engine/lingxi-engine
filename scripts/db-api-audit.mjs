#!/usr/bin/env node
/**
 * DB API 调用审计：找出生产代码里调用了、但 db 兼容对象 / db 模块上不存在的方法。
 *
 * 背景（2026-12-08 P0）：index.ts 的 /api/export/backup 调用 (db as any).exportBackup()，
 * 但 db.ts 的 db 对象根本没有 exportBackup —— 实现躺在从未被 import 的死文件
 * src/storage/backup.ts 里。结果：该接口 100% 抛 TypeError → 500，
 * 而 backup-roundtrip.test.ts 因为直接 import 死文件，测试全绿，缺陷长期隐身。
 *
 * 做法：
 *   1) 从 src/storage/db.ts 提取 db 对象的方法名 + 模块级导出（函数/常量/类）
 *   2) 从入口 index.ts 出发求「活模块闭包」（scripts/lib/live-modules.mjs）
 *   3) 扫描活模块里的 db.xxx / (db as any).xxx / getDB().xxx 调用，报告不存在的成员
 *
 * 用法：
 *   node scripts/db-api-audit.mjs            # 人类可读
 *   node scripts/db-api-audit.mjs --json     # 机器可读（供门禁测试使用）
 *   AUDIT_ROOT=<dir> node scripts/db-api-audit.mjs --json   # 夹具仓库
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { computeLiveModules } from './lib/live-modules.mjs';

const ROOT = process.env.AUDIT_ROOT
  ? path.resolve(process.env.AUDIT_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const JSON_OUT = process.argv.includes('--json');

// ── 1) 提取 db.ts 的成员 ──
const dbPath = path.join(ROOT, 'src/storage/db.ts');
if (!fs.existsSync(dbPath)) {
  console.error(`找不到 src/storage/db.ts（ROOT=${ROOT}）`);
  process.exit(2);
}
const dbText = fs.readFileSync(dbPath, 'utf8');
const members = new Set();

for (const m of dbText.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z0-9_]+)/g)) members.add(m[1]);
for (const m of dbText.matchAll(/export\s+(?:const|let|var|class|interface|type|enum)\s+([A-Za-z0-9_]+)/g)) members.add(m[1]);
for (const m of dbText.matchAll(/export\s*\{([^}]*)\}/g)) {
  for (const part of m[1].split(',')) {
    const name = part.trim().split(/\s+as\s+/).pop()?.trim();
    if (name) members.add(name);
  }
}

// db 对象字面量内部的方法：从 `export const db = {` 到配对的 `}`
const objStart = dbText.indexOf('export const db = {');
if (objStart >= 0) {
  let depth = 0;
  let i = dbText.indexOf('{', objStart);
  const from = i;
  for (; i < dbText.length; i++) {
    if (dbText[i] === '{') depth++;
    else if (dbText[i] === '}') { depth--; if (depth === 0) break; }
  }
  const body = dbText.slice(from, i + 1);
  for (const m of body.matchAll(/^\s{2}(?:async\s+)?([A-Za-z0-9_]+)\s*\([^)]*\)\s*[:{]/gm)) members.add(m[1]); // 方法简写
  for (const m of body.matchAll(/^\s{2}([A-Za-z0-9_]+)\s*:/gm)) members.add(m[1]);                            // 属性
}

// ── 2) 活模块闭包 ──
const { live, rel } = computeLiveModules(ROOT, 'index.ts');

// ── 3) 扫描调用 ──
const NATIVE = /^(then|catch|finally|map|filter|forEach|slice|split|join|trim|toString|toJSON|length|push|pop|shift|includes|indexOf|test|match|matchAll|replace|replaceAll|keys|values|entries|from|parse|stringify|now|log|warn|error|info|debug|run|all|get|prepare|exec|pragma|close|transaction|pluck|raw|safeIntegers|expand|bind|step|free|getAsObject|reset|some|every|find|findIndex|sort|reduce|concat|flat|at|padStart|padEnd|startsWith|endsWith|toLowerCase|toUpperCase|repeat|substring|substr|charAt|charCodeAt|codePointAt|localeCompare|isArray|assign|freeze|defineProperty|hasOwnProperty)$/;
const findings = [];
const CALL_RE = /(?:\(db as any\)|\(\s*db\s+as\s+unknown\s+as\s+any\s*\)|\bdb|getDB\(\))\s*\.\s*([A-Za-z0-9_]+)\s*\(/g;

for (const f of live) {
  let text;
  try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
  text.split('\n').forEach((line, idx) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
    for (const m of line.matchAll(CALL_RE)) {
      const name = m[1];
      if (members.has(name) || NATIVE.test(name)) continue;
      findings.push({ file: rel(f), line: idx + 1, call: name, text: trimmed.slice(0, 140) });
    }
  });
}

const result = {
  root: ROOT,
  dbMembers: [...members].sort(),
  liveModules: [...live].map(rel).sort(),
  findings,
};

if (JSON_OUT) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(`db.ts 成员: ${members.size} 个`);
  console.log(`活模块: ${live.size} 个`);
  console.log(`\n=== 调用了 db 上不存在的方法（运行时 TypeError 风险）: ${findings.length} 处 ===`);
  for (const x of findings) {
    console.log(`\n${x.file}:${x.line}  db.${x.call}()`);
    console.log(`  ${x.text}`);
  }
}
process.exit(findings.length > 0 ? 1 : 0);
