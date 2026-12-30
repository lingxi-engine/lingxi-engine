/**
 * 重复路由扫描：找出同一 (method, path) 被注册多次的情况。
 * 重复注册 = Express 先到先得，后者永远不生效（漂移类 bug 的温床）。
 * 用法: node scripts/dup-route-scan.mjs [--json]
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(process.argv[1], '../..');
const FILES = ['index.ts'];
function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.ts$/.test(e.name) && !/\.d\.ts$/.test(e.name)) FILES.push(p);
  }
}
walk(path.join(ROOT, 'src'));

const RE = /\b(?:app|router|r|route)\s*\.\s*(get|post|put|patch|delete|all|use)\s*\(\s*['"`]([^'"`]+)['"`]/g;
const hits = new Map();
for (const rel of FILES) {
  const abs = path.isAbsolute(rel) ? rel : path.join(ROOT, rel);
  if (!fs.existsSync(abs)) continue;
  const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
  lines.forEach((line, i) => {
    RE.lastIndex = 0;
    let m;
    while ((m = RE.exec(line))) {
      const method = m[1].toUpperCase();
      let p = m[2];
      if (method === 'USE') continue;
      if (!p.startsWith('/api')) continue;
      p = p.replace(/\/+$/, '');
      const key = `${method} ${p}`;
      if (!hits.has(key)) hits.set(key, []);
      hits.get(key).push(`${path.relative(ROOT, abs)}:${i + 1}`);
    }
  });
}

const dups = [...hits.entries()].filter(([, v]) => v.length > 1);
console.log(`扫描 ${FILES.length} 个文件，/api 路由 ${hits.size} 条，重复 ${dups.length} 组`);
for (const [key, v] of dups) {
  console.log(`\n  ${key}`);
  v.forEach((x) => console.log(`      - ${x}`));
}
process.exitCode = 0;
