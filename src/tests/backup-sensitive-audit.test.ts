/**
 * 备份脱敏门禁（防「备份文件泄露凭据」回归）
 *
 * 背景（2026-12-08）：/api/export/backup 修好接线（见 db-api-audit.test.ts）后复查发现，
 * SENSITIVE_COLUMNS 只覆盖 6 列，漏了：
 *   - e2ee_keys.private_key（端到端加密私钥 → 备份外泄即可解密历史密文）
 *   - invite_codes.code / users.invite_code（可用邀请码 = 注册凭据）
 *   - user_sessions.refresh_token_key（SHA-256(refresh_token)，运行时 ALTER TABLE 动态补的列）
 * 而且 exportBackup 枚举的是 sqlite_master **全部用户表**，大量表在 db.ts 之外懒建 ——
 * 只审 db.ts 必然漏。
 *
 * 本测试：
 *   1) 真实仓库门禁：schema 里所有敏感列都必须在 SENSITIVE_COLUMNS 里；且扫描覆盖面足够。
 *   2) 夹具回归：证明审计器不是永远返回空 —— 覆盖
 *        a. 建表 SQL 里的敏感列
 *        b. db.ts 之外的懒建表
 *        c. `ADD COLUMN ${CONST}` 模板变量动态补列
 *        d. token 用量计数列（prompt_tokens 等）不误报
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCANNER = path.join(ROOT, 'scripts/backup-sensitive-audit.mjs');

interface SensCol { source: string; table: string; column: string; how: string }
interface AuditResult {
  root: string;
  liveModuleCount: number;
  schemaSources: string[];
  sanitized: Record<string, string[]>;
  schemaSensitiveColumns: SensCol[];
  uncovered: SensCol[];
}

function runAudit(root: string): { code: number; json: AuditResult } {
  let stdout = '';
  let code = 0;
  try {
    stdout = execFileSync(process.execPath, [SCANNER, '--json'], {
      cwd: ROOT,
      env: { ...process.env, AUDIT_ROOT: root },
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (err: any) {
    code = typeof err?.status === 'number' ? err.status : 1;
    stdout = String(err?.stdout ?? '');
  }
  if (!stdout.trim()) throw new Error(`扫描器没有任何输出（exit=${code}），root=${root}`);
  return { code, json: JSON.parse(stdout) as AuditResult };
}

const detail = (arr: SensCol[]) =>
  arr.map((c) => `  ${c.table}.${c.column}  [${c.how}]  ← ${c.source}`).join('\n');

describe('备份脱敏审计 · 真实仓库门禁', () => {
  let audit: { code: number; json: AuditResult };

  beforeAll(() => {
    audit = runAudit(ROOT);
  });

  it('schema 里所有敏感列都在 SENSITIVE_COLUMNS 里', () => {
    expect(
      audit.json.uncovered,
      `\n发现 ${audit.json.uncovered.length} 个敏感列未在导出时置空：\n${detail(audit.json.uncovered)}\n`,
    ).toEqual([]);
    expect(audit.code).toBe(0);
  });

  it('扫描覆盖面足够（防止空扫描假绿）', () => {
    expect(audit.json.liveModuleCount).toBeGreaterThan(60);
    // 必须真的扫到 db.ts 之外懒建表的源文件
    expect(audit.json.schemaSources).toContain('src/storage/db.ts');
    expect(audit.json.schemaSources.length).toBeGreaterThan(3);
    expect(audit.json.schemaSensitiveColumns.length).toBeGreaterThan(5);
  });

  it('钉死本次修复的 4 个漏网列', () => {
    const cols = audit.json.schemaSensitiveColumns.map((c) => `${c.table}.${c.column}`);
    for (const must of [
      'e2ee_keys.private_key',
      'invite_codes.code',
      'users.invite_code',
      'user_sessions.refresh_token_key',
    ]) {
      expect(cols, `审计器应当识别出 ${must}`).toContain(must);
    }
    // 且它们确实都在白名单里
    expect(audit.json.sanitized['e2ee_keys']).toContain('private_key');
    expect(audit.json.sanitized['invite_codes']).toContain('code');
    expect(audit.json.sanitized['users']).toContain('invite_code');
    expect(audit.json.sanitized['user_sessions']).toContain('refresh_token_key');
  });
});

describe('备份脱敏审计 · 夹具回归', () => {
  function makeRepo(files: Record<string, string>): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'backup-audit-'));
    for (const [rel, content] of Object.entries(files)) {
      const p = path.join(dir, rel);
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, content, 'utf8');
    }
    return dir;
  }

  const DB_TS = [
    'export function getDB() { return db; }',
    'export const db = { exec() { return []; }, prepare() { return {}; } };',
    'const _dbInit = () => {',
    '  _db.exec(`',
    '    CREATE TABLE IF NOT EXISTS users (',
    '      id TEXT PRIMARY KEY,',
    '      password_hash TEXT,',
    '      nickname TEXT',
    '    );',
    '    CREATE TABLE IF NOT EXISTS e2ee_keys (',
    '      id TEXT PRIMARY KEY,',
    '      public_key TEXT NOT NULL,',
    '      private_key TEXT',
    '    );',
    '  `);',
    '};',
  ].join('\n');

  it('能报出漏脱敏的敏感列（含懒建表 + 模板变量动态补列），且不误报 token 计数', () => {
    const dir = makeRepo({
      'src/storage/db.ts': DB_TS,
      // db.ts 之外的懒建表 + 用量计数列（不该报）
      'src/storage/ai-calls.ts': [
        "import { getDB } from './db.js';",
        'export function init() {',
        '  getDB().exec(`CREATE TABLE IF NOT EXISTS ai_calls (',
        '    id TEXT PRIMARY KEY,',
        '    prompt_tokens INTEGER,',
        '    total_tokens INTEGER,',
        '    api_key TEXT',
        '  )`);',
        '}',
      ].join('\n'),
      // 模板变量动态补列
      'src/storage/session-key.ts': [
        "import { getDB } from './db.js';",
        "const KEY_COL = 'refresh_token_key';",
        'export function ensure() {',
        '  getDB().prepare(`ALTER TABLE users ADD COLUMN ${KEY_COL} TEXT`).run();',
        '}',
      ].join('\n'),
      'index.ts': [
        "import { getDB } from './src/storage/db.js';",
        "import './src/storage/ai-calls.js';",
        "import './src/storage/session-key.js';",
        'export const x = getDB();',
      ].join('\n'),
      'src/storage/backup.ts': [
        'const SENSITIVE_COLUMNS: Record<string, string[]> = {',
        "  users: ['password_hash'],",
        '};',
      ].join('\n'),
    });

    const { code, json } = runAudit(dir);
    const uncovered = json.uncovered.map((c) => `${c.table}.${c.column}`).sort();
    expect(uncovered).toEqual(['ai_calls.api_key', 'e2ee_keys.private_key', 'users.refresh_token_key']);
    expect(code).toBe(1);
    // 用量计数不误报
    const all = json.schemaSensitiveColumns.map((c) => `${c.table}.${c.column}`);
    expect(all).not.toContain('ai_calls.prompt_tokens');
    expect(all).not.toContain('ai_calls.total_tokens');
    // 动态补列的来源标注正确
    const dyn = json.uncovered.find((c) => c.column === 'refresh_token_key');
    expect(dyn?.how).toContain('KEY_COL');
  });

  it('全部覆盖时返回空（证明不是恒定报错）', () => {
    const dir = makeRepo({
      'src/storage/db.ts': DB_TS,
      'index.ts': ["import { getDB } from './src/storage/db.js';", 'export const x = getDB();'].join('\n'),
      'src/storage/backup.ts': [
        'const SENSITIVE_COLUMNS: Record<string, string[]> = {',
        "  users: ['password_hash'],",
        "  e2ee_keys: ['private_key'],",
        '};',
      ].join('\n'),
    });

    const { code, json } = runAudit(dir);
    expect(json.uncovered).toEqual([]);
    expect(code).toBe(0);
  });
});
