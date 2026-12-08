/**
 * 主题运行时回归测试（2026-12-08）
 *
 * 为什么单独一个文件：theme-persistence.test.ts 是**静态文本断言**（"代码长这样"），
 * 它抓不到逻辑写反的情况。本文件把 app.js 的主题块、两个页面的内联脚本抽出来，
 * 用假 DOM / 假 localStorage **真跑一遍**，验证行为（"代码跑起来对不对"）。
 *
 * 覆盖的真实缺陷：
 *   - 选完皮肤刷新就退回深色（switchTheme 不写 localStorage / app.js 启动把 'dark' 写回覆盖）；
 *   - 脏 localStorage（上一代主题名 ocean/warm/forest、注入串）把页面搞成未知皮肤；
 *   - 隐私模式 / 配额满时 localStorage 抛错导致主题脚本整段崩掉；
 *   - 以编程方式调用 switchTheme(name, null) 抛 TypeError；
 *   - 页面引用了不存在的静态资源 / 两个页面缓存版本号不一致（改完不生效）。
 *
 * 纯 node 环境运行，不需要浏览器。
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();
const APP_JS = join(ROOT, 'web', 'js', 'app.js');
const PAGES = [join(ROOT, 'web', 'index.html'), join(ROOT, 'web', 'chat', 'index.html')];
const THEMES = ['dark', 'glass', 'light', 'retro', 'minimal', 'pink'];

/** 主题脚本里允许出现的两个按钮选择器：app.js 用带属性版，页面内联兜底用不带属性版 */
const BUTTON_SELECTORS = ['.theme-switch button[data-theme]', '.theme-switch button'];

function read(p: string): string {
  return readFileSync(p, 'utf8');
}
function rel(p: string): string {
  return p.replace(ROOT, '.').replace(/\\/g, '/');
}

/** 假 DOM + 假 localStorage，够主题脚本用 */
function makeEnv(opts: { stored?: string | null; throwOnRead?: boolean; throwOnWrite?: boolean; noBody?: boolean } = {}) {
  const attrs = new Map<string, string>();
  const classes = new Set<string>(['theme-dark']);
  const store = new Map<string, string>();
  if (opts.stored !== null && opts.stored !== undefined) store.set('theme', opts.stored);

  const buttons = THEMES.map((t) => ({
    t,
    active: false,
    getAttribute: (k: string) => (k === 'data-theme' ? t : null),
    classList: {
      toggle(c: string, on: boolean) {
        if (c === 'active') buttons.find((b) => b.t === t)!.active = !!on;
      },
    },
  }));

  const document: any = {
    documentElement: {
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      removeAttribute: (k: string) => attrs.delete(k),
    },
    body: opts.noBody
      ? null
      : { classList: { add: (c: string) => classes.add(c), remove: (c: string) => classes.delete(c) } },
    querySelectorAll: (sel: string) => {
      if (!BUTTON_SELECTORS.includes(sel)) throw new Error('意外选择器: ' + sel);
      return { forEach: (fn: (b: any) => void) => buttons.forEach(fn) };
    },
  };
  const localStorage: any = {
    getItem: (k: string) => {
      if (opts.throwOnRead) throw new Error('SecurityError');
      return store.has(k) ? store.get(k)! : null;
    },
    setItem: (k: string, v: string) => {
      if (opts.throwOnWrite) throw new Error('QuotaExceededError');
      store.set(k, v);
    },
  };
  const activeButtons = () => buttons.filter((b) => b.active).map((b) => b.t).join(',');
  return { document, localStorage, classes, attrs, store, buttons, activeButtons };
}

function runBlock(block: string, doc: any, storage: any, extra: Record<string, any> = {}): any {
  const names = Object.keys(extra);
  const fn = new Function('document', 'localStorage', ...names, block);
  return fn(doc, storage, ...names.map((n) => extra[n]));
}

describe('运行时：app.js 主题块', () => {
  const src = read(APP_JS);
  const start = src.indexOf('// ── Theme ──');
  const endMarker = 'applyTheme(savedTheme);';
  const end = src.indexOf(endMarker, start);
  const block =
    start >= 0 && end >= 0
      ? src.slice(start, end + endMarker.length) + '\nreturn { setTheme, applyTheme, normalizeTheme };'
      : '';
  const boot = (env: ReturnType<typeof makeEnv>) =>
    runBlock(block, env.document, env.localStorage, { checkAuthStatus: () => {} });

  it('主题块可被抽取（结构未变）', () => {
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(block).toContain('function setTheme');
  });

  it('首次访问：无本地存储 → 深色 + 持久化 dark + 不写 data-theme', () => {
    const env = makeEnv();
    boot(env);
    expect([...env.classes]).toEqual(['theme-dark']);
    expect(env.store.get('theme')).toBe('dark');
    expect(env.attrs.has('data-theme')).toBe(false);
    expect(env.activeButtons()).toBe('dark');
  });

  it('切换到 pink：body 只剩一个皮肤类 + 持久化 + 按钮高亮同步', () => {
    const env = makeEnv();
    const api = boot(env);
    api.setTheme('pink');
    expect([...env.classes]).toEqual(['theme-pink']);
    expect(env.store.get('theme')).toBe('pink');
    expect(env.activeButtons()).toBe('pink');
    expect(env.attrs.has('data-theme')).toBe(false);
  });

  it('刷新后仍是 pink（核心回归：修复前会退回 dark）', () => {
    const env = makeEnv({ stored: 'pink' });
    boot(env);
    expect(env.classes.has('theme-pink')).toBe(true);
    expect(env.classes.has('theme-dark')).toBe(false);
    expect(env.activeButtons()).toBe('pink');
  });

  it('脏值 / 上一代遗留值 / 注入串一律回落 dark', () => {
    for (const bad of ['ocean', 'warm', 'forest', 'light ', 'PINK', '', 'javascript:alert(1)', 'theme-pink']) {
      const env = makeEnv({ stored: bad });
      boot(env);
      expect([...env.classes], `storage=${JSON.stringify(bad)}`).toEqual(['theme-dark']);
      expect(env.store.get('theme')).toBe('dark');
    }
  });

  it('localStorage 读抛错（隐私模式）不崩，回落 dark', () => {
    const env = makeEnv({ throwOnRead: true });
    expect(() => boot(env)).not.toThrow();
    expect(env.classes.has('theme-dark')).toBe(true);
  });

  it('localStorage 写抛错（配额满）不崩，皮肤仍切换', () => {
    const env = makeEnv({ throwOnWrite: true });
    const api = boot(env);
    expect(() => api.setTheme('glass')).not.toThrow();
    expect(env.classes.has('theme-glass')).toBe(true);
    expect(env.classes.has('theme-dark')).toBe(false);
  });

  it('body 为 null（脚本在 head 里执行）不崩', () => {
    const env = makeEnv({ noBody: true });
    let api: any;
    expect(() => {
      api = boot(env);
    }).not.toThrow();
    expect(() => api.setTheme('minimal')).not.toThrow();
    expect(env.store.get('theme')).toBe('minimal');
  });

  it('applyTheme 仍是可用别名（兼容旧调用）', () => {
    const env = makeEnv();
    const api = boot(env);
    api.applyTheme('retro');
    expect(env.classes.has('theme-retro')).toBe(true);
    expect(env.store.get('theme')).toBe('retro');
    expect(api.normalizeTheme('nope')).toBe('dark');
    expect(api.normalizeTheme('glass')).toBe('glass');
  });
});

for (const page of PAGES) {
  describe(`运行时：${rel(page)} 内联脚本`, () => {
    const html = read(page);
    const bootSrc = html.match(/<body class="theme-dark">\s*<script>([\s\S]*?)<\/script>/)![1];
    const switchSrc = html.match(/function switchTheme\(name,btn\)\s*\{[\s\S]*?\n\}/)![0];

    it('早期恢复脚本：合法值恢复对应皮肤', () => {
      for (const t of THEMES) {
        const env = makeEnv({ stored: t });
        runBlock(bootSrc, env.document, env.localStorage);
        expect([...env.classes], `storage=${t}`).toEqual(['theme-' + t]);
      }
    });

    it('早期恢复脚本：脏值保持默认深色', () => {
      for (const bad of ['ocean', '', 'javascript:alert(1)']) {
        const env = makeEnv({ stored: bad });
        runBlock(bootSrc, env.document, env.localStorage);
        expect([...env.classes], `storage=${bad}`).toEqual(['theme-dark']);
      }
    });

    it('早期恢复脚本：localStorage 抛错不崩', () => {
      const env = makeEnv({ throwOnRead: true });
      expect(() => runBlock(bootSrc, env.document, env.localStorage)).not.toThrow();
      expect(env.classes.has('theme-dark')).toBe(true);
    });

    it('switchTheme 兜底（app.js 未加载）：切皮肤 + 持久化 + 仅被点按钮高亮', () => {
      const env = makeEnv();
      const switchTheme = runBlock(switchSrc + '\nreturn switchTheme;', env.document, env.localStorage, {
        setTheme: undefined,
      });
      switchTheme('pink', env.buttons.find((b) => b.t === 'pink'));
      expect([...env.classes]).toEqual(['theme-pink']);
      expect(env.store.get('theme')).toBe('pink');
      expect(env.activeButtons()).toBe('pink');
      expect(env.attrs.has('data-theme')).toBe(false);
    });

    it('switchTheme(name, null) 不再抛 TypeError', () => {
      const env = makeEnv();
      const switchTheme = runBlock(switchSrc + '\nreturn switchTheme;', env.document, env.localStorage, {
        setTheme: undefined,
      });
      expect(() => switchTheme('glass', null)).not.toThrow();
      expect(env.classes.has('theme-glass')).toBe(true);
    });

    it('switchTheme 兜底：localStorage 写抛错不崩', () => {
      const env = makeEnv({ throwOnWrite: true });
      const switchTheme = runBlock(switchSrc + '\nreturn switchTheme;', env.document, env.localStorage, {
        setTheme: undefined,
      });
      expect(() => switchTheme('retro', env.buttons[3])).not.toThrow();
    });

    it('switchTheme 委托 app.js 的 setTheme（不双写 body）', () => {
      const env = makeEnv();
      const calls: string[] = [];
      const switchTheme = runBlock(switchSrc + '\nreturn switchTheme;', env.document, env.localStorage, {
        setTheme: (n: string) => calls.push(n),
      });
      switchTheme('minimal', env.buttons[4]);
      expect(calls).toEqual(['minimal']);
      expect([...env.classes]).toEqual(['theme-dark']);
    });
  });
}

describe('静态资源引用：存在且缓存版本号一致', () => {
  const versions = PAGES.map((p) => {
    const html = read(p);
    return {
      page: rel(p),
      app: (html.match(/app\.js\?v=([\w-]+)/) || [])[1],
      css: (html.match(/style\.css\?v=([\w-]+)/) || [])[1],
    };
  });

  it('两个页面都带版本号', () => {
    for (const v of versions) {
      expect(v.app, `${v.page} app.js 版本号`).toBeTruthy();
      expect(v.css, `${v.page} style.css 版本号`).toBeTruthy();
    }
  });

  it('两个页面的 app.js / style.css 版本号一致（改完一个页面别忘了另一个）', () => {
    expect(new Set(versions.map((v) => v.app)).size).toBe(1);
    expect(new Set(versions.map((v) => v.css)).size).toBe(1);
  });

  it('被引用的静态资源真实存在（避免 404）', () => {
    expect(existsSync(join(ROOT, 'web', 'js', 'app.js'))).toBe(true);
    expect(existsSync(join(ROOT, 'web', 'css', 'style.css'))).toBe(true);
  });
});
