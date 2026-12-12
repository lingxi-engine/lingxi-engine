#!/usr/bin/env node
/**
 * ESLint warning 棘轮 · 2026-12-11
 * ================================================================
 * 背景：仓库有 2903 条 eslint warning（no-explicit-any 2312 / no-console 447 /
 *       import/order 75 / require-await 69），CI 之前根本不跑 lint；接上 --quiet
 *       之后 error 能被看见了，但 warning 仍然是「说了等于没说」的噪音。
 *
 * 规则（与 Monolith line ratchet 同一套哲学）：
 *   - 按规则记基线（scripts/eslint-warning-baseline.json）
 *   - 任何规则的 warning 数量只能 ≤ 基线；超了就红
 *   - 降了就提示把基线钉下去：npm run lint:ratchet -- --update-baseline
 *   - 基线里没有的新规则只要出现 1 条就红（防止换一种方式欠债）
 *   - 有 error 直接红（error 不归棘轮管，必须立刻修）
 *
 * 退出码：0 通过 / 1 超基线或有 error / 2 eslint 本身执行失败
 */
import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const baselineFile = join(here, 'eslint-warning-baseline.json');
const update = process.argv.includes('--update-baseline');

let raw;
try {
  raw = execSync('npx eslint . -f json', { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
} catch (e) {
  // eslint 有 error 时退出码为 1，但 stdout 仍是完整 JSON
  raw = e?.stdout;
  if (!raw) { console.error('[lint-ratchet] eslint 执行失败:', String(e?.message || e).slice(0, 300)); process.exit(2); }
}
let data;
try { data = JSON.parse(raw); } catch { console.error('[lint-ratchet] eslint 输出不是合法 JSON'); process.exit(2); }

const errors = [];
const byRule = {};
for (const r of data) {
  for (const m of r.messages || []) {
    if (m.severity === 2) errors.push(`${r.filePath.replace(process.cwd() + '\\', '').replace(process.cwd() + '/', '')}:${m.line} ${m.ruleId} ${m.message}`);
    else if (m.severity === 1) byRule[m.ruleId || 'null'] = (byRule[m.ruleId || 'null'] || 0) + 1;
  }
}
if (errors.length) {
  console.error(`[lint-ratchet] 有 ${errors.length} 个 eslint error —— error 不归棘轮管，先修：`);
  for (const e of errors.slice(0, 30)) console.error('  ✗ ' + e);
  if (errors.length > 30) console.error(`  … 还有 ${errors.length - 30} 条`);
  process.exit(1);
}

const total = Object.values(byRule).reduce((a, b) => a + b, 0);

if (update) {
  writeFileSync(baselineFile, JSON.stringify({
    _comment: 'eslint warning 基线（按规则）。由 scripts/eslint-warning-ratchet.mjs 读写；数量降了就 npm run lint:ratchet -- --update-baseline 钉下去，永远不要手调上涨。',
    warnings: Object.fromEntries(Object.entries(byRule).sort((a, b) => b[1] - a[1])),
  }, null, 2) + '\n');
  console.log(`✓ 基线已更新：${total} 条 warning`);
  process.exit(0);
}

const baseline = existsSync(baselineFile) ? (JSON.parse(readFileSync(baselineFile, 'utf8')).warnings || {}) : {};
let bad = false;
for (const [rule, n] of Object.entries(byRule).sort((a, b) => b[1] - a[1])) {
  const b = baseline[rule];
  if (b === undefined) { bad = true; console.error(`  ✗ ${rule}: ${n} 条 —— 基线里没有这条规则，新债不许欠`); }
  else if (n > b) { bad = true; console.error(`  ✗ ${rule}: ${n} > 基线 ${b}（新增 ${n - b} 条）`); }
  else if (n < b) console.log(`  ↓ ${rule}: ${n} < 基线 ${b}，可以钉下去：npm run lint:ratchet -- --update-baseline`);
  else console.log(`  = ${rule}: ${n}`);
}
for (const rule of Object.keys(baseline)) if (!(rule in byRule)) console.log(`  ✓ ${rule}: 已清零，可以钉下去：npm run lint:ratchet -- --update-baseline`);

if (bad) {
  console.error(`\n[lint-ratchet] 超基线：当前 ${total} 条 warning。新代码不许新增 warning；要放宽请先还债。`);
  process.exit(1);
}
console.log(`\n✓ eslint warning 棘轮通过：${total} 条 ≤ 基线`);
