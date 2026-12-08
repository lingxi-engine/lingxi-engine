/**
 * searchMessages 安全回归测试
 *
 * 背景（2026-12-08 P0）：旧实现不传 chatId 就 `WHERE content LIKE ?` 全表扫描，
 * 配合路由层「不传 chatId 即跳过参与者校验」= 任意登录用户可全局搜索所有人的聊天记录（IDOR）。
 * 修复方案：路由层必须传 chatIds 白名单，searchMessages 对空数组 fail-closed。
 *
 * 覆盖：白名单隔离、空数组 fail-closed、LIKE 通配符转义、limit 夹紧、空关键词。
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { initDB, closeDB, createChat, addMessage, searchMessages } from '../storage/db.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const tmpFile = path.join(os.tmpdir(), `lingxi-test-search-${Date.now()}.db`);

async function resetDB() {
  try { await closeDB(); } catch { /* 首次无连接 */ }
  try { fs.unlinkSync(tmpFile); } catch { /* 不存在 */ }
  await initDB(tmpFile);
}

beforeEach(async () => {
  await resetDB();
  // 两个互不相干的会话：A 是受害者，B 是攻击者自己
  createChat('chat-victim', 'private');
  createChat('chat-attacker', 'private');
  addMessage({ id: 'v1', chatId: 'chat-victim', senderType: 'user', senderId: 'u-victim', content: '我的银行卡密码是苹果派', type: 'text', timestamp: 1000 });
  addMessage({ id: 'a1', chatId: 'chat-attacker', senderType: 'user', senderId: 'u-attacker', content: '苹果手机真香', type: 'text', timestamp: 2000 });
});

afterAll(async () => {
  try { await closeDB(); } catch { /* ignore */ }
  try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
});

describe('searchMessages 权限边界', () => {
  it('chatIds 白名单：只返回白名单内会话的消息（防 IDOR）', () => {
    const hits = searchMessages('苹果', { chatIds: ['chat-attacker'] });
    expect(hits.length).toBe(1);
    expect(hits[0].chat_id).toBe('chat-attacker');
    // 受害者内容绝不泄漏
    expect(hits.some((h: any) => String(h.content).includes('银行卡'))).toBe(false);
  });

  it('chatIds 为空数组：fail-closed，返回空而不是全表', () => {
    const hits = searchMessages('苹果', { chatIds: [] });
    expect(hits).toEqual([]);
  });

  it('单 chatId 仍然精确过滤', () => {
    const hits = searchMessages('苹果', { chatId: 'chat-victim' });
    expect(hits.length).toBe(1);
    expect(hits[0].id).toBe('v1');
  });

  it('多个 chatIds：合并返回且时间正序', () => {
    const hits = searchMessages('苹果', { chatIds: ['chat-victim', 'chat-attacker'] });
    expect(hits.length).toBe(2);
    expect(hits[0].timestamp).toBe(1000);
    expect(hits[1].timestamp).toBe(2000);
  });
});

describe('searchMessages 输入净化', () => {
  it('空关键词返回空数组（不扫全表）', () => {
    expect(searchMessages('', { chatIds: ['chat-victim'] })).toEqual([]);
    expect(searchMessages('   ', { chatIds: ['chat-victim'] })).toEqual([]);
  });

  it('LIKE 通配符被转义：% 不放大匹配', () => {
    addMessage({ id: 'v2', chatId: 'chat-victim', senderType: 'user', senderId: 'u-victim', content: '折扣 100% 拿下', type: 'text', timestamp: 1500 });
    addMessage({ id: 'v3', chatId: 'chat-victim', senderType: 'user', senderId: 'u-victim', content: '折扣 1000 元拿下', type: 'text', timestamp: 1600 });

    // 搜 "100%" 只应命中字面量含 "100%" 的那条，不能把 "100" 前缀的其它行也捞出来
    const hits = searchMessages('100%', { chatIds: ['chat-victim'] });
    expect(hits.length).toBe(1);
    expect(hits[0].id).toBe('v2');

    // 下划线同理
    const underscore = searchMessages('_', { chatIds: ['chat-victim'] });
    expect(underscore).toEqual([]);
  });

  it('limit 被夹紧到 [1, 500]，非法值回落默认 50', () => {
    for (let i = 0; i < 30; i++) {
      addMessage({ id: `b${i}`, chatId: 'chat-victim', senderType: 'user', senderId: 'u-victim', content: `批量关键词 ${i}`, type: 'text', timestamp: 5000 + i });
    }
    // 超大 limit 不报错也不拖全库
    expect(searchMessages('批量关键词', { chatIds: ['chat-victim'], limit: 999999 }).length).toBe(30);
    // limit=1 生效
    expect(searchMessages('批量关键词', { chatIds: ['chat-victim'], limit: 1 }).length).toBe(1);
    // 非法 limit 回落默认 50（此处数据量 30，全命中）
    expect(searchMessages('批量关键词', { chatIds: ['chat-victim'], limit: 0 }).length).toBe(30);
    expect(searchMessages('批量关键词', { chatIds: ['chat-victim'], limit: -5 }).length).toBe(30);
  });

  it('关键字首尾空白被裁剪', () => {
    const hits = searchMessages('  苹果派  ', { chatIds: ['chat-victim'] });
    expect(hits.length).toBe(1);
  });
});
