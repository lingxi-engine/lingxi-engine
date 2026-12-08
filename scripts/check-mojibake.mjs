#!/usr/bin/env node
/**
 * check-mojibake.mjs —— 检测源码里「UTF-8 被当成 GBK 读写」造成的乱码
 *
 * 背景（2026-12-08）：src/core/ws-handler.ts 与 index.ts 各有一行注释被写坏成
 *   `// 鈹€鈹€ AI 浣跨敤鏉冩巿...`
 * （原始字节 E2 94 80 被 GBK 解码成「鈹€」后再以 UTF-8 存回文件）。
 * 这类损坏不影响编译，但注释彻底不可读，也说明某个编辑/写文件环节的编码配置有问题。
 *
 * 判定规则：单行内出现 >= 2 个「可疑字符」即算乱码。
 * 可疑字符 = UTF-8 中文/标点被 GBK 解码后的典型产物，在正常中文里极罕见。
 *
 * 用法：node scripts/check-mojibake.mjs [--json]
 * 退出码：0 = 干净；1 = 发现乱码
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 用码点构造，避免本文件自身出现这些字符而被误扫
const SUSPECT_CODEPOINTS = [
  0x9225, 0x9286, 0x9432, 0x93cc, 0x9422, 0x93b5, 0x95ff, 0x946a, 0x9427, 0x935c, 0x9382,
  0x93b8, 0x675e, 0x95c4, 0x9381, 0x93ba, 0x95b4, 0x95ab, 0x9389, 0x8930, 0x9353, 0x93ac,
  0x9388, 0x741a, 0x941e, 0x93b0,
];
const SUSPECT_RE = new RegExp(
  '[' + SUSPECT_CODEPOINTS.map((c) => String.fromCharCode(c)).join('') + ']',
  'g',
);

const SCAN_DIRS = ['src', 'scripts', 'tests', 'web', 'config'];
const SCAN_FILES = ['index.ts', 'package.json', 'tsconfig.json'];
const EXT = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.html', '.css', '.json']);
// 自身与同类检测脚本、以及构建产物跳过（脚本内含特征字符属正常）
const SKIP_RE = /node_modules|[\\/]\.git[\\/]|check-mojibake|check-html-encoding|[\\/]dist[\\/]|[\\/]coverage[\\/]/;

function* walk(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else yield p;
  }
}

const files = [];
for (const d of SCAN_DIRS) {
  const abs = path.join(ROOT, d);
  if (fs.existsSync(abs)) files.push(...walk(abs));
}
for (const f of SCAN_FILES) {
  const abs = path.join(ROOT, f);
  if (fs.existsSync(abs)) files.push(abs);
}

const findings = [];
for (const abs of files) {
  if (!EXT.has(path.extname(abs).toLowerCase())) continue;
  const rel = path.relative(ROOT, abs).replace(/\\/g, '/');
  if (SKIP_RE.test(rel)) continue;
  let text;
  try {
    text = fs.readFileSync(abs, 'utf8');
  } catch {
    continue;
  }
  text.split(/\r?\n/).forEach((line, i) => {
    const hits = line.match(SUSPECT_RE);
    if (hits && hits.length >= 2) {
      findings.push({
        file: rel,
        line: i + 1,
        hits: hits.length,
        sample: line.trim().slice(0, 120),
      });
    }
  });
}

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ scanned: files.length, findings }, null, 2));
} else {
  console.log(`扫描 ${files.length} 个文件，乱码行 ${findings.length} 处`);
  for (const f of findings) {
    console.log(`  ❌ ${f.file}:${f.line}（${f.hits} 个可疑字符）`);
    console.log(`     ${f.sample}`);
  }
  if (findings.length) {
    console.log('');
    console.log('修复方法（Windows PowerShell）：');
    console.log('  $gbk=[System.Text.Encoding]::GetEncoding(936)');
    console.log('  [System.Text.Encoding]::UTF8.GetString($gbk.GetBytes($乱码行))  # 还原成原文');
  }
}

process.exit(findings.length > 0 ? 1 : 0);
