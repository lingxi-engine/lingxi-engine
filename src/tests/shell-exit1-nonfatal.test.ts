/**
 * shell-exit1-nonfatal.test.ts — FIX-EXIT1-SEMANTICS / FIX-PS-ENCODED 回归 (2027-01-01)
 *
 * 背景：4 天 668 次 shell_exec FAIL 里 exit 1 占 417 次(62%)，其中 280 次 stderr 为空 ——
 * 命令其实跑通了，1 只在表达「没匹配 / 有差异 / 断言不成立 / 测试有红」。旧逻辑一律判失败：
 * 卡片红色 ✗、计入连续失败熔断(6 次)、诱发模型原样重试。
 * 本测试锁定三层语义：
 *   1) 搜索类命令无匹配 → 归一为成功（exitCode 0 + note）
 *   2) 有 stdout 的 exit 1 / PowerShell 空结果 exit 1 → 保留真实 exitCode + nonFatal（不算失败）
 *   3) 真失败（stderr 非空）或 完全无输出的 exit 1（cmd /c exit 1）→ 照旧报 error
 * 另锁定 FIX-PS-ENCODED：含嵌套引号/百分号的 powershell -Command 会被改写为 -EncodedCommand。
 *
 * 2027-01-01 复测修正：PowerShell 的 Select-String 无匹配其实返回 **0**（实测 execSync，
 * code=0 / 空输出），并不会走 nonFatal 分支 —— 原来这条用例断言 nonFatal=true 是错的（永远红）。
 * 真正能复现「PowerShell 空结果 exit 1」的现实写法是 -ErrorAction SilentlyContinue：
 *   powershell -Command "Get-Content nope.txt -ErrorAction SilentlyContinue"
 *   → code=1, stdout='', stderr=''（错误被静默掉，$?=false 让进程返回 1）
 * 这类才是模型天天写、以前被误判 FAIL 的场景，改用它当用例。
 */
import { describe, it, expect } from 'vitest';
import { BUILTIN_TOOLS, rewritePowerShellEncoded } from '../tools/builtin.js';
import { readFileSync } from 'fs';
import { join } from 'path';

const shell = BUILTIN_TOOLS.find((t) => t.tool.name === 'shell_exec')!;
const run = (args: Record<string, any>) => shell.handler(args);
const win = process.platform === 'win32';

describe('shell_exec 退出码 1 的非致命语义 (FIX-EXIT1-SEMANTICS)', () => {
  it.skipIf(!win)('findstr 无匹配 → 归一成功 + note（不再报 FAIL）', async () => {
    const r: any = await run({ command: 'findstr /n "zzzqqq-no-such-token-zzz" package.json' });
    expect(r.exitCode).toBe(0);
    expect(r.nonFatal).toBe(true);
    expect(r.error).toBeUndefined();
    expect(String(r.note)).toMatch(/无匹配/);
  }, 20000);

  it.skipIf(!win)('PowerShell 空结果（-ErrorAction SilentlyContinue 静默失败，$?=false → exit 1）→ 归一成功 + note', async () => {
    const r: any = await run({
      command:
        'powershell -NoProfile -Command "Get-Content nope-xyz-12345.txt -ErrorAction SilentlyContinue"',
    });
    expect(r.exitCode).toBe(0);
    expect(r.nonFatal).toBe(true);
    expect(r.error).toBeUndefined();
    expect(String(r.note)).toMatch(/PowerShell|无匹配/);
  }, 40000);

  it.skipIf(!win)('PowerShell Select-String 无匹配本就是 exit 0（无需 nonFatal 归一，防回归）', async () => {
    const r: any = await run({
      command: 'powershell -NoProfile -Command "Select-String -Path package.json -Pattern zzzqqqnosuchtoken"',
    });
    expect(r.exitCode).toBe(0);
    expect(r.error).toBeUndefined();
    expect(r.nonFatal).toBeUndefined(); // exit 0 走正常成功路径，不打标记
  }, 40000);

  it('有 stdout 的 exit 1（测试有红/守卫断言）→ 保留 exitCode 1 但 nonFatal，无 error', async () => {
    const res: any = await run({ command: 'node -e "console.log(\'RESULT: 1 problem\'); process.exit(1)"' });
    expect(res.exitCode).toBe(1);
    expect(res.nonFatal).toBe(true);
    expect(res.error).toBeUndefined();
    expect(String(res.stdout)).toContain('RESULT');
    expect(String(res.note)).toMatch(/stderr 为空/);
  }, 20000);

  it('真失败（无 stdout 无 stderr 的 exit 1）仍如实上报 error', async () => {
    const res: any = await run({ command: win ? 'cmd /c exit 1' : 'exit 1' });
    expect(res.exitCode).toBe(1);
    expect(res.nonFatal).toBeUndefined();
    expect(String(res.error)).toContain('退出码');
  }, 15000);

  it('stderr 非空的 exit 1 仍算真失败', async () => {
    const res: any = await run({ command: win ? 'cmd /c "echo boom 1>&2 & exit 1"' : 'echo boom >&2; exit 1' });
    expect(res.exitCode).toBe(1);
    expect(res.nonFatal).toBeUndefined();
    expect(String(res.error)).toContain('boom');
  }, 15000);

  it.skipIf(!win)('PowerShell 真错误（stderr 非空）仍算真失败，不被 EmptyResult 分支吞掉', async () => {
    const res: any = await run({ command: 'powershell -NoProfile -Command "Get-Item nope-xyz-123"' });
    expect(res.exitCode).toBe(1);
    expect(res.nonFatal).toBeUndefined();
    expect(String(res.error)).toContain('退出码');
  }, 40000);
});

describe('PowerShell 命令改写为 -EncodedCommand (FIX-PS-ENCODED)', () => {
  it('含嵌套双引号 → 改写为 -EncodedCommand（cmd 不再拆碎引号）', () => {
    const c = 'powershell -NoProfile -Command "Select-String -Pattern \\"a b\\" package.json"';
    const out = rewritePowerShellEncoded(c);
    expect(out).toMatch(/^powershell -NoProfile -EncodedCommand [A-Za-z0-9+/=]+$/);
  });

  it('保留尾部重定向，脚本内容 Base64 可还原', () => {
    const c = 'powershell -NoProfile -Command "Write-Output %TEMP%" 2>&1';
    const out = rewritePowerShellEncoded(c);
    const m = /-EncodedCommand ([A-Za-z0-9+/=]+) 2>&1$/.exec(out);
    expect(m).toBeTruthy();
    const decoded = Buffer.from(m![1], 'base64').toString('utf16le');
    expect(decoded).toBe('Write-Output %TEMP%');
  });

  it('无嵌套引号、无百分号 → 原样返回', () => {
    const c = 'powershell -NoProfile -Command Get-Process';
    expect(rewritePowerShellEncoded(c)).toBe(c);
  });

  it('非 powershell 命令 → 原样返回', () => {
    const c = 'findstr /n "a" package.json';
    expect(rewritePowerShellEncoded(c)).toBe(c);
  });

  it.skipIf(!win)('改写后 %VAR% 不会被 cmd 提前展开（脚本原文送达 PowerShell）', async () => {
    const res: any = await run({ command: 'powershell -NoProfile -Command "Write-Output %USERNAME%"' });
    expect(res.exitCode).toBe(0);
    expect(String(res.stdout)).toContain('%USERNAME%');
  }, 40000);
});

// 2027-01-02 FIX-PS-ENCODED 回归守卫：平台判断曾被写进 rewritePowerShellEncoded 内部，
// 导致 Linux runner 上改写被短路 → 两条断言全红（#465）。此处用「源码契约」锁死架构：
// 改写函数必须是纯字符串函数，平台判断只能留在 handleShellExec 的执行路径上。
describe('FIX-PS-ENCODED 架构守卫：平台判断只能在执行路径', () => {
  const SRC = readFileSync(join(process.cwd(), 'src', 'tools', 'builtin.ts'), 'utf8');
  const fnBody = /export function rewritePowerShellEncoded\(command: string\): string \{([\s\S]*?)\r?\n\}/.exec(SRC)?.[1] ?? '';
  // 去掉注释行，避免注释里的说明文字误命中
  const CODE = SRC.split(/\r?\n/)
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join('\n');

  it('rewritePowerShellEncoded 函数体内不出现 process.platform（保持纯字符串函数）', () => {
    expect(fnBody.length).toBeGreaterThan(0);
    expect(fnBody).not.toMatch(/process\.platform/);
  });

  it('平台判断留在 handleShellExec：仅 win32 改写，非 win32 原样执行', () => {
    expect(CODE).toMatch(/process\.platform === 'win32' \? rewritePowerShellEncoded\(command\) : command/);
  });
});
