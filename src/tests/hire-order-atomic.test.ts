/**
 * /api/hire/order 原子化 + 幂等 回归测试（2026-12-20 安全加固）
 *
 * 背景：platform-server.ts 的 POST /api/hire/order 旧实现是「先 SELECT 余额 → if 判断
 * → 再 UPDATE 扣款」，非事务、无条件更新、无幂等键。并发重试时两次都能通过余额判断，
 * 可能扣两次款，或中途失败留下「买家已扣 / 卖家未入账 / 订单未写」的中间态。
 *
 * 加固后：单事务 + `WHERE balance >= $p` 条件更新 + `changes()` 校验 + idem_key 唯一索引。
 * 本测试用内存库锁死这三条语义契约（不启动 server、不碰任何真实数据）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';

let db: Database.Database;

const SCHEMA = `
CREATE TABLE credits (
  user_id TEXT PRIMARY KEY,
  balance INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE hires (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  price_per_task INTEGER DEFAULT 0,
  status TEXT DEFAULT 'active',
  last_order_at INTEGER DEFAULT 0
);
CREATE TABLE hire_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id TEXT NOT NULL,
  buyer_id TEXT NOT NULL,
  goal TEXT DEFAULT '',
  price INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL,
  request_id TEXT DEFAULT '',
  idem_key TEXT DEFAULT ''
);
CREATE UNIQUE INDEX idx_hire_orders_idem ON hire_orders(idem_key) WHERE idem_key <> '';
`;

/** 与 platform-server.ts 新实现同构的下单事务 */
function placeOrder(buyerId: string, listingId: string, requestId: string) {
  const idemKey = requestId ? `${buyerId}:${requestId}` : '';
  const h = db.prepare('SELECT id, owner_id, price_per_task, status FROM hires WHERE id = ?').get(listingId) as any;
  if (!h || h.status !== 'active') throw new Error('listing_unavailable');
  if (String(h.owner_id) === String(buyerId)) throw new Error('self_hire_forbidden');
  const price = Number(h.price_per_task);
  if (!Number.isInteger(price) || price <= 0) throw new Error('invalid_price');

  const tx = db.transaction(() => {
    const dec = db.prepare('UPDATE credits SET balance = balance - ? WHERE user_id = ? AND balance >= ?').run(price, buyerId, price);
    if (dec.changes !== 1) throw new Error('insufficient_balance');
    db.prepare(`INSERT INTO credits (user_id, balance) VALUES (?, ?)
      ON CONFLICT(user_id) DO UPDATE SET balance = balance + excluded.balance`).run(h.owner_id, price);
    db.prepare('UPDATE hires SET last_order_at = ? WHERE id = ?').run(Date.now(), listingId);
    db.prepare('INSERT INTO hire_orders (listing_id, buyer_id, goal, price, created_at, request_id, idem_key) VALUES (?,?,?,?,?,?,?)')
      .run(listingId, buyerId, '', price, Date.now(), requestId, idemKey);
  });
  tx();
}

beforeAll(() => {
  db = new Database(':memory:');
  db.exec(SCHEMA);
  db.prepare('INSERT INTO credits (user_id, balance) VALUES (?,?)').run('buyer', 1000);
  db.prepare('INSERT INTO credits (user_id, balance) VALUES (?,?)').run('seller', 0);
  db.prepare('INSERT INTO hires (id, owner_id, price_per_task, status) VALUES (?,?,?,?)').run('h1', 'seller', 100, 'active');
});

afterAll(() => { db.close(); });

const bal = (u: string) => (db.prepare('SELECT balance FROM credits WHERE user_id = ?').get(u) as any).balance;

describe('hire/order 原子化与幂等', () => {
  it('正常下单：买家扣款、卖家入账、订单落库', () => {
    placeOrder('buyer', 'h1', 'req-1');
    expect(bal('buyer')).toBe(900);
    expect(bal('seller')).toBe(100);
    expect((db.prepare('SELECT COUNT(*) c FROM hire_orders').get() as any).c).toBe(1);
  });

  it('余额不足：事务回滚，不产生任何中间态', () => {
    db.prepare('UPDATE credits SET balance = 50 WHERE user_id = ?').run('buyer');
    const sellerBefore = bal('seller');
    const ordersBefore = (db.prepare('SELECT COUNT(*) c FROM hire_orders').get() as any).c;
    expect(() => placeOrder('buyer', 'h1', 'req-2')).toThrow('insufficient_balance');
    expect(bal('buyer')).toBe(50);          // 买家没被扣
    expect(bal('seller')).toBe(sellerBefore); // 卖家没被加
    expect((db.prepare('SELECT COUNT(*) c FROM hire_orders').get() as any).c).toBe(ordersBefore); // 无订单
    db.prepare('UPDATE credits SET balance = 1000 WHERE user_id = ?').run('buyer');
  });

  it('条件更新语义：余额 150 时连续两次 100 扣款只有一次成功（防并发双扣）', () => {
    db.prepare('UPDATE credits SET balance = 150 WHERE user_id = ?').run('buyer');
    const first = db.prepare('UPDATE credits SET balance = balance - ? WHERE user_id = ? AND balance >= ?').run(100, 'buyer', 100);
    const second = db.prepare('UPDATE credits SET balance = balance - ? WHERE user_id = ? AND balance >= ?').run(100, 'buyer', 100);
    expect(first.changes).toBe(1);
    expect(second.changes).toBe(0);   // 余额已不足，UPDATE 影响 0 行
    expect(bal('buyer')).toBe(50);    // 绝不会变成负数
    db.prepare('UPDATE credits SET balance = 1000 WHERE user_id = ?').run('buyer');
  });

  it('幂等：同一 requestId 重复下单撞唯一索引（服务端据此返回原订单）', () => {
    placeOrder('buyer', 'h1', 'req-idem');
    expect(() => placeOrder('buyer', 'h1', 'req-idem')).toThrow(/UNIQUE/i);
    expect(bal('buyer')).toBe(900); // 只有第一次扣款生效
  });

  it('空 requestId 不触发唯一索引（历史请求不受影响）', () => {
    placeOrder('buyer', 'h1', '');
    placeOrder('buyer', 'h1', '');
    expect(bal('buyer')).toBe(700);
  });

  it('禁止自雇', () => {
    db.prepare("INSERT INTO hires (id, owner_id, price_per_task, status) VALUES ('h-self','buyer',10,'active')").run();
    expect(() => placeOrder('buyer', 'h-self', 'req-self')).toThrow('self_hire_forbidden');
    expect(bal('buyer')).toBe(700);
  });

  it('非法价格（0 / 负数）被拒', () => {
    db.prepare("INSERT INTO hires (id, owner_id, price_per_task, status) VALUES ('h-zero','seller',0,'active')").run();
    expect(() => placeOrder('buyer', 'h-zero', 'req-zero')).toThrow('invalid_price');
  });
});
