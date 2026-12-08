// 垃圾文件门禁：CI/提交前检查源码与静态目录是否混入备份/临时文件（防止 .~N~ / .bak / 探针脚本回潮）
// 用法: node scripts/check-junk.cjs
//
// 2026-12-09 新增 web/ 规则（零容忍）：
//   背景 —— web/ 会被 index.ts 的 `app.use(express.static(join(process.cwd(), 'web')))`
//   整目录对外提供。历史上多次排查会话在 web/ 里直接写 `_probe_*.txt` / `_audit_probe*.cjs`
//   / `_patch_img.cjs` 这类一次性脚本与输出（本次清出 11 个，共约 150 KB），
//   它们既是仓库噪音，也会被公网直接下载到（源码结构 dump、待修补丁全文）。
//   旧门禁只扫 src/ + index.ts + package.json，web/ 完全没人管，所以能长期躺着。
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const SCAN = [path.join(ROOT, 'src'), path.join(ROOT, 'index.ts'), path.join(ROOT, 'package.json')];

const junkRe = /~[0-9]+~$|\.bak([.\-]|$)|\.rollback-|\.func$/i;
const found = [];

function walk(d, dep = 0) {
  if (dep > 6) return;
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (['node_modules', '.git', '_junk_archive_20260824'].includes(e.name)) continue;
    const f = path.join(d, e.name);
    if (e.isDirectory()) walk(f, dep + 1);
    else if (junkRe.test(e.name)) found.push(path.relative(ROOT, f));
  }
}
for (const root of SCAN) {
  if (fs.existsSync(root)) {
    if (fs.statSync(root).isDirectory()) walk(root);
    else if (junkRe.test(path.basename(root))) found.push(path.basename(root));
  }
}

/* ── web/ 静态目录：一次性脚本 / 输出 / 备份 零容忍 ── */
const WEB_DIR = path.join(ROOT, 'web');
// 允许存在的例外（真实被页面或部署流程使用的文件）
const WEB_ALLOW = new Set([
  path.join('web', 'public', 'version.txt'), // 部署版本标记，install.sh / 站点索引会读
  path.join('web', 'manifest.json'),          // PWA manifest
]);
// 禁止出现在静态目录里的扩展名（一次性脚本、输出转储、备份、补丁残留）
const WEB_BAD_EXT = /\.(cjs|mjs|ts|tsx|ps1|sh|bat|cmd|bak|log|orig|rej|tmp|swp|txt)$/i;
const webFound = [];

function walkWeb(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const f = path.join(d, e.name);
    if (e.isDirectory()) { walkWeb(f); continue; }
    const rel = path.relative(ROOT, f);
    if (WEB_ALLOW.has(rel)) continue;
    const base = e.name;
    if (base.startsWith('_') || base.startsWith('.') || WEB_BAD_EXT.test(base) || junkRe.test(base)) {
      webFound.push(rel);
    }
  }
}
if (fs.existsSync(WEB_DIR)) walkWeb(WEB_DIR);

if (found.length) {
  console.error(`❌ 发现 ${found.length} 个垃圾文件（src/index.ts/package.json），请清理：`);
  found.slice(0, 30).forEach(f => console.error('  ' + f));
}
if (webFound.length) {
  console.error(`❌ web/ 静态目录发现 ${webFound.length} 个不应公开的文件（会被 express.static 直接暴露）：`);
  webFound.slice(0, 30).forEach(f => console.error('  ' + f));
  console.error('   排查用的一次性脚本/输出请写到 tmp/ 或 workspace/，不要放进 web/。');
}
if (found.length || webFound.length) process.exit(1);

console.log('✅ 源码目录与 web/ 静态目录均干净，无备份/临时/探针文件混入');
