/**
 * tool-log.test.ts — 工具调用参数取证日志回归 (2026-12-30)
 *
 * 锁定 FIX-TOOL-LOG-TRUNCATE：旧写法 `JSON.stringify(toolArgs).slice(0, 200)`
 * 把长命令切断在 JSON 中间，事故复盘时无法还原实际执行内容。
 * 现在控制台留预览（带剩余字符提示），超长参数完整落 data/logs/tool-args.log。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

vi.mock('../storage/db.js', () => ({ getDataDir: () => 'data' }));

import {
  TOOL_ARGS_PREVIEW_LIMIT,
  formatToolArgsRecord,
  previewToolArgs,
  writeToolArgsSidecar,
} from '../tools/tool-log.js';

let dir: string;

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'toollog-')); });
afterEach(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });

describe('previewToolArgs (FIX-TOOL-LOG-TRUNCATE)', () => {
  it('短参数原样输出，与旧版日志逐字一致', () => {
    const json = '{"command":"dir"}';
    expect(previewToolArgs(json)).toBe(json);
  });

  it('恰好 200 字符不截断（边界）', () => {
    const json = 'x'.repeat(TOOL_ARGS_PREVIEW_LIMIT);
    expect(previewToolArgs(json)).toBe(json);
  });

  it('超长参数截断在 200 字符并标注剩余字符数与取证路径', () => {
    const json = 'y'.repeat(500);
    const out = previewToolArgs(json);
    expect(out.startsWith('y'.repeat(200))).toBe(true);
    expect(out).toContain('+300 字符');
    expect(out).toContain('data/logs/tool-args.log');
    expect(out).not.toBe(json);
  });

  it('不因截断产生「看起来像坏 JSON」的裸切片：输出必须带显式省略提示', () => {
    const json = JSON.stringify({ command: 'scp a b && ssh c ' + 'z'.repeat(400) });
    const out = previewToolArgs(json);
    expect(out).toContain('…(+');
  });
});

describe('formatToolArgsRecord', () => {
  it('记录含时间戳、调用 ID、工具名与完整 JSON', () => {
    const args = JSON.stringify({ command: 'echo 1 && echo 2' });
    const line = formatToolArgsRecord('call_abc123', 'shell_exec', args, new Date('2026-12-30T01:10:00.000Z'));
    expect(line).toBe(`2026-12-30T01:10:00.000Z [call_abc123] shell_exec ${args}\n`);
  });

  it('缺调用 ID 时用 no-id 占位，不产生空方括号', () => {
    expect(formatToolArgsRecord('', 'shell_exec', '{}')).toContain('[no-id] shell_exec ');
  });
});

describe('writeToolArgsSidecar', () => {
  it('第一次写入时自动建目录，内容按行追加', () => {
    const file = join(dir, 'nested', 'tool-args.log');
    expect(writeToolArgsSidecar('line-1\n', file)).toBe(true);
    expect(writeToolArgsSidecar('line-2', file)).toBe(true); // 缺换行自动补齐
    expect(readFileSync(file, 'utf8')).toBe('line-1\nline-2\n');
  });

  it('完整参数不丢字节：超长命令可原样回读', () => {
    const file = join(dir, 'tool-args.log');
    const argsJson = JSON.stringify({ command: 'scp C:\\x\\install.ps1 srv:/opt/a.ps1 && ssh -o BatchMode=yes ' + 'q'.repeat(2000) });
    const rec = formatToolArgsRecord('call_1', 'shell_exec', argsJson);
    writeToolArgsSidecar(rec, file);
    const back = readFileSync(file, 'utf8').trimEnd();
    expect(back.endsWith(argsJson)).toBe(true); // 与完整参数逐字节一致，未被切片
    expect(back.length).toBeGreaterThan(2000);
  });

  it('目录不可写时返回 false，绝不抛异常（取证日志不得影响工具执行）', () => {
    // 用一个「文件路径当目录」的方式制造必然失败：目标路径的父级是普通文件
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'x');
    const bad = join(blocker, 'tool-args.log');
    expect(() => writeToolArgsSidecar('line', bad)).not.toThrow();
    expect(writeToolArgsSidecar('line', bad)).toBe(false);
    expect(existsSync(bad)).toBe(false);
  });
});
