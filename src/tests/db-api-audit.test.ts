/**
 * DB API 调用门禁（防「调了不存在的方法 → 运行时 500」回归）
 *
 * 背景（2026-12-08 P0）：index.ts 的 /api/export/backup 调用 `(db as any).exportBackup()`，
 * 而 db.ts 的 db 兼容对象根本没有这个方法 —— 实现躺在从未被 import 的死文件
 * src/storage/backup.ts 里。于是该接口 100% 抛 TypeError → 500，
 * 但 backup-roundtrip.test.ts 直接 import 死文件自测，全绿；986 个测试无一发现。
 *
 * 本测试做两件事：
 *   1) 真实仓库门禁：跑 scripts/db-api-audit.mjs，断言没有「调用了 db 上不存在的成员」，
 *      并断言扫描确实覆盖到足够多的成员/活模块（防「空扫描」假绿）。
 *   2) 夹具回归：在临时迷你仓库里复现「死文件里的实现 + (db as any).xxx() 调用」，
 *      断言扫描器能把它报出来（证明它不是永远返回空）。
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCANNER = path.join(ROOT, 'scripts/db-api-audit.mjs');

interface Finding { file: string; line: number; call: string; text: string }
interface AuditResult {
  root: string;
  dbMembers: string[];
  liveModules: string[];
  findings: Finding[];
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

const detail = (arr: Finding[]) => arr.map((f) => `  ${f.file}:${f.line}  db.${f.call}()  ← ${f.text}`).join('\n');

describe('DB API 调用审计 · 真实仓库门禁', () => {
  let audit: { code: number; json: AuditResult };

  beforeAll(() => {
    audit = runAudit(ROOT);
  });

  it('没有任何「调用了 db 上不存在的方法」', () => {
    expect(audit.json.findings, `\n发现 ${audit.json.findings.length} 处运行时 TypeError 风险：\n${detail(audit.json.findings)}\n`).toEqual([]);
    expect(audit.code).toBe(0);
  });

  it('扫描覆盖面足够（防止空扫描假绿）', () => {
    expect(audit.json.dbMembers.length).toBeGreaterThan(60);
    expect(audit.json.liveModules.length).toBeGreaterThan(60);
    expect(audit.json.liveModules).toContain('index.ts');
    expect(audit.json.liveModules).toContain('src/storage/db.ts');
  });

  it('导出备份实现必须真在生产依赖图里（钉死本次 P0）', () => {
    expect(audit.json.liveModules).toContain('src/storage/backup.ts');
    expect(audit.json.findings.some((f) => f.call === 'exportBackup')).toBe(false);
  });
});

describe('DB API 调用审计 · 夹具回归', () => {
  function makeRepo(files: Record<string, string>): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'db-audit-'));
    for (const [rel, content] of Object.entries(files)) {
      const p = path.join(dir, rel);
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, content, 'utf8');
    }
    return dir;
  }

  it('能报出「死文件里的实现 + (db as any).xxx() 调用」', () => {
    const dir = makeRepo({
      'src/storage/db.ts': [
        'export function initDB() {}',
        'export function getDB() { return db; }',
        'export const db = {',
        '  listChats() { return []; },',
        '  getChatParticipants(id: string) { return []; },',
        '  async saveMessage(m: any) { return m; },',
        '};',
      ].join('\n'),
      'src/storage/backup.ts': [
        "import { getDB } from './db.js';",
        'export function exportBackup() { return getDB().prepare("select 1"); }',
      ].join('\n'),
      'index.ts': [
        "import { db } from './src/storage/db.js';",
        'const ok = db.listChats();',
        'const bad = (db as any).exportBackup();',
        'const alsoBad = db.nonExistentThing(1);',
        '// db.commentedOutCall() 注释行不应被报',
        'const native = db.prepare("select 1").all();',
      ].join('\n'),
    });

    const { code, json } = runAudit(dir);
    const calls = json.findings.map((f) => f.call).sort();
    expect(calls).toEqual(['exportBackup', 'nonExistentThing']);
    expect(code).toBe(1);
    // 注释行与原生方法不误报
    expect(json.findings.some((f) => f.call === 'commentedOutCall')).toBe(false);
    expect(json.findings.some((f) => f.call === 'prepare')).toBe(false);
    // 死文件未进入活模块闭包
    expect(json.liveModules).not.toContain('src/storage/backup.ts');
  });

  it('一旦实现被 import 进生产图，就不再报缺失', () => {
    const dir = makeRepo({
      'src/storage/db.ts': [
        'export function getDB() { return db; }',
        'export const db = {',
        '  listChats() { return []; },',
        '};',
      ].join('\n'),
      'index.ts': [
        "import { db } from './src/storage/db.js';",
        "import { exportBackup } from './src/storage/backup.js';",
        'const data = exportBackup();',
        'const ok = db.listChats();',
      ].join('\n'),
      'src/storage/backup.ts': "export function exportBackup() { return {}; }",
    });

    const { code, json } = runAudit(dir);
    expect(json.findings).toEqual([]);
    expect(code).toBe(0);
    expect(json.liveModules).toContain('src/storage/backup.ts');
  });
});
