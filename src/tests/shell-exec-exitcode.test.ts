/**
 * shell-exec-exitcode.test.ts — FIX-SHELL-EXIT 回归 (2026-12-30)
 *
 * 背景：旧 handleShellExec 无论命令失败/超时一律返回 exitCode:0，且成功时丢弃 stderr。
 * 模型把「scp+ssh 被 15s 默认超时杀掉 / 远端拒绝」当成成功 → 原样无限重试（Executor 死循环根因之一）。
 * 本测试锁定真实退出码语义：非零=失败、超时=timedOut+exitCode(-1)、stderr 保留、安全拦截不执行。
 */
import { describe, it, expect } from 'vitest';
import { BUILTIN_TOOLS } from '../tools/builtin.js';

const shell = BUILTIN_TOOLS.find((t) => t.tool.name === 'shell_exec')!;
const run = (args: Record<string, any>) => shell.handler(args);
const win = process.platform === 'win32';

describe('shell_exec 真实退出码 (FIX-SHELL-EXIT)', () => {
  it('成功命令 exitCode=0 且无 error', async () => {
    const r = await run({ command: win ? 'cmd /c exit 0' : 'exit 0' });
    expect(r.exitCode).toBe(0);
    expect(r.error).toBeUndefined();
  }, 15000);

  it('非零退出如实上报 exitCode 与 error（不再伪装成功）', async () => {
    const r = await run({ command: win ? 'cmd /c exit 3' : 'exit 3' });
    expect(r.exitCode).toBe(3);
    expect(String(r.error)).toContain('退出码');
  }, 15000);

  it('超时强制终止 → timedOut=true / exitCode=-1 / 明确错误提示', async () => {
    const r = await run({
      command: win ? 'cmd /c ping -n 10 127.0.0.1 >nul' : 'sleep 10',
      timeout: 1000,
    });
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBe(-1);
    expect(String(r.error)).toContain('超时');
  }, 20000);

  it('成功时 stderr 不再被丢弃', async () => {
    const r = await run({ command: win ? 'cmd /c echo warnmsg 1>&2' : 'echo warnmsg >&2' });
    expect(r.exitCode).toBe(0);
    expect(String(r.stderr)).toContain('warnmsg');
  }, 15000);

  it.skipIf(!win)('防自杀拦截返回 exitCode=-1 且不执行', async () => {
    const r = await run({ command: 'taskkill /f /im node.exe' });
    expect(r.exitCode).toBe(-1);
    expect(String(r.error)).toMatch(/防自杀|安全策略/);
  }, 15000);
});

describe('防自杀闸搜索豁免 (FIX-GATE-FALSEPOS)', () => {
  it.skipIf(!win)('Select-String 搜索模式含 taskkill 不拦截（只读查询）', async () => {
    const r = await run({ command: 'powershell -NoProfile -Command "Select-String -Path package.json -Pattern \'taskkill|Stop-Process\' | Select-Object -First 1"' });
    expect(String(r.error || '')).not.toMatch(/防自杀|安全策略/);
  }, 30000);

  it.skipIf(!win)('findstr /c: 模式含 kill 关键词不拦截', async () => {
    const r = await run({ command: 'findstr /c:"taskkill" package.json' });
    expect(String(r.error || '')).not.toMatch(/防自杀|安全策略/);
  }, 30000);

  it.skipIf(!win)('搜索后串联真实 kill 命令仍被拦截', async () => {
    const r = await run({ command: 'powershell -NoProfile -Command "Select-String -Path x.log -Pattern \'foo\'; Stop-Process -Id 99999"' });
    expect(r.exitCode).toBe(-1);
    expect(String(r.error)).toMatch(/防自杀|安全策略/);
  }, 15000);

  it.skipIf(!win)('-Command 内直接 kill（非搜索模式）仍被拦截', async () => {
    const r = await run({ command: 'powershell -NoProfile -Command "Stop-Process -Id 12345 -Force"' });
    expect(r.exitCode).toBe(-1);
    expect(String(r.error)).toMatch(/防自杀|安全策略/);
  }, 15000);
});
