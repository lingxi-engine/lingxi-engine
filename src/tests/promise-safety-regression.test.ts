/**
 * 回归测试：async 漏 await / 浮动 Promise
 *
 * BUG-5（真 bug，影响登录）：
 *   /api/auth/login-by-id 与 /api/auth/refresh 里 `const result = auth.xxx()` 拿到的
 *   是 Promise，却直接 `res.json({ ok: true, ...result })` 展开 —— 展开 Promise 得到
 *   空对象，响应里没有 token；且 try/catch 接不住异步异常，密码错了也返回 200 ok:true。
 *   （src/routes/auth-main.ts / auth.ts 有正确实现，但它们没被挂载，线上生效的是 index.ts 这份。）
 *
 * BUG-6（崩溃风险）：
 *   后台定时器回调返回 rejected promise（Dreamer 的 checkAndDream 里 hasDailyBudget()
 *   在 try 之外抛错就会发生）→ Node 默认 unhandledRejection=throw → 进程直接崩。
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, it, expect } from 'vitest';

const ROOT = join(__dirname, '..', '..');

function readSrc(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8');
}

function findLines(rel: string, re: RegExp): string[] {
  const out: string[] = [];
  readSrc(rel)
    .split(/\r?\n/)
    .forEach((l, i) => {
      if (re.test(l)) out.push(`${rel}:${i + 1}: ${l.trim()}`);
    });
  return out;
}

describe('BUG-5: 登录/刷新接口必须 await（否则响应里没有 token）', () => {
  const src = readSrc('index.ts');

  // 2026-12-04 登录加固：在路由与处理器之间插入了限流中间件
  // （loginIpRateLimit / loginAccountRateLimit）。正则放宽为「允许 0..N 个中间件参数」，
  // 但处理器本身必须仍然是 async —— 这才是本测试要防的 bug。
  const MW = '(?:[A-Za-z_$][\\w$]*\\s*,\\s*)*';

  it('login-by-id 处理器是 async 且 await 了 loginWithNumericId', () => {
    expect(src).toMatch(new RegExp("app\\.post\\('/api/auth/login-by-id',\\s*" + MW + 'async \\(req, res\\) => \\{'));
    expect(src).toMatch(/const result = await auth\.loginWithNumericId\(/);
  });

  it('refresh 处理器是 async 且 await 了 refreshAccessToken', () => {
    expect(src).toMatch(new RegExp("app\\.post\\('/api/auth/refresh',\\s*" + MW + 'async \\(req, res\\) => \\{'));
    expect(src).toMatch(/const result = await auth\.refreshAccessToken\(/);
  });

  it('auth 的异步调用点不得漏掉 await', () => {
    const bad = findLines(
      'index.ts',
      /^\s*const result = auth\.(loginWithEmail|loginWithNumericId|refreshAccessToken)\(/
    );
    expect(bad, `以下调用漏了 await，token 会被展开成空对象:\n${bad.join('\n')}`).toEqual([]);
  });

  it('manager.update（async）调用点必须 await 或 .catch', () => {
    const bad = findLines('index.ts', /manager\.update\(/).filter(
      (l) => !/await\s+manager\.update\(|manager\.update\([^]*\)\.catch\(/.test(l)
    );
    expect(bad, `以下 async 调用既没 await 也没 catch，异常会变成 unhandledRejection:\n${bad.join('\n')}`).toEqual([]);
  });
});

describe('BUG-6: 定时器/后台回调不得让 rejected promise 逃逸', () => {
  it('Dreamer 的 setInterval 回调必须 catch（hasDailyBudget 在 try 之外）', () => {
    const src = readSrc('src/core/dreamer.ts');
    expect(src).toMatch(/setInterval\(\(\) => \{ void this\.checkAndDream\(\)\.catch\(/);
    expect(src).not.toMatch(/setInterval\(\(\) => this\.checkAndDream\(\)/);
  });

  it('不得出现 setTimeout/setInterval(async ...) 形式的回调', () => {
    const files = [
      'index.ts',
      'src/core/cron-scheduler.ts',
      'src/core/dreamer.ts',
      'src/memory/memory-nightly-compress.ts',
      'src/channels/signal.ts',
      'src/channels/telegram.ts',
      'src/channels/discord.ts',
      'src/routes/app-connect.ts',
      'src/voice/tts.ts',
    ];
    const offenders = files.flatMap((f) => findLines(f, /set(Timeout|Interval)\(\s*async\b/));
    expect(offenders, `异步定时器回调的异常会变成 unhandledRejection 崩进程:\n${offenders.join('\n')}`).toEqual([]);
  });

  it('关键后台浮动 Promise 调用点必须显式 void / catch', () => {
    const cases: Array<[string, RegExp]> = [
      ['src/core/instance-mesh.ts', /^\s*sendHeartbeat\(/],
      ['src/ai/hub.ts', /^\s*this\.loadModelBlacklist\(\);/],
      ['src/channels/telegram.ts', /^\s*this\.poll\(\);/],
      ['src/mobile/index.ts', /^\s*(try \{ )?(saveToDisk|closeDB)\(\);/],
    ];
    const offenders = cases.flatMap(([f, re]) => findLines(f, re));
    expect(offenders, `以下浮动 Promise 未处理:\n${offenders.join('\n')}`).toEqual([]);
  });

  it('优雅退出/SIGINT 处理器必须兜底（否则异常时进程不退出）', () => {
    const bad = [
      ...findLines('index.ts', /process\.on\('SIG(INT|TERM)', \(\) => gracefulExit\(/),
      ...findLines('src/mobile/index.ts', /process\.on\('SIG(INT|TERM)', \(\) => shutdown\(/),
    ];
    expect(bad, `退出处理器返回 Promise 却没兜底:\n${bad.join('\n')}`).toEqual([]);
  });
});
