#!/usr/bin/env node
// 版本副本同步：把仓库根 version.txt（唯一事实源）逐字节复制到所有对外副本。
//
// 用法：
//   node scripts/sync-version-copies.mjs            # 有漂移就整份覆盖同步（npm run version:sync）
//   node scripts/sync-version-copies.mjs --check    # 只检查、不写入，有漂移 exit 1（npm run version:check，已接入 npm run verify）
//
// 背景（2026-12-28，v2.0.57）：发版时的一次性 bump 脚本只把各副本第 1 行改成新版本号，
// sha256 / size / built 三行仍是上一轮构建的旧值（web/public/version.txt 停在 12-25 的占位
// 时间，根目录已是 12-28 的真实构建），CI 的 version-consistency 测试因此红灯。
// 教训：副本不该「逐行改」，只该「整份复制」——任何只改第 1 行的脚本都会留下这种漂移。
// 契约由 src/tests/version-consistency.test.ts 锁定；本脚本是它的配套工具，不替代测试。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = 'version.txt';
// 测试要求必须存在的副本；web/version.txt 不存在时跳过（历史上 bump 脚本列过它，仓库里从未落盘）。
const REQUIRED_COPIES = ['web/public/version.txt', 'deploy/site/version.txt'];
const OPTIONAL_COPIES = ['web/version.txt'];

const checkOnly = process.argv.includes('--check');

// 先校验事实源本身：格式不对就拒绝扩散（fail-closed），避免把坏文件复制成三份。
const srcBuf = fs.readFileSync(path.join(ROOT, SRC));
const lines = srcBuf.toString('utf8').split(/\r?\n/).filter((l) => l.length > 0);
const FORMAT = [
  [/^\d+\.\d+\.\d+$/, 'version (x.y.z)'],
  [/^sha256: [0-9a-f]{64}$/, 'sha256: <64 hex>'],
  [/^size: \d+$/, 'size: <bytes>'],
  [/^built: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, 'built: <RFC3339 UTC>'],
];
const badLine = FORMAT.findIndex(([re], i) => !re.test(lines[i] ?? ''));
if (lines.length !== FORMAT.length || badLine !== -1) {
  console.error(`[version] ${SRC} 格式不合法（第 ${badLine + 1} 行应为 ${FORMAT[badLine]?.[1] ?? ''}），拒绝同步`);
  process.exit(2);
}
console.log(`[version] 源 ${SRC}: v${lines[0]} sha256 ${lines[1].slice(8, 24)}… size ${lines[2].slice(6)} built ${lines[3].slice(7)}`);

// 检查模式：drift = 发现的漂移数；同步模式：fixed = 已修复数。failed 两种模式都算失败（缺副本 / 写失败）。
let drift = 0, fixed = 0, failed = 0;
// 漂移提示按字段逐行对比：副本常常版本号相同、只有 sha256/size/built 不同，只报版本号看不出差别。
const FIELDS = ['version', 'sha256', 'size', 'built'];
const diffText = (cur, src) => {
  const a = cur.toString('utf8').split(/\r?\n/), b = src.toString('utf8').split(/\r?\n/);
  const out = [];
  for (let i = 0; i < FIELDS.length; i++) {
    if ((a[i] ?? '') !== (b[i] ?? '')) {
      // 行本身形如 "built: 2026-…"，去掉同名字段前缀，避免提示里出现 "built: built: …"
      const strip = (t) => ((t ?? '').startsWith(`${FIELDS[i]}: `) ? t.slice(FIELDS[i].length + 2) : (t ?? '(缺失)'));
      out.push(`${FIELDS[i]}: ${strip(a[i])} -> ${strip(b[i])}`);
    }
  }
  return out.join('；') || '换行符/尾部空白';
};
for (const rel of [...REQUIRED_COPIES, ...OPTIONAL_COPIES]) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) {
    if (REQUIRED_COPIES.includes(rel)) {
      console.error(`[version] 缺少必需副本 ${rel}`);
      failed++;
    } else {
      console.log(`[version] 跳过不存在的可选副本 ${rel}`);
    }
    continue;
  }
  const cur = fs.readFileSync(abs);
  if (cur.equals(srcBuf)) {
    console.log(`[version] 一致 ${rel}`);
    continue;
  }
  if (checkOnly) {
    drift++;
    console.error(`[version] 漂移 ${rel}（${diffText(cur, srcBuf)}）`);
  } else {
    try {
      fs.writeFileSync(abs, srcBuf);
      fixed++;
      console.log(`[version] 已同步 ${rel}（${diffText(cur, srcBuf)}，整份覆盖）`);
    } catch (e) {
      failed++;
      console.error(`[version] 写入失败 ${rel}：${e.message}`);
    }
  }
}

if (failed) {
  console.error(`[version] 失败：${failed} 个副本缺失或无法写入`);
  process.exit(1);
}
if (drift) {
  console.error(`[version] 检查失败：${drift} 个副本存在漂移，运行 npm run version:sync 修复`);
  process.exit(1);
}
console.log(`[version] ${checkOnly ? '检查通过' : `同步完成（修复 ${fixed} 个）`}：${REQUIRED_COPIES.length} 个必需副本均与根 ${SRC} 逐字节一致`);
