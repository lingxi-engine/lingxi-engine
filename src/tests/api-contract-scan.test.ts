/**
 * 前后端 API 契约门禁（防「点了就 404」回归）
 *
 * 背景（2026-12-08）：全量 986 个测试全绿，但生产里仍有一批「前端在调、后端已退役」的
 * 端点（/api/market/*、/api/wallet*、/api/credits/history）。根因是既有守卫全是文本扫描，
 * 从不解析生产代码，所以这类缺陷能长期躺在绿色测试里。
 *
 * 本测试做两件事：
 *   1) 真实仓库门禁：跑 scripts/api-contract-scan.mjs，断言
 *      - 没有 missing（前端在调、后端无路由、且前端无开关守卫）
 *      - 没有 gated（后端 FEATURE_* 主动 hard 404，但前端没守卫 → 用户点了会看到报错）
 *      - 扫描确实覆盖到了后端/前端（防止「空扫描」假绿）
 *   2) 夹具回归：在一个临时迷你仓库里验证分类逻辑，钉死三个已修的 bug：
 *      a. 守卫判定必须是「函数作用域」—— 曾因 FN_START_RE 过宽，把
 *         `const tags = (dom.value || '').split(',')` 误判成函数起点，导致已守卫的
 *         调用被误报成 gated。
 *      b. 裸副作用导入 `import './x'` 必须算可达 —— 曾被可达性正则漏掉，
 *         使 src/ai/ai-metrics.ts 被误判成死代码。
 *      c. 拼接前缀（api('/api/items/' + id + '/like')）不能误报成缺失。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCANNER = path.join(ROOT, 'scripts/api-contract-scan.mjs');

interface ScanHit { path: string; file: string; line: number; hits: string[] }
interface ScanResult {
  backendFiles: number;
  backendRoutes: number;
  frontendFiles: number;
  frontendCalls: number;
  mountPrefixes: string[];
  gatedPrefixes: string[];
  missing: ScanHit[];
  gated: ScanHit[];
  guarded: ScanHit[];
}

function runScan(cwd: string): { code: number; json: ScanResult } {
  let stdout = '';
  let code = 0;
  try {
    stdout = execFileSync(process.execPath, [SCANNER, '--json'], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (err: any) {
    code = typeof err?.status === 'number' ? err.status : 1;
    stdout = String(err?.stdout ?? '');
  }
  if (!stdout.trim()) throw new Error(`扫描器没有任何输出（exit=${code}），cwd=${cwd}`);
  return { code, json: JSON.parse(stdout) as ScanResult };
}

const paths = (arr: ScanHit[]) => arr.map((h) => h.path).sort();
const detail = (arr: ScanHit[]) => arr.map((h) => `  ${h.path}  ← ${h.hits.join(', ')}`).join('\n');

describe('API 契约扫描 · 真实仓库门禁', () => {
  let scan: { code: number; json: ScanResult };

  beforeAll(() => {
    scan = runScan(ROOT);
  });

  it('扫描确实覆盖到了后端与前端（防止空扫描假绿）', () => {
    expect(scan.json.backendFiles).toBeGreaterThan(50);
    expect(scan.json.backendRoutes).toBeGreaterThan(100);
    expect(scan.json.frontendFiles).toBeGreaterThan(10);
    expect(scan.json.frontendCalls).toBeGreaterThan(50);
  });

  it('没有「前端在调、后端无路由、且无开关守卫」的端点', () => {
    expect(scan.json.missing, `以下端点点了就 404：\n${detail(scan.json.missing)}`).toEqual([]);
    expect(scan.code).toBe(0);
  });

  it('后端 FEATURE_* 主动 hard 404 的前缀，前端全部有开关守卫', () => {
    expect(scan.json.gated, `以下端点后端已 404、前端却没守卫：\n${detail(scan.json.gated)}`).toEqual([]);
  });
});

describe('API 契约扫描 · 分类逻辑夹具回归', () => {
  let dir = '';
  let scan: { code: number; json: ScanResult };

  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'lingxi-apiscan-'));
    mkdirSync(path.join(dir, 'src'), { recursive: true });
    mkdirSync(path.join(dir, 'web'), { recursive: true });

    // 入口：一个 from 导入 + 一个裸副作用导入（回归点 b）
    writeFileSync(
      path.join(dir, 'index.ts'),
      ["import { register } from './src/routes.js';", "import './src/side-effect-routes.js';", ''].join('\n'),
    );

    // 后端：两个真路由 + 一个被 FEATURE_* 硬 404 的前缀 /api/legacy
    writeFileSync(
      path.join(dir, 'src/routes.ts'),
      [
        'export function register(app: any) {',
        "  app.get('/api/ok', (_q: any, s: any) => s.json({ ok: true }));",
        "  app.post('/api/items/:id/like', (_q: any, s: any) => s.json({ ok: true }));",
        "  app.use(['/api/legacy', '/api/legacy/*'], (_q: any, s: any) => { s.status(404).json({ ok: false }); });",
        '}',
        '',
      ].join('\n'),
    );

    // 只被裸副作用导入拉起的路由文件：必须算「可达」，否则 /api/side 会被误报成缺失
    writeFileSync(
      path.join(dir, 'src/side-effect-routes.ts'),
      [
        'export function registerSide(app: any) {',
        "  app.get('/api/side', (_q: any, s: any) => s.json({ ok: true }));",
        '}',
        '',
      ].join('\n'),
    );

    // 前端：覆盖 命中 / 拼接前缀 / 已守卫 / 未守卫 / 真缺失 / 箭头函数 六类
    writeFileSync(
      path.join(dir, 'web/app.js'),
      [
        'async function loadOk() {',
        "  return api('/api/ok', 'GET');",
        '}',
        '',
        'async function loadSide() {',
        "  return api('/api/side', 'GET');", // 只由副作用导入挂载 → 不该报缺失
        '}',
        '',
        'async function likeItem(id) {',
        "  return api('/api/items/' + id + '/like', 'POST');", // 拼接前缀 → 不该报缺失
        '}',
        '',
        '// 回归点 a：守卫在函数顶部，中间夹着「长得像函数起点的普通赋值」',
        'async function publishLegacy() {',
        "  if (!featOn('legacy')) return toast('disabled');",
        "  const title = document.getElementById('t').value.trim();",
        "  const tags = (document.getElementById('tags')?.value || '').split(',').map((s) => s.trim()).filter(Boolean);",
        '  if (!title) return;',
        "  return api('/api/legacy/publish', 'POST', { title, tags });",
        '}',
        '',
        'async function guardedOne() {',
        "  if (!featOn('legacy')) return null;",
        "  return api('/api/legacy/a', 'GET');",
        '}',
        '',
        '// 守卫属于上一个函数，不能传染到这个函数',
        'async function notGuarded() {',
        "  return api('/api/legacy/b', 'GET');",
        '}',
        '',
        'async function listLegacy() {',
        "  return api('/api/legacy/list', 'GET');",
        '}',
        '',
        'const loadArrow = async () => {',
        "  if (!featOn('legacy')) return null;",
        "  return api('/api/legacy/arrow', 'GET');",
        '};',
        '',
        'function callGhost() {',
        "  return api('/api/ghost', 'GET');",
        '}',
        '',
        "const ghostArrow = () => api('/api/ghost2', 'GET');",
        '',
      ].join('\n'),
    );

    scan = runScan(dir);
  });

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('真缺失的端点被准确报出（missing）', () => {
    expect(paths(scan.json.missing)).toEqual(['/api/ghost', '/api/ghost2']);
  });

  it('后端硬 404 且前端无守卫的端点被准确报出（gated）', () => {
    expect(paths(scan.json.gated)).toEqual(['/api/legacy/b', '/api/legacy/list']);
  });

  it('函数顶部有开关守卫的调用被识别为已守卫（guarded），即使中间夹着形似函数起点的赋值', () => {
    expect(paths(scan.json.guarded)).toEqual(['/api/legacy/a', '/api/legacy/arrow', '/api/legacy/publish']);
  });

  it('真实存在的路由、拼接前缀、副作用导入挂载的路由都不会被误报', () => {
    for (const p of ['/api/ok', '/api/items', '/api/side']) {
      expect(paths(scan.json.missing), `${p} 被误报成缺失`).not.toContain(p);
      expect(paths(scan.json.gated), `${p} 被误报成 gated`).not.toContain(p);
      expect(paths(scan.json.guarded), `${p} 被误报成 guarded`).not.toContain(p);
    }
  });

  it('存在 missing 时退出码为 1（可作为 CI 门禁）', () => {
    expect(scan.code).toBe(1);
  });
});
