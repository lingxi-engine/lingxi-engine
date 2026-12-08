#!/usr/bin/env node
/**
 * 前后端 API 一致性检查：找出前端会调用、但后端没有注册（=> 404）的端点。
 *
 * 背景（2026-12-04）：/api/admin/dashboard 等只存在于从未挂载的死文件里，
 * web/admin.html 直接 404，整个管理后台进不去（P0）。同类风险仍在：
 * src/routes/ 下有 21 个死文件定义了 290 条不会上线的路由。
 *
 * 做法：
 *   1) 从 index.ts + 被它 import 的路由模块里提取「活路由」路径（含 app./router. 前缀）
 *   2) 从 web/ 与 mobile-app/ 的 html/js 里提取前端调用的 /api/... 路径
 *   3) 差集 = 404 候选（再做前缀/参数归一化，避免误报）
 *
 * 用法：node scripts/api-404-scan.mjs [--json]
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const JSON_OUT = process.argv.includes('--json');
const SKIP_DIRS = /node_modules|[\\/]dist[\\/]|[\\/]\.git[\\/]|coverage|[\\/]workspace[\\/]|_appcheck|[\\/]tests?[\\/]/;

function walk(dir, acc = [], exts = /\.(ts|tsx|js|mjs|cjs|html|vue|jsx)$/) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP_DIRS.test(p)) walk(p, acc, exts); }
    else if (exts.test(e.name)) acc.push(p);
  }
  return acc;
}
const rel = (f) => path.relative(ROOT, f).replace(/\\/g, '/');

/** 归一化：把 :param / ${x} / 具体 ID 统一成 *，去掉 query */
function norm(p) {
  let s = p.split('?')[0].split('#')[0].trim();
  s = s.replace(/\$\{[^}]*\}/g, '*');          // 模板插值
  s = s.replace(/:[A-Za-z0-9_]+/g, '*');        // express :param
  s = s.replace(/\*+/g, '*');
  s = s.replace(/\/+$/, '') || '/';
  return s;
}

/** 路径匹配：支持后端有 :param 而前端写死 ID 的情况 */
function match(frontPath, backPath) {
  if (frontPath === backPath) return true;
  const f = frontPath.split('/');
  const b = backPath.split('/');
  if (f.length !== b.length) return false;
  return f.every((seg, i) => seg === b[i] || b[i] === '*' || f[i] === '*');
}

// ── 1) 活路由 ──
const entry = path.join(ROOT, 'index.ts');
const entryText = fs.readFileSync(entry, 'utf8');

// 收集 index.ts 里 import 的本项目模块（活模块）
const liveModules = new Set([entry]);
const reImp = /from\s+['"](\.[^'"]+)['"]/g;
let m;
while ((m = reImp.exec(entryText))) {
  const base = path.resolve(path.dirname(entry), m[1].replace(/\.js$/, ''));
  for (const cand of [base + '.ts', base + '.tsx', path.join(base, 'index.ts')]) {
    if (fs.existsSync(cand)) { liveModules.add(cand); break; }
  }
}

const ROUTE_RE = /\b(?:app|router|r)\.(get|post|put|delete|patch|all)\s*\(\s*['"`]([^'"`]+)['"`]/g;
const liveRoutes = new Map(); // normPath -> [method, file]
for (const f of liveModules) {
  const text = fs.readFileSync(f, 'utf8');
  let mm;
  while ((mm = ROUTE_RE.exec(text))) {
    const p = norm(mm[2]);
    if (!liveRoutes.has(p)) liveRoutes.set(p, []);
    liveRoutes.get(p).push(`${mm[1].toUpperCase()} ${rel(f)}`);
  }
}

// 动态注册（如 app.use('/api/x', router)）也算活前缀
const MOUNT_RE = /\bapp\.use\s*\(\s*['"`]([^'"`]+)['"`]/g;
const mounts = [];
while ((m = MOUNT_RE.exec(entryText))) mounts.push(norm(m[1]));

// ── 2) 前端调用 ──
const frontDirs = ['web', 'mobile-app', 'app', 'site'].map((d) => path.join(ROOT, d)).filter((d) => fs.existsSync(d));
const frontFiles = frontDirs.flatMap((d) => walk(d));
const frontCalls = new Map(); // normPath -> Set(file)
const FRONT_RE = /['"`](\/api\/[A-Za-z0-9_\-./${}:*]+)['"`]/g;
const FRONT_RE2 = /(?:fetch|axios\.(get|post|put|delete|patch)|api\.(get|post|put|delete))\s*\(\s*[`'"]([^`'"]+)[`'"]/g;
for (const f of frontFiles) {
  let text;
  try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
  let mm;
  while ((mm = FRONT_RE.exec(text))) {
    const p = norm(mm[1]);
    if (!p.startsWith('/api/')) continue;
    if (!frontCalls.has(p)) frontCalls.set(p, new Set());
    frontCalls.get(p).add(rel(f));
  }
  while ((mm = FRONT_RE2.exec(text))) {
    const raw = mm[3];
    if (!raw.includes('/api/')) continue;
    const p = norm(raw.slice(raw.indexOf('/api/')));
    if (!frontCalls.has(p)) frontCalls.set(p, new Set());
    frontCalls.get(p).add(rel(f));
  }
}

// ── 3) 差集 ──
const missing = [];
for (const [p, callers] of frontCalls) {
  const hit = [...liveRoutes.keys()].some((bp) => match(p, bp)) ||
    mounts.some((mp) => p === mp || p.startsWith(mp + '/'));
  if (!hit) missing.push({ path: p, callers: [...callers] });
}
missing.sort((a, b) => b.callers.length - a.callers.length);

if (JSON_OUT) {
  console.log(JSON.stringify({
    liveRouteCount: liveRoutes.size,
    liveModules: [...liveModules].map(rel),
    frontCallCount: frontCalls.size,
    missing,
  }, null, 2));
} else {
  console.log(`活路由: ${liveRoutes.size} 条（来自 ${liveModules.size} 个活模块）`);
  console.log(`前端调用: ${frontCalls.size} 个不同路径（来自 ${frontFiles.length} 个前端文件）`);
  console.log(`\n=== 前端调用但后端未注册（404 候选）: ${missing.length} 个 ===`);
  for (const x of missing) {
    console.log(`\n${x.path}`);
    for (const c of x.callers.slice(0, 4)) console.log(`    ← ${c}`);
    if (x.callers.length > 4) console.log(`    ← …另 ${x.callers.length - 4} 处`);
  }
}
