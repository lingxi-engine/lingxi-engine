/**
 * 主题切换回归测试（2026-12-08）
 *
 * 背景（修复前的真实缺陷）：
 *   1) web/index.html / web/chat/index.html 的 switchTheme() 只改 `document.body.className`，
 *      **从不写 localStorage** → 选完「粉红/玻璃/终端…」刷新页面就退回「深海」，6 套皮肤形同一次性体验；
 *   2) app.js 里的 setTheme()/applyTheme() 是上一代 data-theme 主题的残留（配套的切换入口已被删除），
 *      启动时 `localStorage.getItem('theme') || 'dark'` 永远拿到 null，还会把 'dark' 写回去覆盖旧值；
 *      style.css 里遗留的 [data-theme="light|ocean|warm|forest"] 因此没有任何入口，且一旦与
 *      body.theme-* 同时生效，root 与 body 两套 CSS 变量会串味；
 *   3) switchTheme() 里裸调 `btn.classList.add('active')`，以编程方式调用（btn 为 null）会抛 TypeError；
 *      用 `body.className = ...` 还会冲掉 body 上其它 class；
 *   4) style.css 的 `[data-theme="light"]` 等属性选择器**不限元素**，而 6 个主题按钮自身就带
 *      `data-theme="light"` 属性 → 浅色变量（--text3/--accent/--bg3…）会被继承到「晨光」按钮上，
 *      深色页面里这个按钮的配色与其它 5 个不一致（串色）。
 *
 * 修复：
 *   - app.js：LINGXI_THEMES 白名单 + normalizeTheme() 回落 dark；setTheme() 统一写 body.theme-*、
 *     主动 removeAttribute('data-theme')、同步 .theme-switch 按钮高亮、localStorage 持久化（try/catch）；
 *   - 两个页面：<body> 后新增早期恢复脚本（避免刷新闪默认色，app.js 挂了也能恢复）；
 *     switchTheme() 优先委托 setTheme()，自身保留 classList 版兜底并写 localStorage；
 *   - web/onboarding.html：删除指向不存在的 web/style.css 的 <link>（纯 404，页面自带完整内联样式）；
 *   - web/css/style.css：删除 4 个上一代属性选择器主题块（29 行死代码 + 按钮串色源），留说明注释。
 *
 * 本测试为静态断言（不依赖浏览器），与 task-button-mobile-regression.test.ts 同一风格。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();
const APP_JS = join(ROOT, 'web', 'js', 'app.js');
const PAGES = [join(ROOT, 'web', 'index.html'), join(ROOT, 'web', 'chat', 'index.html')];
const ONBOARDING = join(ROOT, 'web', 'onboarding.html');
const STYLE_CSS = join(ROOT, 'web', 'css', 'style.css');

const THEMES = ['dark', 'glass', 'light', 'retro', 'minimal', 'pink'];

function read(p: string): string {
  return readFileSync(p, 'utf8');
}

function rel(p: string): string {
  return p.replace(ROOT, '.').replace(/\\/g, '/');
}

function listCss(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...listCss(p));
    else if (e.name.endsWith('.css')) out.push(p);
  }
  return out;
}

describe('主题：app.js 统一走 body.theme-*（不再写 data-theme）', () => {
  const appJs = read(APP_JS);

  it('文件存在', () => {
    expect(existsSync(APP_JS)).toBe(true);
  });

  it('白名单包含 6 套皮肤，且非法值回落 dark', () => {
    expect(appJs).toMatch(/const LINGXI_THEMES = \[[^\]]*\]/);
    for (const t of THEMES) {
      expect(appJs).toMatch(new RegExp(`'${t}'`));
    }
    expect(appJs).toMatch(/function normalizeTheme\(t\)\s*\{[\s\S]*?indexOf\(t\)\s*>=\s*0\s*\?\s*t\s*:\s*'dark'/);
  });

  it('setTheme 不再写 data-theme，并主动清理遗留属性（避免 root/body 变量串味）', () => {
    expect(appJs).not.toMatch(/setAttribute\('data-theme'/);
    expect(appJs).toMatch(/removeAttribute\('data-theme'\)/);
  });

  it('setTheme 用 classList 切换 body 皮肤（不冲掉其它 class）并持久化', () => {
    const fn = appJs.match(/function setTheme\(t\)\s*\{[\s\S]*?\n\}/);
    expect(fn).not.toBeNull();
    const body = fn![0];
    expect(body).toContain("classList.remove('theme-' + n)");
    expect(body).toContain("classList.add('theme-' + name)");
    expect(body).not.toMatch(/body\.className\s*=/);
    expect(body).toMatch(/localStorage\.setItem\('theme',\s*name\)/);
    // 隐私模式 / 配额满时 localStorage 会抛错，必须包 try
    expect(body).toMatch(/try\s*\{[\s\S]*localStorage\.setItem\('theme'/);
  });

  it('setTheme 同步 .theme-switch 按钮高亮（刷新后按钮状态与实际皮肤一致）', () => {
    expect(appJs).toMatch(/\.theme-switch button\[data-theme\]/);
    expect(appJs).toMatch(/classList\.toggle\('active',\s*b\.getAttribute\('data-theme'\)\s*===\s*name\)/);
  });

  it('启动恢复走 normalizeTheme 校验，不再用 `|| "dark"` 盲兜底', () => {
    expect(appJs).toMatch(/normalizeTheme\(localStorage\.getItem\('theme'\)\)/);
    expect(appJs).not.toMatch(/localStorage\.getItem\('theme'\)\s*\|\|\s*'dark'/);
  });
});

for (const page of PAGES) {
  const label = rel(page);

  describe(`主题：${label}`, () => {
    const html = read(page);

    it('body 后有早期恢复脚本，刷新不闪默认色、app.js 挂掉也能恢复', () => {
      expect(html).toMatch(
        /<body class="theme-dark">[\s\S]{0,600}localStorage\.getItem\('theme'\)[\s\S]{0,500}classList\.add\('theme-' \+ t\)/,
      );
      // 早期脚本只接受白名单内的值，避免脏 localStorage 把页面搞成未知皮肤
      expect(html).toMatch(/\^\(dark\|glass\|light\|retro\|minimal\|pink\)\$/);
    });

    it('switchTheme 优先委托 setTheme，兜底也写 localStorage（刷新不丢主题）', () => {
      const fn = html.match(/function switchTheme\(name,btn\)\s*\{[\s\S]*?\n\}/);
      expect(fn).not.toBeNull();
      const body = fn![0];
      expect(body).toMatch(/typeof setTheme === 'function'/);
      expect(body).toMatch(/localStorage\.setItem\('theme',\s*name\)/);
    });

    it('switchTheme 不再用 body.className 覆盖、也不裸调 btn.classList.add（null 安全）', () => {
      const fn = html.match(/function switchTheme\(name,btn\)\s*\{[\s\S]*?\n\}/)![0];
      expect(fn).not.toMatch(/body\.className\s*=\s*'theme-'/);
      expect(fn).not.toMatch(/btn\.classList\.add\('active'\)/);
      expect(fn).toMatch(/classList\.toggle\('active',\s*x === btn\)/);
    });

    it('6 个主题按钮齐全且都带 data-theme（供 setTheme 反查高亮）', () => {
      for (const t of THEMES) {
        expect(html).toMatch(new RegExp(`<button[^>]*data-theme="${t}"[^>]*onclick="switchTheme\\('${t}'`));
      }
    });

    it('内联 CSS 仍提供 6 套皮肤（防止误删样式导致按钮失效）', () => {
      for (const t of THEMES.filter((x) => x !== 'dark')) {
        expect(html).toMatch(new RegExp(`body\\.theme-${t}\\s*\\{`));
      }
    });
  });
}

describe('style.css 已删除上一代属性选择器主题（死代码 + 按钮串色源）', () => {
  const css = read(STYLE_CSS);

  it('文件存在', () => {
    expect(existsSync(STYLE_CSS)).toBe(true);
  });

  it('不含 [data-theme=...] 属性选择器（按钮自身带 data-theme，异色变量会继承到按钮上）', () => {
    expect(css).not.toMatch(/\[data-theme\s*[~|^$*]?=/);
  });

  it('已无 ocean / warm / forest 这三套无入口的皮肤', () => {
    for (const dead of ['ocean', 'warm', 'forest']) {
      expect(css).not.toMatch(new RegExp(`\\[data-theme="${dead}"\\]`));
    }
  });

  it('基础变量与全局 reset 完好（删除没有误伤）', () => {
    expect(css).toMatch(/:root\s*\{/);
    expect(css).toMatch(/\*\{margin:0;padding:0;box-sizing:border-box\}/);
    expect(css).toMatch(/--accent:\s*#/);
  });

  it('留有说明注释，指向页面内联 body.theme-*', () => {
    expect(css).toMatch(/body\.theme-\*/);
  });
});

describe('web 下所有样式表都不含上一代主题属性选择器', () => {
  const cssFiles = listCss(join(ROOT, 'web'));

  it('扫描范围包含 web/css/style.css', () => {
    expect(cssFiles.some((f) => f.endsWith(join('css', 'style.css')))).toBe(true);
  });

  for (const file of cssFiles) {
    it(`${rel(file)} 不含 [data-theme=...] 选择器`, () => {
      expect(read(file)).not.toMatch(/\[data-theme\s*[~|^$*]?=/);
    });
  }
});

describe('onboarding.html 不引用不存在的样式表', () => {
  const html = read(ONBOARDING);

  it('文件存在', () => {
    expect(existsSync(ONBOARDING)).toBe(true);
  });

  it('不再 link 相对路径 style.css（web/style.css 不存在 → 纯 404）', () => {
    expect(html).not.toMatch(/<link[^>]+href="style\.css/);
    expect(existsSync(join(ROOT, 'web', 'style.css'))).toBe(false);
  });

  it('自带完整内联样式（删掉 link 后仍不裸奔）', () => {
    expect(html).toMatch(/<style>/);
    expect(html).toMatch(/<\/style>/);
    expect(html).toMatch(/\.ob-wrapper\s*\{/);
  });
});
