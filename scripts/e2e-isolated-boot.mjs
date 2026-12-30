// 隔离实例启动自检：确认 --data-dir / DATA_DIR 真的生效（不污染仓库 data/main.db）
// 用法: node scripts/e2e-isolated-boot.mjs [port]
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.argv[2] || 3477);
const dataDir = path.join(ROOT, '.e2e-dual', `iso-boot-${PORT}`);
const logFile = path.join(ROOT, '.e2e-dual', `iso-boot-${PORT}.log`);
const tsxCli = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

if (existsSync(dataDir)) rmSync(dataDir, { recursive: true, force: true });
mkdirSync(dataDir, { recursive: true });

const out = [];
const child = spawn(process.execPath, [tsxCli, 'index.ts', '--port', String(PORT), '--data-dir', dataDir], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(PORT),
    DATA_DIR: dataDir,
    LINGXI_DATA_DIR: dataDir,
    NODE_ENV: 'test',
    JWT_SECRET: 'e2e-iso-boot-secret',
    LAN_SECRET: 'e2e-iso-boot-lan',
    LAN_DISCOVERY_PORT: String(PORT + 40000),
  },
});
const push = (d) => { const s = d.toString(); out.push(s); writeFileSync(logFile, out.join(''), 'utf8'); };
child.stdout.on('data', push);
child.stderr.on('data', push);

const killTree = () => { try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {} };

let up = false;
for (let i = 0; i < 60; i++) {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/health`);
    if (r.status === 200) { up = true; break; }
  } catch {}
  await new Promise(r => setTimeout(r, 1000));
}

const { createRequire } = await import('node:module');
const require2 = createRequire(import.meta.url);
let usersInIso = -1, usersInRepo = -1;
if (up) {
  try {
    const D = require2('better-sqlite3');
    const isoDb = path.join(dataDir, 'main.db');
    if (existsSync(isoDb)) {
      const d = new D(isoDb, { readonly: true });
      usersInIso = d.prepare('select count(*) c from users').get().c;
      d.close();
    }
    const repoDb = path.join(ROOT, 'data', 'main.db');
    if (existsSync(repoDb)) {
      const d2 = new D(repoDb, { readonly: true });
      usersInRepo = d2.prepare('select count(*) c from users').get().c;
      d2.close();
    }
  } catch (e) { console.log('DB 检查失败:', e.message); }
}

killTree();
const log = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
const dirLine = (log.split(/\r?\n/).find(l => l.includes('数据目录:')) || '(未找到数据目录行)').trim();
console.log('health up:', up);
console.log('数据目录行:', dirLine);
console.log('iso main.db 存在:', existsSync(path.join(dataDir, 'main.db')), '| iso users:', usersInIso, '| repo users(未变即为不污染):', usersInRepo);
console.log('结论:', dirLine.includes(dataDir) ? 'OK --data-dir 生效' : 'FAIL --data-dir 未生效');
