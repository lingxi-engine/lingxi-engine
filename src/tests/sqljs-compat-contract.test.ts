/**
 * sql.js 兼容壳契约测试（防回归）
 *
 * 背景：db.ts 早已从 sql.js 迁到 better-sqlite3，但 src/ 下仍有 20 个非测试源文件
 * （含 4 个线上已挂载路由 agent-grants / app-connect / friends-chats / profile，
 *  以及 core/inbox、goal-tracker、team-manager、security/e2ee 等核心模块）
 * 沿用 sql.js 风格语句 API：
 *   db.prepare(sql).bind(params) → while (stmt.step()) stmt.getAsObject() → stmt.free()
 * db.ts 通过 makeStatementCompat() 提供 bind/step/getAsObject/free 兼容壳。
 *
 * 风险：这层壳是全项目级隐性依赖 —— 谁「清理」掉它，这些线上路由会同时抛
 * "stmt.step is not a function" → 500。本测试锁死兼容壳的行为契约。
 *
 * 测试只碰 os.tmpdir() 下的临时库，绝不触碰线上数据。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'node:url';
import { closeDB, getDB, initDB } from '../storage/db.js';

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SQLJS_SOURCE_BUDGET = 20; // 当前基线（src/ 下非测试源文件），只减不增

let tmpDir = '';

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-sqljs-compat-'));
  await initDB(path.join(tmpDir, 'test.db'));
  const db: any = getDB();
  db.run('CREATE TABLE IF NOT EXISTS compat_t (id INTEGER, name TEXT)');
  db.run('INSERT INTO compat_t (id, name) VALUES (?, ?)', [1, 'a']);
  db.run('INSERT INTO compat_t (id, name) VALUES (?, ?)', [2, 'b']);
});

afterAll(async () => {
  try {
    await closeDB();
  } catch {}
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
});

describe('sql.js 兼容壳契约', () => {
  it('prepare() 返回的语句支持 bind/step/getAsObject/free 遍历', () => {
    const db: any = getDB();
    const stmt = db.prepare('SELECT id, name FROM compat_t ORDER BY id');
    // bind 返回自身（链式调用不丢状态）
    expect(stmt.bind([])).toBe(stmt);

    const rows: any[] = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    stmt.free();

    expect(rows).toEqual([
      { id: 1, name: 'a' },
      { id: 2, name: 'b' },
    ]);
  });

  it('bind(数组) 与 bind(...展开) 等价，free() 后游标重置可复用', () => {
    const db: any = getDB();
    const stmt = db.prepare('SELECT id FROM compat_t WHERE id = ?');

    expect(stmt.bind([2]).step()).toBe(true);
    expect(stmt.getAsObject().id).toBe(2);
    stmt.free();

    expect(stmt.bind(1).step()).toBe(true);
    expect(stmt.getAsObject().id).toBe(1);
    stmt.free();
  });

  it('原生方法仍透传（all/get 不被兼容壳吃掉）', () => {
    const db: any = getDB();
    const stmt = db.prepare('SELECT COUNT(*) AS c FROM compat_t');
    expect(stmt.get().c).toBe(2);
    expect(stmt.all().length).toBe(1);
  });

  it('无匹配行时 step() 返回 false，getAsObject() 返回空对象而非抛错', () => {
    const db: any = getDB();
    const stmt = db.prepare('SELECT id FROM compat_t WHERE id = ?');
    stmt.bind([999]);
    expect(stmt.step()).toBe(false);
    expect(stmt.getAsObject()).toEqual({});
    stmt.free();
  });

  it('sql.js 风格调用点数量只减不增（清理进度跟踪）', () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.ts')) files.push(p);
      }
    };
    walk(SRC_DIR);

    const using = files
      .filter((f) => !f.includes(`${path.sep}tests${path.sep}`))
      .filter((f) => !f.endsWith(`${path.sep}storage${path.sep}db.ts`))
      .filter((f) => /\.step\(/.test(fs.readFileSync(f, 'utf8')) || /getAsObject/.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(SRC_DIR, f).replace(/\\/g, '/'))
      .sort();

    expect(
      using.length,
      `sql.js 风格调用点超过基线 ${SQLJS_SOURCE_BUDGET} 个：\n${using.join('\n')}`,
    ).toBeLessThanOrEqual(SQLJS_SOURCE_BUDGET);
  });
});
