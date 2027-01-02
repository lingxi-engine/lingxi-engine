/**
 * shell-exec-exitcode.test.ts — FIX-SHELL-EXIT 回归 (2026-12-30)
 *
 * 背景：旧 handleShellExec 无论命令失败/超时一律返回 exitCode:0，且成功时丢弃 stderr。
 * 模型把「scp+ssh 被 15s 默认超时杀掉 / 远端拒绝」当成成功 → 原样无限重试（Executor 死循环根因之一）。
 * 本测试锁定真实退出码语义：非零=失败、超时=timedOut+exitCode(-1)、stderr 保留、安全拦截不执行。
 *
 * 2027-01-01 EVOLVE-AUTONOMY：防自杀闸 v2 —— 只保引擎自身 PID + 系统关键进程名，
 * 其余精确 PID / 非关键进程名 / 只读查询一律放行（旧一刀切把清理子进程都拦了，扼杀自主性）。
 * 安全注意：放行类测试只用不存在的 PID(999999999)/进程名(zz_no_such_*)，绝不真杀 node。
 */
import { describe, it, expect } from 'vitest';
import { BUILTIN_TOOLS } from '../tools/builtin.js';

const shell = BUILTIN_TOOLS.find((t) => t.tool.name === 'shell_exec')!;
const run = (args: Record<string, any>) => shell.handler(args);
const win = process.platform === 'win32';
const NOT_GATE = /防自杀|安全策略/;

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

  it.skipIf(!win)('防自杀拦截返回 exitCode=-1 且不执行（node=引擎运行时，按名杀仍禁）', async () => {
    const r = await run({ command: 'taskkill /f /im node.exe' });
    expect(r.exitCode).toBe(-1);
    expect(String(r.error)).toMatch(NOT_GATE);
  }, 15000);
});

describe('防自杀闸搜索豁免 (FIX-GATE-FALSEPOS)', () => {
  it.skipIf(!win)('Select-String 搜索模式含 taskkill 不拦截（只读查询）', async () => {
    const r = await run({ command: 'powershell -NoProfile -Command "Select-String -Path package.json -Pattern \'taskkill|Stop-Process\' | Select-Object -First 1"' });
    expect(String(r.error || '')).not.toMatch(NOT_GATE);
  }, 30000);

  it.skipIf(!win)('findstr /c: 模式含 kill 关键词不拦截', async () => {
    const r = await run({ command: 'findstr /c:"taskkill" package.json' });
    expect(String(r.error || '')).not.toMatch(NOT_GATE);
  }, 30000);

  it.skipIf(!win)('搜索后串联杀引擎 PID 仍被拦截（豁免只剥搜索模式词，不放过真实 kill）', async () => {
    const r = await run({ command: `powershell -NoProfile -Command "Select-String -Path x.log -Pattern 'foo'; Stop-Process -Id ${process.pid}"` });
    expect(r.exitCode).toBe(-1);
    expect(String(r.error)).toMatch(NOT_GATE);
  }, 15000);

  it.skipIf(!win)('-Command 内直接杀引擎 PID（非搜索模式）仍被拦截', async () => {
    const r = await run({ command: `powershell -NoProfile -Command "Stop-Process -Id ${process.pid} -Force"` });
    expect(r.exitCode).toBe(-1);
    expect(String(r.error)).toMatch(NOT_GATE);
  }, 15000);
});

describe('防自杀闸 v2 放行面 (EVOLVE-AUTONOMY 2027-01-01)', () => {
  it.skipIf(!win)('taskkill 精确 PID=引擎自身 → 拦截且不执行', async () => {
    const r = await run({ command: `taskkill /f /pid ${process.pid}` });
    expect(r.exitCode).toBe(-1);
    expect(String(r.error)).toMatch(NOT_GATE);
  }, 15000);

  it('POSIX kill -9 引擎 PID → 拦截（闸门跨平台语法都认）', async () => {
    const r = await run({ command: `kill -9 ${process.pid}` });
    expect(r.exitCode).toBe(-1);
    expect(String(r.error)).toMatch(NOT_GATE);
  }, 15000);

  it.skipIf(!win)('taskkill 不存在的普通 PID → 放行执行（不再一刀切）', async () => {
    const r = await run({ command: 'taskkill /f /pid 999999999' });
    expect(String(r.error || '')).not.toMatch(NOT_GATE);
  }, 15000);

  it.skipIf(!win)('taskkill 非关键进程名 → 放行执行', async () => {
    const r = await run({ command: 'taskkill /f /im zz_no_such_proc_xyz.exe' });
    expect(String(r.error || '')).not.toMatch(NOT_GATE);
  }, 15000);

  it.skipIf(!win)('Stop-Process -Name 非关键进程 → 放行执行', async () => {
    const r = await run({ command: 'powershell -NoProfile -Command "Stop-Process -Name zz_no_such_proc_xyz -Force"' });
    expect(String(r.error || '')).not.toMatch(NOT_GATE);
  }, 30000);

  it.skipIf(!win)('只读 tasklist 查 node 进程 → 放行且成功', async () => {
    const r = await run({ command: 'tasklist /fi "imagename eq node.exe"' });
    expect(r.exitCode).toBe(0);
    expect(String(r.error || '')).not.toMatch(NOT_GATE);
  }, 15000);

  it.skipIf(!win)('wmic process 只读 get → 放行（terminate 才按目标判定）', async () => {
    const r = await run({ command: 'wmic process get name,processid' });
    expect(String(r.error || '')).not.toMatch(NOT_GATE);
  }, 20000);

  it('pkill/killall 按名扫射 → 仍禁并提示改精确 PID', async () => {
    const r = await run({ command: 'pkill -f node' });
    expect(r.exitCode).toBe(-1);
    expect(String(r.error)).toMatch(NOT_GATE);
    expect(String(r.error)).toContain('PID');
  }, 15000);

  it.skipIf(!win)('Stop-Process 无 -Id/-Name → 拦截（防交互挂起）', async () => {
    const r = await run({ command: 'powershell -NoProfile -Command "Stop-Process"' });
    expect(r.exitCode).toBe(-1);
    expect(String(r.error)).toMatch(NOT_GATE);
  }, 15000);

  it.skipIf(!win)('通配符扫射 taskkill /im zz* → 拦截', async () => {
    const r = await run({ command: 'taskkill /f /im zz_no_such*' });
    expect(r.exitCode).toBe(-1);
    expect(String(r.error)).toMatch(NOT_GATE);
  }, 15000);
});

/**
 * 2026-12-31 FIX-EXIT1-STDERR / FIX-EXIT1-WINHINT / FIX-EXIT1-UI
 *
 * 现象：前端工具卡频繁出现「✗ 0.0s + 命令退出码 1（非零=失败）」。
 * 根因链：
 *   1) fbf61b1 (FIX-SHELL-EXIT) 之前 shell_exec 一律返回 exitCode:0 且把 stderr 塞进 stdout，
 *   失败伪装成功 → 卡片恒为 ✓，所以「原来没有」；
 *   2) 现在如实上报退出码，长期存在的失败被暴露出来；
 *   3) 0.0s 是因为命令根本没跑起来——Windows 下 cmd.exe 不认 ls/cat/grep/test，
 *   4~5ms 就 exit 1，stderr 是「'ls' 不是内部或外部命令」；
 *   4) 而 error 里只有一句退出码，UI 又只在 success 时渲染输出 → 用户只看到一句没头没尾的失败。
 * 本组测试锁死修复：error 必须带 stderr 首行、工具描述必须按平台提示 shell 方言、
 * UI 失败时也要渲染输出。
 */
describe('退出码 1 可解释性 (FIX-EXIT1)', () => {
  it('非零退出时 error 带上 stderr 首行，而不是只有一句退出码', async () => {
    const r = await run({ command: win ? 'cmd /c "echo boom-here 1>&2 & exit 1"' : 'echo boom-here >&2; exit 1' });
    expect(r.exitCode).toBe(1);
    expect(String(r.error)).toContain('退出码 1');
    expect(String(r.error)).toContain('boom-here');
  }, 15000);

  it('stderr 为空时 error 仍是可读的退出码说明（不出现「：undefined」）', async () => {
    const r = await run({ command: win ? 'cmd /c exit 1' : 'exit 1' });
    expect(r.exitCode).toBe(1);
    expect(String(r.error)).toContain('退出码 1');
    expect(String(r.error)).not.toContain('undefined');
    expect(String(r.error)).not.toMatch(/：\s*$/);
  }, 15000);

  it('shell_exec 工具描述按平台声明 shell 方言（Windows 提示 cmd.exe 无 ls/cat/grep）', () => {
    const desc = String(shell.tool.description);
    if (win) {
      expect(desc).toMatch(/cmd\.exe/);
      expect(desc).toMatch(/dir/);
      expect(desc).toMatch(/findstr/);
    } else {
      expect(desc).toMatch(/POSIX|\/bin\/sh/);
    }
  });

  it('UI：失败的工具卡也渲染输出（不再是 success-only）', () => {
    const src = require('fs').readFileSync(require('path').join(process.cwd(), 'web/js/app.js'), 'utf8');
    expect(src).not.toContain('if (msg.success && msg.result)');
    expect(src).toMatch(/FIX-EXIT1-UI[\s\S]{0,400}if \(msg\.result\) \{/);
  });
});

/**
 * 2026-12-31 FIX-SEARCH-NOMATCH
 * 现象：工具卡频繁「✗ 命令退出码 1（非零=失败）」，但 stdout 其实是正常搜索输出——
 * 命令末尾的 findstr/grep 只是「没搜到匹配」（退出码 1 是该类命令的正常语义，2 才是真错误）。
 * 旧逻辑把非零一律判失败 → ✗ 误报 → 模型反复重试或中途停下让用户点继续。
 * 修复：退出码 1 且 stderr 为空且命令含 findstr/grep/where.exe/fc.exe → 归一为成功 + note。
 */
describe('搜索无匹配不算失败 (FIX-SEARCH-NOMATCH)', () => {
  it.skipIf(!win)('findstr 无匹配（exit 1 + 空 stderr）→ exitCode=0 且带 note', async () => {
    const r = await run({ command: 'findstr zz_no_such_token_xyz package.json' });
    expect(r.exitCode).toBe(0);
    expect(r.error).toBeUndefined();
    expect(String(r.note)).toContain('无匹配');
  }, 15000);

  it.skipIf(!win)('findstr 有匹配仍正常成功且输出保留', async () => {
    const r = await run({ command: 'findstr name package.json' });
    expect(r.exitCode).toBe(0);
    expect(String(r.stdout)).toContain('name');
  }, 15000);

  it.skipIf(!win)('复合命令：头部输出 + 末尾 findstr 无匹配 → 整体判成功（复现用户场景）', async () => {
    const r = await run({ command: 'powershell -NoProfile -Command "Write-Output ---H---; findstr zz_no_such_token_xyz package.json"' });
    expect(r.exitCode).toBe(0);
    expect(String(r.stdout)).toContain('---H---');
  }, 30000);

  it.skipIf(!win)('findstr 真错误（文件不存在，有 stderr）仍如实报失败', async () => {
    const r = await run({ command: 'findstr foo zz_no_such_file_xyz.txt' });
    expect(r.exitCode).not.toBe(0);
    expect(r.error).toBeTruthy();
  }, 15000);

  it.skipIf(win)('grep 无匹配 → exitCode=0 且带 note', async () => {
    const r = await run({ command: 'grep zz_no_such_token_xyz package.json' });
    expect(r.exitCode).toBe(0);
    expect(String(r.note)).toContain('无匹配');
  }, 15000);

  it('非搜索命令 exit 1 不受影响（仍判失败）', async () => {
    const r = await run({ command: win ? 'cmd /c exit 1' : 'exit 1' });
    expect(r.exitCode).toBe(1);
    expect(String(r.error)).toContain('退出码 1');
  }, 15000);
});
