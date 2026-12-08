#!/usr/bin/env node
/**
 * 备份脱敏审计：运行时 schema 里的敏感列 vs backup.ts 的 SENSITIVE_COLUMNS。
 *
 * 背景（2026-12-08）：/api/export/backup 修好接线后复查，发现三类漏洞：
 *   1) SENSITIVE_COLUMNS 只覆盖 6 列，漏了 e2ee_keys.private_key（端到端加密私钥）、
 *      invite_codes.code / users.invite_code（等价注册凭据）。
 *   2) exportBackup 枚举 sqlite_master **全部用户表**，而大量表在 db.ts 之外懒建
 *      （ai-calls.ts / app-directory.ts / audit-log.ts / agent-grants.ts …）—— 只看 db.ts 会漏。
 *   3) 还有列是运行时 ALTER TABLE 动态补的，且列名写成模板变量
 *      （session-key.ts: `ADD COLUMN ${KEY_COL}` → user_sessions.refresh_token_key
 *       = SHA-256(refresh_token)，与会话凭据同级敏感）—— 纯 CREATE TABLE 扫描必漏。
 *
 * 做法：
 *   1) 从入口 index.ts 求生产活模块闭包（scripts/lib/live-modules.mjs）
 *   2) 在闭包内提取敏感列，四条来源：
 *        a. CREATE TABLE 块内的列
 *        b. ALTER TABLE <t> ADD COLUMN <标识符>
 *        c. ALTER TABLE <t> ADD COLUMN ${CONST}（同文件解析 const CONST = '...'）
 *        d. 动态补列清单：addIf('col', ...) / { table: 't', columns: [...] }
 *   3) 解析 backup.ts 的 SENSITIVE_COLUMNS，报告未脱敏的列
 *
 * 关键字：password/secret/token/api_key/private/credential/hash/salt/otp/code …
 * 负向排除：*_tokens / token_count 等「用量计数」列（不是凭据）。
 *
 * 用法：
 *   node scripts/backup-sensitive-audit.mjs
 *   node scripts/backup-sensitive-audit.mjs --json
 *   AUDIT_ROOT=<dir> node scripts/backup-sensitive-audit.mjs --json   # 夹具仓库
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { computeLiveModules } from './lib/live-modules.mjs';

const ROOT = process.env.AUDIT_ROOT
  ? path.resolve(process.env.AUDIT_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const JSON_OUT = process.argv.includes('--json');

const BACKUP_FILE = 'src/storage/backup.ts';
const SENSITIVE_KEY = /password|passwd|secret|token|api_key|apikey|private|credential|hash|salt|otp|code/i;
/** 用量计数类列名：含 token 但不是凭据，不该脱敏 */
const USAGE_COUNTER = /(^|_)(tokens|token_count|tokens_count|token_usage|token_limit|token_budget)$/i;
const COL_TYPE = /^(TEXT|INTEGER|REAL|BLOB|VARCHAR|BOOLEAN|NUMERIC)\b/i;
const LOOP_VARS = new Set(['col', 'column', 'name', 'c', 'field', 'key', 'spec']);

const isSensitiveCol = (col) => SENSITIVE_KEY.test(col) && !USAGE_COUNTER.test(col);

// ── 1) 解析 SENSITIVE_COLUMNS ──
const backupPath = path.join(ROOT, BACKUP_FILE);
if (!fs.existsSync(backupPath)) {
  console.error(`找不到 ${BACKUP_FILE}（ROOT=${ROOT}）`);
  process.exit(2);
}
const backupText = fs.readFileSync(backupPath, 'utf8');
const sanitized = {};
const sm = backupText.match(/SENSITIVE_COLUMNS[^=]*=\s*\{([\s\S]*?)\n\};/);
if (sm) {
  for (const line of sm[1].split('\n')) {
    const mm = line.match(/([a-z0-9_]+):\s*\[([^\]]*)\]/i);
    if (mm) {
      sanitized[mm[1]] = mm[2]
        .split(',')
        .map((s) => s.trim().replace(/['"]/g, ''))
        .filter(Boolean);
    }
  }
}

// ── 2) 活模块闭包内提取 schema 敏感列 ──
const { live, rel } = computeLiveModules(ROOT, 'index.ts');
const schemaCols = [];
const schemaSources = new Set();

for (const f of live) {
  let text;
  try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
  if (!/CREATE\s+TABLE|ADD\s+COLUMN/i.test(text)) continue;
  const source = rel(f);
  schemaSources.add(source);
  const add = (table, column, how) => {
    if (table && column && isSensitiveCol(column)) schemaCols.push({ source, table, column, how });
  };

  // (a) CREATE TABLE 块
  let cur = null;
  for (const raw of text.split('\n')) {
    const t = raw.trim();
    if (/^(\*|\/\/|\/\*)/.test(t)) continue; // 注释里的 "CREATE TABLE" 不算
    const tm = t.match(/CREATE TABLE (?:IF NOT EXISTS )?["'`]?([a-zA-Z0-9_]+)/i);
    if (tm) { cur = tm[1]; continue; }
    if (cur && /^\)/.test(t)) { cur = null; continue; }
    if (cur) {
      const cm = t.match(/^["'`]?([a-zA-Z0-9_]+)["'`]?\s+(TEXT|INTEGER|REAL|BLOB|VARCHAR|BOOLEAN|NUMERIC)/i);
      if (cm && COL_TYPE.test(t.slice(t.indexOf(cm[2])))) add(cur, cm[1], 'create-table');
    }
  }

  // (b)(c) ALTER TABLE ... ADD COLUMN
  for (const m of text.matchAll(/ALTER TABLE\s+["'`]?([a-zA-Z0-9_]+)["'`]?\s+ADD COLUMN\s+(\$\{([A-Za-z0-9_]+)\}|["'`]?[a-zA-Z0-9_]+["'`]?)/gi)) {
    const table = m[1];
    const expr = m[2];
    if (expr.startsWith('${')) {
      const constName = m[3];
      const cm = text.match(new RegExp(`(?:const|let|var)\\s+${constName}\\s*(?::[^=]+)?=\\s*['"\`]([a-zA-Z0-9_]+)['"\`]`));
      if (cm) add(table, cm[1], `alter-add-column(\${${constName}})`);
      else add(table, null, null); // 解析不出 → 由 (d) 兜底
    } else {
      const col = expr.replace(/["'`]/g, '');
      if (LOOP_VARS.has(col.toLowerCase())) {
        // 循环变量：列清单由 (d) 解析
      } else {
        add(table, col, 'alter-add-column');
      }
    }
  }

  // (d) 动态补列清单
  //   d1. addIf('col', 'DDL') / addColumn('col', ...)
  for (const m of text.matchAll(/addIf\s*\(\s*['"`]([a-zA-Z0-9_]+)['"`]/gi)) {
    // 归属到同文件里 addIf 定义处上文的 ALTER TABLE 表名
    const idx = m.index ?? 0;
    const before = text.slice(Math.max(0, idx - 1200), idx);
    const tm = [...before.matchAll(/ALTER TABLE\s+["'`]?([a-zA-Z0-9_]+)["'`]?\s+ADD COLUMN/gi)].pop();
    if (tm) add(tm[1], m[1], 'addIf()');
  }
  //   d2. { table: 't', columns: [ 'a', ['b','TEXT'] ] }
  for (const m of text.matchAll(/table:\s*['"`]([a-zA-Z0-9_]+)['"`]\s*,\s*columns:\s*\[([\s\S]*?)\]/g)) {
    const table = m[1];
    for (const s of m[2].matchAll(/['"`]([a-zA-Z0-9_]+)['"`]/g)) {
      add(table, s[1], 'checks[]');
    }
  }
}

// 去重（同一列可能同时出现在建表 SQL 与补列清单里）
const seen = new Set();
const uniqueCols = schemaCols.filter((c) => {
  const k = `${c.table}.${c.column}`;
  if (seen.has(k)) return false;
  seen.add(k);
  return true;
});

// ── 3) 比对 ──
const uncovered = uniqueCols.filter((c) => !(sanitized[c.table] || []).includes(c.column));

const result = {
  root: ROOT,
  liveModuleCount: live.size,
  schemaSources: [...schemaSources].sort(),
  sanitized,
  schemaSensitiveColumns: uniqueCols,
  uncovered,
};

if (JSON_OUT) {
  console.log(JSON.stringify(result, null, 2));
} else {
  const covered = Object.values(sanitized).reduce((a, b) => a + b.length, 0);
  console.log(`活模块: ${live.size} 个；含建表/补列语句的源文件: ${result.schemaSources.length} 个`);
  for (const s of result.schemaSources) console.log(`  ${s}`);
  console.log(`SENSITIVE_COLUMNS 覆盖 ${covered} 列 / ${Object.keys(sanitized).length} 表`);
  console.log(`schema 敏感列 ${uniqueCols.length} 个，未脱敏 ${uncovered.length} 个`);
  for (const c of uniqueCols) console.log(`  · ${c.table}.${c.column}  [${c.how}]  ← ${c.source}`);
  for (const c of uncovered) console.log(`  ❌ 未脱敏: ${c.table}.${c.column}  （${c.source} / ${c.how}）`);
  if (!uncovered.length) console.log('  ✅ 全部敏感列均已在导出时置空');
}
process.exit(uncovered.length > 0 ? 1 : 0);
