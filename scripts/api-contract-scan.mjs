#!/usr/bin/env node
/**
 * 前后端 API 契约扫描（v2）
 *   1) 从生产入口（index.ts 等）出发做 import 可达性分析，只认「真正被加载」的后端文件；
 *   2) 抽取后端注册的 HTTP 路由（app./router. 的 get/post/put/delete/patch/use）；
 *   3) 抽取前端（web/、index.html）里 fetch/api()/axios/EventSource/WebSocket 调用的路径；
 *   4) 报告「前端在调、后端没有任何路由能匹配」的端点 —— 这些是点了就 404 的功能。
 *
 * v2 相比 v1 的两点改进：
 *   - 拼接前缀：api('/api/friends/' + id) 这类只取到前缀的调用，按「后端是否有该前缀下的路由」判定，
 *     不再误报成缺失（v1 把 /api/friends、/api/approval 都报成缺失，实际是误报）。
 *   - 前端守卫识别：调用点上方 5 行内出现 featOn()/FEATURES. 视为「已被功能开关守卫」，
 *     单独归类为提示项，不算缺陷。
 *
 * 分类：
 *   ❌ missing        前端在调、后端无路由、且前端没有开关守卫   → 退出码 1
 *   ⚠️ gated          后端被 FEATURE_* 主动 hard 404，但前端没守卫 → 提示
 *   ℹ️ guarded        前端已有开关守卫（后端路由不存在/已退役）    → 提示
 *
 * 用法：node scripts/api-contract-scan.mjs [--json] [--verbose]
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, posix, dirname } from 'node:path';

const ENTRY_POINTS = ['index.ts', 'src/cli/chat.ts', 'src/mobile/index.ts', 'src/mesh-platform.ts', 'src/platform-server.ts'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', '.git', 'tests', '__tests__']);
const FRONTEND_DIRS = ['web'];
const FRONTEND_ROOT_FILES = ['index.html'];
const FRONTEND_EXT = /\.(html|js|mjs|ts|tsx|vue)$/;
const GUARD_RE = /featOn\s*\(|FEATURES\s*[.[]/;
const GUARD_LOOKBACK = 5;
// 函数起点：function 声明 / export function / const f = function / const f = (…) => / const f = x =>
// 注意：不能只匹配 `const x = (`，否则 `const tags = (dom.value||'')` 这类普通赋值会被误判成函数起点。
const FN_START_RE = /^\s{0,4}(?:export\s+)?(?:default\s+)?(?:async\s+)?function\b|^\s{0,4}(?:const|let|var)\s+[\w$]+\s*=\s*(?:async\s*)?(?:function\b|(?:\([^)]*\)|[\w$]+)\s*=>)/;
const FN_LOOKBACK = 200;
/**
 * 判断某个调用是否被功能开关守卫：
 * 从调用行往上找最近的函数定义起点，函数体内（到调用行为止）出现 featOn()/FEATURES. 即视为已守卫。
 * 找不到函数起点时，退化为「调用点上方 GUARD_LOOKBACK 行」。
 */
function isGuarded(lines, line) {
  const idx = line - 1;
  let start = Math.max(0, idx - GUARD_LOOKBACK);
  for (let i = idx; i >= Math.max(0, idx - FN_LOOKBACK); i--) {
    if (FN_START_RE.test(lines[i])) { start = i; break; }
  }
  return GUARD_RE.test(lines.slice(start, idx + 1).join('\n'));
}

const entries = ENTRY_POINTS.filter((f) => existsSync(f));

/* ───────── 1. 后端可达文件 ───────── */
const srcFiles = [];
(function walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name).replace(/\\/g, '/');
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      walk(p);
    } else if (/\.tsx?$/.test(e.name) && !/\.d\.ts$/.test(e.name)) {
      srcFiles.push(p);
    }
  }
})('src');

function resolveSpec(spec, from) {
  if (!spec.startsWith('.')) return null;
  const base = posix.normalize(posix.join(dirname(from), spec)).replace(/\.js$/, '');
  for (const ext of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
    const c = base + ext;
    if (srcFiles.includes(c)) return c;
  }
  return null;
}

const reachable = new Set();
const queue = [...entries];
while (queue.length) {
  const f = queue.pop();
  if (reachable.has(f)) continue;
  reachable.add(f);
  let src = '';
  try { src = readFileSync(f, 'utf8'); } catch { continue; }
  // 2026-12-08: 补上裸副作用导入 `import "./x"`（旧正则只认 from/import()/require()，
  // 导致 src/ai/ai-metrics.ts 这类被副作用导入拉起的模块被误判成「不可达/死代码」）。
  const re = /(?:from\s*|import\s*\(\s*|require\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm;
  let m;
  while ((m = re.exec(src))) {
    const t = resolveSpec(m[1], f);
    if (t && !reachable.has(t)) queue.push(t);
  }
}

/* ───────── 2. 后端路由 ───────── */
const ROUTE_RE = /\b(?:app|router|r|server)\s*\.\s*(get|post|put|delete|patch|all|use)\s*\(\s*(['"`])([^'"`]+)\2/g;
const mountPrefixes = new Set(['/api']);
/** @type {{method:string,path:string,file:string,line:number}[]} */
const backendRoutes = [];
/** 被 FEATURE_* 开关主动 hard-404 的前缀（index.ts 里的 app.use([...], 404) 数组） */
const gatedPrefixes = new Set();

for (const f of [...reachable]) {
  let src = '';
  try { src = readFileSync(f, 'utf8'); } catch { continue; }
  let m;
  ROUTE_RE.lastIndex = 0;
  while ((m = ROUTE_RE.exec(src))) {
    const method = m[1];
    const p = m[3];
    if (!p.startsWith('/')) continue;
    const line = src.slice(0, m.index).split('\n').length;
    backendRoutes.push({ method, path: p, file: f, line });
    if (method === 'use' && /^\/api(\/[a-z0-9-]+)?$/i.test(p)) mountPrefixes.add(p);
  }
  // app.use(['/api/market', '/api/market/*', ...], 404 handler)
  const gatedRe = /app\.use\(\s*\[([^\]]+)\]\s*,\s*\([^)]*\)\s*=>\s*\{[^}]*status\(404\)/g;
  while ((m = gatedRe.exec(src))) {
    for (const lit of m[1].matchAll(/(['"])([^'"]+)\1/g)) {
      const g = lit[2].replace(/\/?\*+$/, '');
      if (g.startsWith('/api')) gatedPrefixes.add(g);
    }
  }
}

// 生成可匹配的候选路径：绝对 /api/... 直接用；相对路径挂到所有 mount 前缀下
const candidatePaths = new Set();
for (const r of backendRoutes) {
  if (r.path.startsWith('/api') || r.path.startsWith('/ws')) {
    candidatePaths.add(r.path);
  } else if (r.path.startsWith('/')) {
    for (const pre of mountPrefixes) candidatePaths.add((pre === '/' ? '' : pre) + r.path);
  }
}

function toRegex(routePath) {
  const esc = routePath
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\\\*\\\*/g, '.*')
    .replace(/\\\*/g, '[^/]*')
    .replace(/:[A-Za-z0-9_]+/g, '[^/]+');
  return new RegExp('^' + esc + '/?$');
}
const backendMatchers = [...candidatePaths].map((p) => ({ p, re: toRegex(p) }));
const candidateList = [...candidatePaths];

function matchesBackend(path, isPrefix) {
  if (backendMatchers.some((b) => b.re.test(path))) return true;
  if (!isPrefix) return false;
  const pre = path.replace(/\/+$/, '');
  return candidateList.some((p) => p === pre || p.startsWith(pre + '/'));
}

/* ───────── 3. 前端调用 ───────── */
const frontendFiles = [];
for (const d of FRONTEND_DIRS) {
  if (!existsSync(d)) continue;
  (function walk(dir) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name).replace(/\\/g, '/');
      if (e.isDirectory()) { if (SKIP_DIRS.has(e.name)) continue; walk(p); }
      else if (FRONTEND_EXT.test(e.name)) frontendFiles.push(p);
    }
  })(d);
}
for (const f of FRONTEND_ROOT_FILES) if (existsSync(f)) frontendFiles.push(f);

const CALL_RE = /\b(?:fetch|api|apiCall|apiFetch|apiGet|apiPost|apiPut|apiDelete|apiRequest|jsonFetch|sendJSON|http|httpGet|httpPost|request|EventSource|WebSocket|new\s+WebSocket|axios\s*\.\s*(?:get|post|put|delete|patch)|api\s*\.\s*(?:get|post|put|delete|patch))\s*\(\s*([^;]{0,240}?)[,)]/g;
const LITERAL_RE = /(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;

/** @type {{path:string,file:string,line:number,isPrefix:boolean,guarded:boolean}[]} */
const frontendCalls = [];
for (const f of frontendFiles) {
  let src = '';
  try { src = readFileSync(f, 'utf8'); } catch { continue; }
  const lines = src.split('\n');
  let m;
  CALL_RE.lastIndex = 0;
  while ((m = CALL_RE.exec(src))) {
    const args = m[1];
    const line = src.slice(0, m.index).split('\n').length;
    const guarded = isGuarded(lines, line);
    LITERAL_RE.lastIndex = 0;
    let lit;
    while ((lit = LITERAL_RE.exec(args))) {
      let raw = lit[2].trim();
      if (!raw) continue;
      const hasTpl = /\$\{/.test(raw);
      raw = raw.replace(/\$\{[^}]*\}/g, ':param'); // 模板字符串里的 ${...} 当作路径参数
      if (!raw.startsWith('/')) continue;
      const isPrefix = !hasTpl && /\/$/.test(raw); // 字面量以 / 结尾 → 后面在拼接
      const clean = raw.split('?')[0].split('#')[0].replace(/\/+$/, '') || '/';
      if (!clean.startsWith('/api') && !clean.startsWith('/ws')) continue;
      frontendCalls.push({ path: clean, file: f, line, isPrefix, guarded });
    }
  }
}

/* ───────── 4. 比对 ───────── */
const uniqueCalls = new Map();
for (const c of frontendCalls) {
  if (!uniqueCalls.has(c.path)) uniqueCalls.set(c.path, { ...c, hits: [] });
  const u = uniqueCalls.get(c.path);
  u.hits.push(`${c.file}:${c.line}`);
  if (c.guarded) u.guarded = true;
  if (c.isPrefix) u.isPrefix = true;
}

const missing = [];
const gated = [];
const guardedList = [];
for (const [, c] of uniqueCalls) {
  if (matchesBackend(c.path, c.isPrefix)) continue;
  const isGated = [...gatedPrefixes].some((g) => c.path === g || c.path.startsWith(g + '/'));
  if (c.guarded) guardedList.push(c);
  else if (isGated) gated.push(c);
  else missing.push(c);
}
for (const arr of [missing, gated, guardedList]) arr.sort((a, b) => a.path.localeCompare(b.path));

const verbose = process.argv.includes('--verbose');
const fmtHits = (d) =>
  verbose ? d.hits.join(', ') : d.hits.slice(0, 3).join(', ') + (d.hits.length > 3 ? ` …(+${d.hits.length - 3})` : '');

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({
    entries,
    backendFiles: reachable.size,
    backendRoutes: backendRoutes.length,
    mountPrefixes: [...mountPrefixes],
    gatedPrefixes: [...gatedPrefixes],
    frontendFiles: frontendFiles.length,
    frontendCalls: uniqueCalls.size,
    missing,
    gated,
    guarded: guardedList,
  }, null, 2));
} else {
  console.log(`后端可达文件: ${reachable.size} | 路由注册: ${backendRoutes.length} | 挂载前缀: ${[...mountPrefixes].join(', ')}`);
  console.log(`前端文件: ${frontendFiles.length} | 唯一 API 调用路径: ${uniqueCalls.size}`);
  if (guardedList.length) {
    console.log(`\nℹ️ 已被前端功能开关守卫的调用（${guardedList.length} 个，后端已退役，预期不发请求）：`);
    for (const d of guardedList) console.log(`  ${d.path}\n      ← ${fmtHits(d)}`);
  }
  if (gated.length) {
    console.log(`\n⚠️ 后端 FEATURE_* 主动 404、前端却没守卫（${gated.length} 个）：`);
    for (const d of gated) console.log(`  ${d.path}\n      ← ${fmtHits(d)}`);
  }
  if (missing.length) {
    console.log(`\n❌ 前端在调、后端无匹配路由（${missing.length} 个）：`);
    for (const d of missing) console.log(`  ${d.path}${d.isPrefix ? '（拼接前缀）' : ''}\n      ← ${fmtHits(d)}`);
  } else {
    console.log('\n✅ 没有发现真正缺失的端点');
  }
}

process.exit(missing.length ? 1 : 0);
