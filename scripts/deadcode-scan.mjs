#!/usr/bin/env node
/**
 * 死代码扫描：从生产入口出发做静态 import 可达性分析，
 * 列出 src/ 下「没有任何生产代码能引用到」的 .ts/.tsx 文件。
 *
 * 用法：node scripts/deadcode-scan.mjs [--json] [--include-tests]
 * 退出码：0 = 无死模块；1 = 发现死模块（便于挂进 CI / 守卫测试）
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, posix, dirname } from 'node:path';

const ENTRY_POINTS = [
  'index.ts',
  'src/cli/chat.ts',
  'src/mobile/index.ts',
  'src/mesh-platform.ts',
  'src/platform-server.ts',
];

const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', '.git']);
const TEST_DIRS = new Set(['tests', '__tests__']);

const entries = ENTRY_POINTS.filter((f) => existsSync(f));

/** @type {string[]} */
const all = [];
(function walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name).replace(/\\/g, '/');
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      walk(p);
    } else if (/\.tsx?$/.test(e.name)) {
      all.push(p);
    }
  }
})('src');

const srcFiles = all.filter((f) => !f.split('/').some((seg) => TEST_DIRS.has(seg)));
const reachable = new Set();

/**
 * 剥离 JS/TS 注释，避免「被注释掉的 import」被当成有效引用（假阴性）。
 * 2026-12-09 新增：此前 `// import { x } from './old.js'` 这类注释会被正则命中，
 * 导致真正无人引用的模块被判为可达。
 *
 * 保守实现：块注释整体移除；行注释仅当 `//` 位于单/双引号之外时才截断，
 * 以免误伤字符串里的 URL（https://...）。
 */
function stripComments(code) {
  const noBlock = code.replace(/\/\*[\s\S]*?\*\//g, '');
  return noBlock
    .split('\n')
    .map((line) => {
      let inSingle = false;
      let inDouble = false;
      for (let i = 0; i < line.length - 1; i++) {
        const ch = line[i];
        if (ch === "'" && !inDouble) inSingle = !inSingle;
        else if (ch === '"' && !inSingle) inDouble = !inDouble;
        else if (ch === '/' && line[i + 1] === '/' && !inSingle && !inDouble) return line.slice(0, i);
      }
      return line;
    })
    .join('\n');
}

/** 把 import specifier 解析成 src 下的真实文件路径 */
function resolveSpec(spec, from) {
  if (!spec.startsWith('.')) return null;
  const base = posix.normalize(posix.join(dirname(from), spec)).replace(/\.js$/, '');
  for (const ext of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
    const candidate = base + ext;
    if (srcFiles.includes(candidate)) return candidate;
  }
  return null;
}

const queue = [...entries];
while (queue.length) {
  const f = queue.pop();
  if (reachable.has(f)) continue;
  reachable.add(f);
  let src = '';
  try { src = readFileSync(f, 'utf8'); } catch { continue; }
  src = stripComments(src);
  // 2026-12-08: 补上裸副作用导入 `import "./x"` —— 旧正则只认 from/import()/require()，
  // 把 src/ai/model-health.ts 里 `import "./ai-metrics.js"` 拉起的模块误判成死代码。
  const re = /(?:from\s*|import\s*\(\s*|require\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm;
  let m;
  while ((m = re.exec(src))) {
    const t = resolveSpec(m[1], f);
    if (t && !reachable.has(t)) queue.push(t);
  }
}

const dead = srcFiles.filter((f) => !reachable.has(f)).sort();

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ entries, total: srcFiles.length, reachable: reachable.size, dead }, null, 2));
} else {
  console.log(`入口: ${entries.join(', ')}`);
  console.log(`src 生产文件: ${srcFiles.length} | 可达: ${reachable.size} | 不可达: ${dead.length}`);
  if (dead.length) {
    console.log('--- 不可达模块（疑似死代码） ---');
    for (const f of dead) {
      let lines = 0;
      try { lines = readFileSync(f, 'utf8').split('\n').length; } catch {}
      console.log(`  ${f}  (${lines} 行)`);
    }
  } else {
    console.log('✅ 没有发现不可达模块');
  }
}

process.exit(dead.length ? 1 : 0);
