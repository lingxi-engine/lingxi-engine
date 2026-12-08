#!/usr/bin/env node
/**
 * audit-dead-routes.cjs —— 扫描 src/routes/ 下「写好但从未挂载」的路由文件
 *
 * 背景（2026-12-05）：/api/admin/dashboard、/api/admin/usage 等端点早已写在
 * src/routes/admin.ts 里，但 index.ts 从未 import 它 —— 管理页点「概览/用量」直接 404。
 * 同类问题在 auth-main.ts / auth.ts / chat.ts / lan.ts / workflow.ts 上重复出现。
 *
 * 2026-12-08 修正与加固：
 *   1. 匹配前剥离注释 —— 注释里写 `import './routes/admin.js'` 不再被当成真实挂载；
 *   2. 入口集合扩展到 src/platform-server.ts（平台服务器也会挂路由）；
 *   3. 检测到「动态拼接 import」时明确告警：死文件清单可能不完整，需人工复核；
 *   4. ⚠️ 修正过时结论：这些文件里的 sql.js 风格 API（.step() / .getAsObject()）
 *      **并非直接不可用** —— db.ts 的 makeStatementCompat() 提供了 bind/step/getAsObject/free
 *      兼容壳，src/ 下共 20 个非测试源文件都在依赖它（见 src/tests/sqljs-compat-contract.test.ts）。
 *      真正的风险是「壳被清理 → 整片 500」，而不是「挂载即崩」。
 *      但死文件若要接线，仍需逐条确认鉴权（index.ts 的 /api/admin/* 走 adminAuth，
 *      死文件里的 router 自身不含鉴权）。
 *
 * 用法：node scripts/audit-dead-routes.cjs [--json]
 * 退出码：0 = 无死文件；1 = 发现死文件（可挂到 CI / pre-commit）
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ROUTES_DIR = path.join(ROOT, 'src', 'routes');
const SQ = String.fromCharCode(39);
const DQ = String.fromCharCode(34);
const BT = String.fromCharCode(96);

// 真正会把路由挂到 Express app 上的入口文件
const ENTRY_FILES = new Set(['index.ts', 'src/platform-server.ts', 'src/routes/index.ts']);

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (e.name.endsWith('.ts') || e.name.endsWith('.tsx')) out.push(p);
  }
  return out;
}

/**
 * 去掉注释，避免「注释里写着 import './routes/admin.js'」被当成真实挂载。
 * 只做保守剥离：整行注释直接丢弃；行内 // 仅在该行不含任何引号时截断
 * （避免误伤 'https://...' 这类字符串里的双斜杠）。
 */
function stripComments(text) {
  return text
    .split('\n')
    .map((line) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return '';
      const i = line.indexOf('//');
      if (i > -1 && !line.includes(SQ) && !line.includes(DQ) && !line.includes(BT)) {
        return line.slice(0, i);
      }
      return line;
    })
    .join('\n');
}

const sources = [
  ...walk(path.join(ROOT, 'src')),
  path.join(ROOT, 'index.ts'),
  path.join(ROOT, 'platform-server.ts'),
].filter((f) => fs.existsSync(f));

// 原始文本用于动态 import 探测；剥离注释后的文本用于引用匹配
const rawTexts = new Map(sources.map((f) => [f, fs.readFileSync(f, 'utf8').replace(/\r/g, '')]));
const texts = new Map([...rawTexts].map(([f, t]) => [f, stripComments(t)]));

// 动态拼接 import：import(`./${name}.js`) / import('./' + name)
const DYNAMIC_IMPORT = /import\s*\(\s*(`[^`]*\$\{|['"]\s*\.{0,2}\/?['"]\s*\+)/;
const dynamicImportFiles = [...rawTexts]
  .filter(([, t]) => DYNAMIC_IMPORT.test(t))
  .map(([f]) => path.relative(ROOT, f).replace(/\\/g, '/'));

const routeFiles = fs.readdirSync(ROUTES_DIR).filter((f) => f.endsWith('.ts'));
const rows = [];

for (const f of routeFiles) {
  const base = f.replace(/\.ts$/, '');
  const self = path.join(ROUTES_DIR, f);
  const selfText = rawTexts.get(self) || '';
  // 任何文件里出现 routes/<base>' 或 ./<base>' 都算「被引用」（已剥离注释）
  const re = new RegExp('(routes/|\\./)' + base + '(\\.js)?[' + SQ + DQ + ']', 'g');
  const refs = [];
  for (const [g, t] of texts) {
    if (g === self) continue;
    const m = t.match(re);
    if (m) refs.push({ file: path.relative(ROOT, g).replace(/\\/g, '/'), count: m.length });
  }
  const mountedByEntry = refs.some((r) => ENTRY_FILES.has(r.file));
  const sqlJs =
    (selfText.match(/getAsObject/g) || []).length + (selfText.match(/\.step\(/g) || []).length;
  rows.push({
    file: f,
    lines: selfText.split('\n').length,
    sqlJsApiCalls: sqlJs,
    referencedBy: refs,
    status: refs.length === 0 ? 'dead' : mountedByEntry ? 'mounted' : 'referenced-not-mounted',
  });
}

const dead = rows.filter((r) => r.status === 'dead');
const partial = rows.filter((r) => r.status === 'referenced-not-mounted');
const mounted = rows.filter((r) => r.status === 'mounted');

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ total: rows.length, mounted, dead, partial, dynamicImportFiles }, null, 2));
} else {
  console.log(`路由文件 ${rows.length} 个：已挂载 ${mounted.length}，完全无引用 ${dead.length}，被引用但未在入口挂载 ${partial.length}`);
  console.log('');
  console.log('已挂载（' + [...ENTRY_FILES].join(' / ') + '）:');
  mounted.forEach((r) => console.log(`  ✅ ${r.file.padEnd(24)} ${String(r.lines).padStart(6)} 行`));
  console.log('');
  console.log('完全无引用（死文件，建议删除或补挂载）:');
  dead.forEach((r) =>
    console.log(`  ❌ ${r.file.padEnd(24)} ${String(r.lines).padStart(6)} 行${r.sqlJsApiCalls ? `  ⚠ sql.js 风格 API ${r.sqlJsApiCalls} 处` : ''}`),
  );
  console.log('');
  console.log('被其他文件引用、但未在入口挂载（需人工确认）:');
  partial.forEach((r) =>
    console.log(`  ⚠ ${r.file.padEnd(24)} ${String(r.lines).padStart(6)} 行  <- ${r.referencedBy.map((x) => x.file).join(', ')}`),
  );
  console.log('');
  console.log(`死代码合计 ${dead.reduce((s, r) => s + r.lines, 0)} 行；其中含 sql.js 风格 API 的文件 ${dead.filter((r) => r.sqlJsApiCalls).length} 个`);
  console.log('提示：sql.js 风格 API 依赖 db.ts 的 makeStatementCompat() 兼容壳（当前可用），');
  console.log('      接线前仍需逐条确认鉴权 —— 死文件里的 router 自身不含 adminAuth。');
  if (dynamicImportFiles.length) {
    console.log('');
    console.log('⚠ 检测到动态拼接 import，以上清单可能不完整，请人工复核:');
    dynamicImportFiles.forEach((f) => console.log(`  - ${f}`));
  }
}

process.exit(dead.length > 0 ? 1 : 0);
