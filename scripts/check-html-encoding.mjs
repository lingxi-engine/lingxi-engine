#!/usr/bin/env node
// 中文乱码守卫：检出 web/ 下 HTML/JS 的典型 GBK-mojibake（UTF-8 字节被按 GBK 解码）
// 背景：2026-11-30 手改 web/index.html 时用错编码，100+ 处中文变「鐏电妧」「鈺愨晲」，
// 页面标题显示「鐏电妧寮曟搸」。此脚本作为发布前门禁。
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';

const ROOTS = ['web'];
const EXT = new Set(['.html', '.js', '.css']);

// 典型 mojibake 字符集（GBK 误解 UTF-8 的高频产物）
const MOJI = /[鈺鐨銆涓鏄璇噺鐐娴鐘鐜鐠锛楂鎬уけ瀹灏辨鍒楄鎿嶄綔浣犱簡鍦ㄦ槸璁剧疆鐢ㄦ埛鍚嶇О鏃犳硶鍔犺浇瓒呮椂閿欒鍚庣鐐归€夋嫨纭璁や笅杞芥洿鏂鐗堟湰缁撴灉]\u3400-\u4dbf\ue000-\uf8ff\ufffd/;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (EXT.has(extname(name))) out.push(p);
  }
  return out;
}

let bad = 0;
for (const root of ROOTS) {
  for (const file of walk(root)) {
    const text = readFileSync(file, 'utf8');
    const lines = text.split('\n');
    const hits = [];
    lines.forEach((l, i) => {
      // 单行出现 >=2 个 mojibake 特征才算（单字可能误报）
      const m = l.match(new RegExp(MOJI.source, 'g'));
      if (m && m.length >= 2) hits.push(`    ${i + 1}: ${l.trim().slice(0, 100)}`);
    });
    if (hits.length) {
      console.error(`[MOJIBAKE] ${file} (${hits.length} 行)`);
      hits.slice(0, 5).forEach(h => console.error(h));
      if (hits.length > 5) console.error(`    ...还有 ${hits.length - 5} 行`);
      bad += hits.length;
    }
  }
}

if (bad) {
  console.error(`\n✗ 发现 ${bad} 行中文乱码。文件必须保存为 UTF-8 且保留原有 CRLF。`);
  console.error('  修复参考：git show HEAD:<file> 取出干净版本，只把真实新增内容合进去。');
  process.exit(1);
}
console.log('✓ HTML/JS/CSS 编码检查通过：无中文乱码');
