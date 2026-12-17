import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * 直接执行 web/js/app.js 中搜索结果使用的 pending 判断，避免后端字段已返回、
 * 前端却仍拿数字 ID 与内部 user-xxxx 硬比较而再次显示「加好友」。
 */
function pendingMatcher() {
  const source = readFileSync(join(process.cwd(), 'web/js/app.js'), 'utf8');
  const statement = source.match(/^    const isPending = outgoingRequests\.some\([^\r\n]+/m)?.[0];
  expect(statement).toBeTruthy();
  return new Function('outgoingRequests', 'u', 'uid', `${statement}\nreturn isPending;`) as
    (outgoingRequests: any[], u: any, uid: string) => boolean;
}

describe('好友搜索：等待验证状态', () => {
  it('跨实例申请按 toNumericId 命中，不重复显示加好友按钮', () => {
    const matches = pendingMatcher();
    expect(matches(
      [{ status: 'pending', toUserId: 'remote-user-bob', toNumericId: 10002 }],
      { userId: 'remote-user-bob', numericId: 10002 },
      '10002',
    )).toBe(true);
  });

  it('同实例旧数据没有 toNumericId 时仍可按内部 userId 命中', () => {
    const matches = pendingMatcher();
    expect(matches(
      [{ status: 'pending', toUserId: 'user-bob', toNumericId: null }],
      { userId: 'user-bob', numericId: 10002 },
      '10002',
    )).toBe(true);
  });

  it('已拒绝或已接受的申请不再显示等待验证', () => {
    const matches = pendingMatcher();
    for (const status of ['accepted', 'denied', 'withdrawn']) {
      expect(matches(
        [{ status, toUserId: 'user-bob', toNumericId: 10002 }],
        { userId: 'user-bob', numericId: 10002 },
        '10002',
      )).toBe(false);
    }
  });

  it('不会把其他人的 pending 申请套到当前搜索结果', () => {
    const matches = pendingMatcher();
    expect(matches(
      [{ status: 'pending', toUserId: 'user-other', toNumericId: 10003 }],
      { userId: 'user-bob', numericId: 10002 },
      '10002',
    )).toBe(false);
  });
});
