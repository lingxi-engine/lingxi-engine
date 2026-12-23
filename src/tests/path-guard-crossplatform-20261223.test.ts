import { describe, it, expect } from 'vitest';
import { guardToolPath } from '../core/path-guard.js';
import { ApprovalManager } from '../core/approval.js';

describe('跨平台：Windows 风格路径在 Linux 也要被识别（2026-12-23 修）', () => {
  it('guardToolPath 拒绝 C:\\Users\\bob\\.ssh\\id_rsa', () => {
    expect(() => guardToolPath('C:\\Users\\bob\\.ssh\\id_rsa', { base: '/tmp/ws', sandboxEnabled: false }))
      .toThrow(/敏感位置/);
  });

  it('needsApproval 对 C:\\Windows\\System32\\hosts 返回 true', () => {
    const mgr = new ApprovalManager();
    expect(mgr.needsApproval('write_file', { path: 'C:\\Windows\\System32\\drivers\\etc\\hosts' })).toBe(true);
  });

});
