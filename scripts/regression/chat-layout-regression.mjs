// 交友聊天页布局回归测试：好友入口 / 工具栏可达性 / 聊天区无死区 / 浮层不挤占布局
// 覆盖 web/chat/index.html（完整交互）与 web/index.html（主站同一套工具栏布局）
// 用法: node scripts/regression/chat-layout-regression.mjs   （需要 node_modules/puppeteer；从仓库根目录运行）
import http from 'http';
import fs from 'fs';
import path from 'path';
import puppeteer from 'puppeteer';

const ROOT = path.resolve('web');
const PORT = 8791;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  let f = path.join(ROOT, p);
  try { if (fs.statSync(f).isDirectory()) f = path.join(f, 'index.html'); } catch {}
  if (!fs.existsSync(f)) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"ok":false}'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});
await new Promise(r => server.listen(PORT, '127.0.0.1', r));

function findCachedChrome() {
  const base = path.join(process.env.USERPROFILE || process.env.HOME, '.cache', 'puppeteer');
  if (!fs.existsSync(base)) return null;
  for (const kind of ['chrome', 'chromium', 'chrome-headless-shell']) {
    const kd = path.join(base, kind);
    if (!fs.existsSync(kd)) continue;
    for (const v of fs.readdirSync(kd)) {
      for (const sub of ['chrome-win64/chrome.exe', 'chrome-win/chrome.exe', 'chrome-headless-shell-win64/chrome-headless-shell.exe']) {
        const p = path.join(kd, v, sub);
        if (fs.existsSync(p)) return p;
      }
    }
  }
  return null;
}
const exe = findCachedChrome();
console.log('browser executable: ' + (exe || '(puppeteer default)'));
const browser = await puppeteer.launch({ headless: true, executablePath: exe || undefined, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
fs.mkdirSync('_shots', { recursive: true });
let pass = 0, fail = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (detail ? '  [' + detail + ']' : ''));
  ok ? pass++ : fail++;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const VIEWPORTS = [
  { name: 'iPhoneSE-375x667', w: 375, h: 667, mobile: true },
  { name: 'small-320x568', w: 320, h: 568, mobile: true },
  { name: 'desktop-1280x800', w: 1280, h: 800, mobile: false },
];

try {
  for (const vp of VIEWPORTS) {
    console.log('\n===== ' + vp.name + ' =====');
    const page = await browser.newPage();
    await page.setViewport({ width: vp.w, height: vp.h });
    const pageErrors = [];
    page.on('pageerror', e => pageErrors.push(String(e).slice(0, 120)));
    await page.goto('http://127.0.0.1:' + PORT + '/chat/index.html', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(1500);

    // 打开 platform 开关（无后端环境下手动注入 feature flags）
    const hasFns = await page.evaluate(() => {
      applyFeatureFlags({ platform: true, market: false, credits: false, wallet: false, hire: false });
      return { lxf: typeof window.LxFriends, sfp: typeof showFriendPanel, af: typeof applyFeatureFlags };
    });
    check('LxFriends 模块已加载', hasFns.lxf === 'object', JSON.stringify(hasFns));
    check('无 JS 语法级错误', pageErrors.length === 0, pageErrors.join(' | ') || 'clean');

    const geo = await page.evaluate(() => {
      const r = el => { if (!el) return null; const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, w: b.width, h: b.height }; };
      const panel = document.querySelector('.content-panel.active') || document.getElementById('panel-chat');
      return {
        vh: innerHeight, vw: innerWidth,
        toolbar: r(document.querySelector('.bottom-toolbar')),
        tasks: r(document.getElementById('tbTasksBtn')),
        friendsBtn: r(document.getElementById('tbFriendsBtn')),
        friendsVisible: !!document.getElementById('tbFriendsBtn') && document.getElementById('tbFriendsBtn').offsetParent !== null,
        panel: r(panel), main: r(document.getElementById('mainArea')),
        toolbarScrollW: document.querySelector('.bottom-toolbar').scrollWidth,
        toolbarClientW: document.querySelector('.bottom-toolbar').clientWidth,
      };
    });
    check('工具栏「好友」按钮可见', geo.friendsVisible, JSON.stringify(geo.friendsBtn));
    check('工具栏完整落在视口内', geo.toolbar && geo.toolbar.bottom <= geo.vh + 1 && geo.toolbar.top >= 0, 'toolbar.bottom=' + (geo.toolbar && geo.toolbar.bottom.toFixed(1)) + ' vh=' + geo.vh);
    check('「任务」按钮完整可见（v2.0.37 回归）', geo.tasks && geo.tasks.bottom <= geo.vh + 1 && geo.tasks.right <= geo.vw + 1 && geo.tasks.top >= 0, JSON.stringify(geo.tasks));
    const gap = geo.toolbar.top - geo.panel.bottom;
    check('聊天面板贴齐工具栏（无 48px 死区）', Math.abs(gap) <= 2, 'gap=' + gap.toFixed(1) + 'px panel.h=' + geo.panel.h.toFixed(1));
    check('聊天面板占满主区域（无半屏空闲）', geo.panel.h / geo.main.h > 0.95, 'panel/main=' + (geo.panel.h / geo.main.h).toFixed(3));
    await page.screenshot({ path: '_shots/chat-' + vp.w + '-base.png' });

    // 点「好友」→ LxFriends 抽屉打开，且聊天区高度不变（浮层不挤占布局）
    await page.click('#tbFriendsBtn');
    await sleep(700);
    const afterOpen = await page.evaluate(() => {
      const d = document.getElementById('lxDrawer');
      const panel = document.querySelector('.content-panel.active') || document.getElementById('panel-chat');
      return {
        drawerShown: !!d && d.classList.contains('show'),
        drawerRect: d ? d.getBoundingClientRect().toJSON() : null,
        panelH: panel.getBoundingClientRect().height,
      };
    });
    check('通讯录抽屉正常打开', afterOpen.drawerShown, JSON.stringify(afterOpen.drawerRect));
    check('打开好友后聊天区高度不变', Math.abs(afterOpen.panelH - geo.panel.h) < 2, 'before=' + geo.panel.h.toFixed(1) + ' after=' + afterOpen.panelH.toFixed(1));
    await page.screenshot({ path: '_shots/chat-' + vp.w + '-friends.png' });
    await page.evaluate(() => LxFriends.close());
    await sleep(300);

    // 旧版回退路径：LxFriends 缺失时 friendPanel 必须是全屏浮层，不得劈开 body
    const legacy = await page.evaluate(() => {
      const mainBefore = document.getElementById('mainArea').getBoundingClientRect().height;
      window.LxFriends = null;
      showFriendPanel();
      const fp = document.getElementById('friendPanel');
      const cs = getComputedStyle(fp);
      const b = fp.getBoundingClientRect();
      const mainAfter = document.getElementById('mainArea').getBoundingClientRect().height;
      const out = { display: cs.display, position: cs.position, w: b.width, h: b.height, vw: innerWidth, vh: innerHeight, mainBefore, mainAfter };
      hideFriendPanel();
      out.hiddenAfter = getComputedStyle(fp).display;
      return out;
    });
    check('回退面板为全屏浮层', legacy.display === 'flex' && legacy.position === 'fixed' && Math.abs(legacy.w - legacy.vw) < 2 && Math.abs(legacy.h - legacy.vh) < 2, JSON.stringify(legacy));
    check('回退面板不挤占主区域高度', Math.abs(legacy.mainAfter - legacy.mainBefore) < 2, 'before=' + legacy.mainBefore.toFixed(1) + ' after=' + legacy.mainAfter.toFixed(1));
    check('回退面板可正常关闭', legacy.hiddenAfter === 'none', legacy.hiddenAfter);
    await page.screenshot({ path: '_shots/chat-' + vp.w + '-legacy.png' });
    await page.close();
  }
  // ── web/index.html：主站共用同一套窄屏工具栏布局，回归同样适用 ──
  for (const vp of VIEWPORTS) {
    console.log('\n===== /index.html ' + vp.name + ' =====');
    const page = await browser.newPage();
    await page.setViewport({ width: vp.w, height: vp.h });
    const errs = [];
    page.on('pageerror', e => errs.push(String(e).slice(0, 120)));
    await page.goto('http://127.0.0.1:' + PORT + '/index.html', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(1500);
    const g = await page.evaluate(() => {
      const r = el => { if (!el) return null; const b = el.getBoundingClientRect(); return { top: +b.top.toFixed(1), bottom: +b.bottom.toFixed(1), left: +b.left.toFixed(1), right: +b.right.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1) }; };
      const tb = document.querySelector('.bottom-toolbar');
      const panel = document.querySelector('.content-panel.active') || document.getElementById('panel-chat');
      const main = document.getElementById('mainArea') || document.querySelector('.main-area');
      return { vh: innerHeight, vw: innerWidth, tb: r(tb), panel: r(panel), main: r(main), tasks: r(document.getElementById('tbTasksBtn')) };
    });
    check('工具栏完整落在视口内', g.tb && g.tb.top >= 0 && g.tb.bottom <= g.vh + 1, 'bottom=' + (g.tb && g.tb.bottom) + ' vh=' + g.vh);
    check('「任务」按钮完整可见', g.tasks && g.tasks.bottom <= g.vh + 1 && g.tasks.right <= g.vw + 1, JSON.stringify(g.tasks));
    const gap = g.panel && g.tb ? g.tb.top - g.panel.bottom : 999;
    check('聊天面板贴齐工具栏（无 48px 死区）', Math.abs(gap) <= 2, 'gap=' + gap.toFixed(1));
    check('聊天面板占满主区域', g.panel && g.main && g.panel.h / g.main.h > 0.95, 'panel/main=' + (g.panel && g.main ? (g.panel.h / g.main.h).toFixed(3) : 'n/a'));
    check('无 JS 语法级错误', errs.length === 0, errs.join(' | ') || 'clean');
    await page.screenshot({ path: '_shots/index-' + vp.w + '-base.png' });
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}
console.log('\n===== RESULT: ' + pass + ' passed, ' + fail + ' failed =====');
process.exit(fail ? 1 : 0);
