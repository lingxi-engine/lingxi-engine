/**
 * prepared statement 缓存回归测试（2026-12-08，评审 P2-14）
 *
 * 背景：db.ts 之前每次查询都 `_db.prepare(sql)`，better-sqlite3 每 prepare 一次都要
 * 重新解析 + 编译 SQL（sqlite3_prepare_v2）。消息列表、记忆检索、鉴权这些高频路径
 * 每次调用都新建 Statement，CPU 与 GC 白烧。改完后按「库实例 → SQL 文本」缓存编译结果。
 *
 * 缓存带来三个必须锁死的风险，本文件逐一锁：
 *   1) 参数串味：上一轮的绑定不能带到下一轮（用不同参数查同一条 SQL，结果必须各归各）；
 *   2) 游标串味：两个调用方各拿一个 sql.js 兼容句柄交替 step()，不能互相污染；
 *   3) busy 崩溃：iterate() 必须用独立语句 —— 否则同一条 SQL 开第二个迭代器、或者
 *      迭代器还开着时再查一次，都会抛 "This statement is busy executing a query"。
 *
 * 实测（better-sqlite3 v12.11.1）迭代器存活期间的规则，本文件按这个规则断言：
 *   - 同一条语句：all/get/run/iterate 全被拒（statement 级 busy）；
 *   - 其它语句：读（all/get/prepare）正常，写（run/exec/pragma/transaction/close）被拒（db 级 busy）；
 *   - 迭代器读完（next() 返回 done）后一切恢复。
 *
 * 只用 os.tmpdir() 下的临时库，绝不触碰线上数据。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { closeDB, getDB, getStmtCacheStats, initDB, queryAll, queryObjects, queryOne } from '../storage/db.js';

let tmpDir = '';
let native: any;

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-stmt-cache-'));
  native = await initDB(path.join(tmpDir, 'test.db'));
  const d = getDB();
  d.run('CREATE TABLE IF NOT EXISTS stmt_cache_t (id INTEGER PRIMARY KEY, name TEXT)', []);
  d.run('DELETE FROM stmt_cache_t', []);
  d.run('INSERT INTO stmt_cache_t (id, name) VALUES (?, ?)', [1, 'a']);
  d.run('INSERT INTO stmt_cache_t (id, name) VALUES (?, ?)', [2, 'b']);
});

afterAll(async () => {
  try { await closeDB(); } catch { /* ignore */ }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('db prepared statement 缓存', () => {
  it('同一条 SQL 重复执行只编译一次（缓存真的生效）', () => {
    const d = getDB();
    const spy = vi.spyOn(native, 'prepare');
    const sql = 'SELECT name FROM stmt_cache_t WHERE id = ?';
    for (let i = 0; i < 50; i++) {
      const rows = d.prepare(sql).all(1);
      expect(rows[0].name).toBe('a');
    }
    expect(spy.mock.calls.length).toBe(1);
    spy.mockRestore();
  });

  it('参数不串味：同一条 SQL 换参数，结果各归各', () => {
    const d = getDB();
    const sql = 'SELECT name FROM stmt_cache_t WHERE id = ?';
    expect(d.prepare(sql).all(1)[0].name).toBe('a');
    expect(d.prepare(sql).all(2)[0].name).toBe('b');
    expect(d.prepare(sql).all(99)).toEqual([]);
    // 再回头查一次，确认上一次的参数没有残留
    expect(d.prepare(sql).all(1)[0].name).toBe('a');
  });

  it('两个兼容句柄交替 step()，游标互不污染', () => {
    const d = getDB();
    const sql = 'SELECT id FROM stmt_cache_t ORDER BY id';
    const a = d.prepare(sql);
    const b = d.prepare(sql);
    a.bind();
    b.bind();
    expect(a.step()).toBe(true);
    expect(a.getAsObject()).toEqual({ id: 1 });
    expect(b.step()).toBe(true);
    expect(b.getAsObject()).toEqual({ id: 1 });
    expect(a.step()).toBe(true);
    expect(a.getAsObject()).toEqual({ id: 2 });
    expect(b.step()).toBe(true);
    expect(b.getAsObject()).toEqual({ id: 2 });
    expect(a.step()).toBe(false);
    expect(b.step()).toBe(false);
    a.free();
    b.free();
  });

  it('同一条 SQL 能同时开两个迭代器；迭代期间读不受影响、写被 db 级 busy 拒绝', () => {
    const d = getDB();
    const sql = 'SELECT id FROM stmt_cache_t ORDER BY id';
    // 若 iterate() 复用缓存语句，第二行就会抛 "This statement is busy executing a query"
    const it1: any = d.prepare(sql).iterate();
    const it2: any = d.prepare(sql).iterate();
    expect(it1.next().value).toEqual({ id: 1 });
    expect(it2.next().value).toEqual({ id: 1 });
    // 迭代器（独立语句）存活期间，缓存语句上的读取照常可用
    expect(d.prepare(sql).all().length).toBe(2);
    // 写操作被 better-sqlite3 的 db 级 busy 拒绝（与缓存无关，迭代器结束后恢复）
    expect(() => d.run('INSERT INTO stmt_cache_t (id, name) VALUES (?, ?)', [3, 'c'])).toThrow(/busy/);
    expect(it1.next().value).toEqual({ id: 2 });
    expect(it2.next().value).toEqual({ id: 2 });
    expect(it1.next().done).toBe(true);
    expect(it2.next().done).toBe(true);
    // 迭代器读完 → 写操作恢复
    d.run('INSERT INTO stmt_cache_t (id, name) VALUES (?, ?)', [3, 'c']);
    expect(d.prepare('SELECT name FROM stmt_cache_t WHERE id = ?').all(3)[0].name).toBe('c');
    d.run('DELETE FROM stmt_cache_t WHERE id = ?', [3]);
  });

  it('raw.prepare 的 iterate 同样用独立语句，读完即释放', () => {
    const d = getDB();
    const sql = 'SELECT id FROM stmt_cache_t ORDER BY id';
    const i1: any = d.raw.prepare(sql).iterate();
    const i2: any = d.raw.prepare(sql).iterate();
    expect(i1.next().value).toEqual({ id: 1 });
    expect(i2.next().value).toEqual({ id: 1 });
    expect(d.raw.all(sql).length).toBe(2);
    expect(i1.next().value).toEqual({ id: 2 });
    expect(i2.next().value).toEqual({ id: 2 });
    expect(i1.next().done).toBe(true);
    expect(i2.next().done).toBe(true);
    // 迭代器都读完了，写操作必须恢复（证明没有残留 busy）
    expect(() => d.run('DELETE FROM stmt_cache_t WHERE id = ?', [999])).not.toThrow();
  });

  it('queryAll / queryOne / queryObjects 带参与不带参都正确（已去掉持久 bind）', () => {
    expect(queryAll('SELECT name FROM stmt_cache_t WHERE id = ?', [2])).toEqual([{ name: 'b' }]);
    expect(queryAll('SELECT name FROM stmt_cache_t ORDER BY id')).toEqual([{ name: 'a' }, { name: 'b' }]);
    expect(queryOne('SELECT name FROM stmt_cache_t WHERE id = ?', [1])).toEqual({ name: 'a' });
    expect(queryOne('SELECT name FROM stmt_cache_t WHERE id = ?', [99])).toBeNull();
    expect(queryObjects('SELECT name FROM stmt_cache_t ORDER BY id')).toEqual([{ name: 'a' }, { name: 'b' }]);
  });

  it('缓存有上限：动态拼 SQL 不会把内存吃满', () => {
    const d = getDB();
    expect(getStmtCacheStats().max).toBe(500);
    for (let i = 0; i < 600; i++) d.prepare(`SELECT ${i} AS n`).all();
    const stats = getStmtCacheStats();
    expect(stats.size).toBeLessThanOrEqual(stats.max);
    expect(stats.size).toBeGreaterThan(0);
  });

  it('换库后不复用旧库编译好的语句（缓存挂在库实例上）', async () => {
    const sizeBefore = getStmtCacheStats().size;
    expect(sizeBefore).toBeGreaterThan(50); // 上一个用例塞了几百条
    await closeDB();
    native = await initDB(path.join(tmpDir, 'test2.db'));
    const d = getDB();
    // 新库的缓存是全新的：条数远小于旧库
    expect(getStmtCacheStats().size).toBeLessThan(sizeBefore);
    // 新库里没有 stmt_cache_t：若复用旧语句，这里会“成功”返回旧数据
    expect(() => d.run('SELECT * FROM stmt_cache_t')).toThrow();
    d.run('CREATE TABLE stmt_cache_t (id INTEGER PRIMARY KEY, name TEXT)', []);
    d.run('INSERT INTO stmt_cache_t (id, name) VALUES (?, ?)', [7, 'z']);
    expect(d.prepare('SELECT name FROM stmt_cache_t WHERE id = ?').all(7)[0].name).toBe('z');
  });

  it('有迭代器没读完时 closeDB 也不抛（收尾路径加固）', async () => {
    const d = getDB();
    const it: any = d.prepare('SELECT id FROM stmt_cache_t ORDER BY id').iterate();
    expect(it.next().value).toEqual({ id: 7 });
    await expect(closeDB()).resolves.toBeUndefined();
    // 库已标记关闭：后续查询走“未初始化”分支而不是打到半关的句柄
    expect(getDB().prepare('SELECT 1 AS x').all()).toEqual([]);
    native = await initDB(path.join(tmpDir, 'test3.db'));
    expect(getDB().prepare('SELECT 1 AS x').all()[0].x).toBe(1);
  });
});
