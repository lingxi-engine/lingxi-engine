/**
 * ws-ticket.test.ts — WebSocket 一次性票据（2026-12-09 · P2-11）
 *
 * 覆盖：签发/消费、未知票据、过期、单次消费（重放无效）、空用户拒绝、
 * 容量上限淘汰，以及票据熵（长度/唯一性）。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  issueWsTicket,
  consumeWsTicket,
  wsTicketStats,
  _resetWsTicketsForTest,
} from '../auth/ws-ticket.js';

describe('ws-ticket', () => {
  beforeEach(() => {
    _resetWsTicketsForTest();
  });

  it('签发的票据可换回 userId', () => {
    const t = issueWsTicket('user-10003');
    expect(typeof t).toBe('string');
    expect(t.length).toBeGreaterThanOrEqual(40); // 32 字节 base64url ≈ 43 字符
    expect(consumeWsTicket(t)).toBe('user-10003');
  });

  it('单次消费：同一张票据第二次使用必然失败', () => {
    const t = issueWsTicket('user-1');
    expect(consumeWsTicket(t)).toBe('user-1');
    expect(consumeWsTicket(t)).toBeNull();
    expect(wsTicketStats().pending).toBe(0);
  });

  it('未知 / 畸形票据返回 null', () => {
    expect(consumeWsTicket('not-a-real-ticket')).toBeNull();
    expect(consumeWsTicket('')).toBeNull();
    expect(consumeWsTicket(null)).toBeNull();
    expect(consumeWsTicket(undefined)).toBeNull();
    expect(consumeWsTicket(123 as any)).toBeNull();
  });

  it('过期票据返回 null，且消费即删除', () => {
    // ttl 下限被钳到 1000ms，这里用负偏移直接构造已过期记录
    const t = issueWsTicket('user-exp', 1000);
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 5_000;
      expect(consumeWsTicket(t)).toBeNull();
    } finally {
      Date.now = realNow;
    }
    expect(consumeWsTicket(t)).toBeNull();
  });

  it('拒绝空 userId', () => {
    expect(() => issueWsTicket('')).toThrow(/ws_ticket_requires_user/);
    expect(() => issueWsTicket('   ')).toThrow(/ws_ticket_requires_user/);
  });

  it('票据互不重复', () => {
    const set = new Set<string>();
    for (let i = 0; i < 200; i++) set.add(issueWsTicket('user-' + i));
    expect(set.size).toBe(200);
  });

  it('容量上限：挂起数不会无限增长', () => {
    for (let i = 0; i < 2600; i++) issueWsTicket('u' + i);
    const stats = wsTicketStats();
    expect(stats.pending).toBeLessThanOrEqual(2000);
    // 最早的一批已被淘汰
    expect(stats.pending).toBeGreaterThan(0);
  });

  it('签发时顺手清理过期票据', () => {
    const old = issueWsTicket('old', 1000);
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 3_000;
      issueWsTicket('new'); // 触发 sweep
      expect(wsTicketStats().pending).toBe(1);
      expect(consumeWsTicket(old)).toBeNull();
    } finally {
      Date.now = realNow;
    }
  });
});
