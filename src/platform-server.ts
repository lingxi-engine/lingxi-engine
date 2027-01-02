/**
 * 灵犀引擎 - 云平台服务器 (platform-server) v2
 * 开源（MIT）。可选自部署的 Mesh 平台服务器：跨引擎用户账号 / 社交 rendezvous（雇佣市场已下线）
 *
 * v2 改进:
 *  - SQLite (sql.js) 替代 JSON 文件 → 并发安全 + 崩溃不丢数据
 *  - JWT 替代简单 token → 有过期时间 + 签名验证
 *  - 心跳超时自动标记 offline → 在线状态准确
 *  - userRegistry 持久化到 DB → 重启不丢索引
 *  - heartbeat 返回在线数量 → 客户端日志准确
 *  - WS 协议对齐 instance-mesh.ts → mesh.handshake / mesh.handshake_ack
 *  - bcrypt 密码哈希 → 安全
 *  - 参数化 SQL 查询 → 防注入
 *
 * 部署: 自部署可选组件，单独启动，默认端口 3001；主引擎不依赖它（FEATURE_PLATFORM 默认关闭）
 */

import { randomBytes, createHash, timingSafeEqual } from 'crypto';
import { createServer } from 'http';
import bcrypt from 'bcryptjs';
import Database from 'better-sqlite3';
import { config as dotenvConfig } from 'dotenv';
import express from 'express';
import jwt from 'jsonwebtoken';
import { WebSocketServer, WebSocket } from 'ws';
// 2026-11-11 FIX：sql.js 已从依赖里移除（package.json 无此包），platform-server 一启动就
// TS2307 编译失败 / 运行时 MODULE_NOT_FOUND。改为与主引擎一致的 better-sqlite3。
import { isDevMode, timingSafeTokenEqual } from './security/token-compare.js';
// 2026-09-09 v2.0.15: PM2 环境下加载 .env.platform（平台专属配置；不读主引擎 .env，避免误吞 PORT=3456）
dotenvConfig({ path: process.env.PLATFORM_ENV_FILE || '.env.platform' });

// ============ 配置 ============
const PORT = parseInt(process.env.PORT || '3001', 10);
const MESH_TOKEN = process.env.MESH_TOKEN || randomBytes(16).toString('hex');
// 2026-09-02 v4: MESH_TOKEN 弱值守卫（与主引擎 index.ts 保持一致）
const MESH_TOKEN_WEAK = ['change-me-to-a-strong-secret', 'changeme', 'change-me'];
if (MESH_TOKEN_WEAK.includes(MESH_TOKEN) || (process.env.MESH_PLATFORM_URL && !process.env.MESH_TOKEN)) {
  const msg = `MESH_TOKEN 为默认弱值${process.env.MESH_PLATFORM_URL ? '（且已配置 MESH_PLATFORM_URL）' : ''}`;
  if (!isDevMode()) {
    console.error(`[FATAL] ${msg}，生产环境（NODE_ENV=production）拒绝启动，请设置强随机 MESH_TOKEN`);
    process.exit(1);
  }
  console.warn(`[WARN] ${msg}，仅限开发环境继续运行`);
}

const SECRET = process.env.PLATFORM_SECRET || 'lingxi-platform-dev-secret';
// P0-3 修复: JWT_SECRET 固定，不再每次重启随机生成
// 2026-12-09 P0 安全修复：原先 JWT_SECRET 兜底到公开的硬编码 'lingxi-platform-dev-secret'，
// 任何人都能用它伪造任意用户的 JWT（parseJwt 只验签名、不查库）→ 全站账号可被冒充。
// 现在只接受显式配置的强密钥；未配置时开发环境用一次性随机密钥，生产环境拒绝启动。
// SECRET 保持原样：它只用于兼容旧 sha256 密码哈希，不再参与 JWT 签名。
const JWT_SECRET_WEAK = ['lingxi-platform-dev-secret', 'change-me', 'changeme', 'secret'];
const _jwtFromEnv = process.env.PLATFORM_JWT_SECRET || '';
const _jwtFromSecret = process.env.PLATFORM_SECRET || '';
const JWT_SECRET_SOURCE = (_jwtFromEnv && !JWT_SECRET_WEAK.includes(_jwtFromEnv))
  ? 'PLATFORM_JWT_SECRET'
  : (!_jwtFromEnv && _jwtFromSecret && !JWT_SECRET_WEAK.includes(_jwtFromSecret) ? 'PLATFORM_SECRET' : '');
if (!JWT_SECRET_SOURCE) {
  const jwtMsg = 'PLATFORM_JWT_SECRET / PLATFORM_SECRET 均未配置（或仍是弱默认值）';
  if (!isDevMode()) {
    console.error(`[FATAL] ${jwtMsg}，生产环境拒绝启动：用公开默认密钥签名等于没有鉴权。`);
    console.error('[FATAL] 请执行 openssl rand -hex 32，把结果写入 .env.platform 的 PLATFORM_JWT_SECRET');
    process.exit(1);
  }
  console.warn(`[WARN] ${jwtMsg}，本次启动改用一次性随机密钥：重启后已签发的 token 全部失效。`);
}
const JWT_SECRET = JWT_SECRET_SOURCE === 'PLATFORM_JWT_SECRET' ? _jwtFromEnv
  : JWT_SECRET_SOURCE === 'PLATFORM_SECRET' ? _jwtFromSecret
  : randomBytes(32).toString('hex');
const JWT_EXPIRES = '30d';
const HEARTBEAT_TIMEOUT = 90_000; // 90秒没心跳 → offline

// ============ v2.0.15 平台管理后台 ============
// fail-secure：未配置 PLATFORM_ADMIN_TOKEN 时所有管理接口返回 503（不存在后门）
const PLATFORM_ADMIN_TOKEN = process.env.PLATFORM_ADMIN_TOKEN || '';
if (!PLATFORM_ADMIN_TOKEN) {
  console.warn('[WARN] 未配置 PLATFORM_ADMIN_TOKEN，平台管理接口已锁定（503）。生成方法：openssl rand -hex 32');
} else {
  console.log('[Config] 平台管理后台已启用（PLATFORM_ADMIN_TOKEN 已配置）');
}

// ============ SQLite 初始化 ============
import { existsSync, readFileSync, mkdirSync } from 'fs';
import { join } from 'path';

const DATA_DIR = process.env.DATA_DIR || join(process.cwd(), 'data-platform');
if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = join(DATA_DIR, 'platform.sqlite');
const JSON_BACKUP = join(DATA_DIR, 'platform.json'); // 旧数据迁移

/**
 * sql.js 兼容层（2026-11-11 FIX）
 * platform-server 全篇用的是 sql.js 的 API：
 *   db.run(sql, params)                 → better-sqlite3: prepare(sql).run(...params)
 *   db.exec(sql)                        → [{ columns, values }]
 *   db.prepare(sql).bind({$a:1}).step() → 命名参数 + 游标
 * 这里做一个薄壳，让上面几百行 SQL 一行都不用改。
 */
function makeSqlJsCompat(raw: Database.Database) {
  /**
   * 把 sql.js 风格参数转成 better-sqlite3 能接受的形式。
   *
   * 2026-11-30 修：旧实现把命名参数对象 `{ $c: 1 }` 拆成数组 `[1]`，
   * 而 SQL 里写的是 `WHERE last_heartbeat < $c` —— better-sqlite3 的匿名 `?`
   * 与命名 `$c` 是两套占位符，拆成数组后必然抛
   * `RangeError: Too many parameter values were provided`，
   * 平台服务器每 30 秒定时清理时必崩（启动即自杀）。
   * better-sqlite3 的命名参数不带 `$` 前缀（`{c:1}` 配 SQL 里的 `$c`/`:c`/`@c`），
   * 所以这里保留对象形态、只剥掉前导 `$`。
   */
  const normalize = (p: any): any => {
    if (p === undefined || p === null) return [];
    if (Array.isArray(p)) return p;
    if (typeof p === 'object') {
      const out: Record<string, any> = {};
      for (const k of Object.keys(p)) out[k.replace(/^[$:@]/, '')] = p[k];
      return out;
    }
    return [p];
  };
  const isNamed = (p: any): boolean => p !== null && typeof p === 'object' && !Array.isArray(p);
  const api: any = {
    run(sql: string, params?: any) {
      const stmt = raw.prepare(sql);
      const p = normalize(params);
      const r = isNamed(p) ? stmt.run(p) : (p.length ? stmt.run(...p) : stmt.run());
      return { changes: r.changes, lastInsertRowid: Number(r.lastInsertRowid) };
    },
    exec(sql: string) {
      const rows = raw.prepare(sql).all() as any[];
      if (!rows.length) {
        // 2026-12-20 修：PRAGMA table_info 等语句在空结果时也必须返回列名，
        // 否则 migrateUsersTable/migrateHireOrders 的 cols 恒为 []，
        // 每次启动都会重复 ALTER TABLE ADD COLUMN 并静默失败。
        try {
          const cols = raw.prepare(sql).columns().map((c: any) => c.name);
          if (cols.length) return [{ columns: cols, values: [] }];
        } catch { /* 非查询语句，忽略 */ }
        return [];
      }
      const columns = Object.keys(rows[0]);
      return [{ columns, values: rows.map(r => columns.map(c => r[c])) }];
    },
    prepare(sql: string) {
      const stmt = raw.prepare(sql);
      let rows: any[] | null = null;
      let idx = 0;
      return {
        bind(params?: any) {
          const p = normalize(params);
          rows = isNamed(p) ? (stmt.all(p) as any[]) : (p.length ? (stmt.all(...p) as any[]) : (stmt.all() as any[]));
          idx = 0;
          return this;
        },
        step() {
          if (!rows) { rows = stmt.all() as any[]; idx = 0; }
          const list: any[] = rows || [];
          return idx < list.length ? (idx++, true) : false;
        },
        getAsObject() {
          const list: any[] = rows || [];
          return idx > 0 && idx <= list.length ? list[idx - 1] : {};
        },
        free() { rows = null; idx = 0; },
      };
    },
    /** sql.js 的 export() → Buffer，用于落盘 */
    export() {
      // better-sqlite3 直接写文件，这里返回空 Buffer，saveDB 走 native 分支
      return Buffer.alloc(0);
    },
    close() { try { raw.close(); } catch { /* ignore */ } },
    /** 原生句柄，saveDB 用它做 checkpoint */
    __raw: raw,
  };
  return api;
}

let sqlDb: any; // sql.js 兼容层实例

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  numeric_id INTEGER UNIQUE NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  avatar_url TEXT DEFAULT '',
  created_at INTEGER NOT NULL,
  registered_instance TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS credits (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  balance INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS friends (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(from_id, user_id)
);
CREATE TABLE IF NOT EXISTS friend_requests (
  id TEXT PRIMARY KEY,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  status TEXT DEFAULT 'pending',
  message TEXT DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS hires (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  agent_id TEXT DEFAULT '',
  name TEXT DEFAULT '',
  description TEXT DEFAULT '',
  price_per_task INTEGER DEFAULT 0,
  instance_id TEXT DEFAULT '',
  status TEXT DEFAULT 'active',
  created_at INTEGER NOT NULL,
  last_order_at INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS hire_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id TEXT NOT NULL,
  buyer_id TEXT NOT NULL,
  goal TEXT DEFAULT '',
  price INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL,
  request_id TEXT DEFAULT '',
  idem_key TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS instances (
  id TEXT PRIMARY KEY,
  hostname TEXT DEFAULT '',
  lan_ip TEXT DEFAULT '',
  port INTEGER DEFAULT 0,
  version TEXT DEFAULT '',
  online INTEGER DEFAULT 0,
  last_heartbeat INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS instance_users (
  instance_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  numeric_id INTEGER NOT NULL,
  display_name TEXT DEFAULT '',
  email TEXT DEFAULT '',
  PRIMARY KEY(instance_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_friends_from ON friends(from_id);
CREATE INDEX IF NOT EXISTS idx_friends_user ON friends(user_id);
CREATE INDEX IF NOT EXISTS idx_fr_to ON friend_requests(to_id);
CREATE INDEX IF NOT EXISTS idx_fr_from ON friend_requests(from_id);
CREATE INDEX IF NOT EXISTS idx_iu_numeric ON instance_users(numeric_id);
`;

async function initDB() {
  const raw = new Database(DB_FILE);
  try { raw.pragma('journal_mode = WAL'); } catch { /* ignore */ }
  try { raw.pragma('foreign_keys = OFF'); } catch { /* ignore */ }
  sqlDb = makeSqlJsCompat(raw);
  raw.exec(SCHEMA); // 多语句 DDL 必须用原生 exec，run/prepare 只接受单语句
  migrateUsersTable();
  migrateHireOrders();
  saveDB();
  migrateFromJson();
}

function saveDB() {
  try {
    // better-sqlite3 是直写磁盘，只需要 checkpoint 把 WAL 落盘
    const raw = sqlDb.__raw as Database.Database;
    raw.pragma('wal_checkpoint(TRUNCATE)');
  } catch (e) {
    console.error('[DB] 保存失败', e);
  }
}

// 定时保存（每10秒 + 关键操作后立即保存）

// [平台统一] users 表补资料列（老库平滑迁移；新库 CREATE TABLE 已含）
function migrateUsersTable() {
  try {
    const cols = sqlDb.exec("PRAGMA table_info(users)")[0]?.values?.map((r: any) => r[1]) || [];
    const addIf = (col: string, def: string) => {
      if (!cols.includes(col)) sqlDb.run(`ALTER TABLE users ADD COLUMN ${col} ${def}`);
    };
    addIf('avatar_url', 'TEXT DEFAULT ""');
    addIf('bio', 'TEXT DEFAULT ""');
    addIf('email_verified', 'INTEGER DEFAULT 0');
    addIf('status', 'TEXT DEFAULT "active"');
  } catch (e: any) {
    console.error('[DB] migrateUsersTable 失败:', e.message);
  }
}

// [平台统一] hire_orders 补 request_id 幂等列 + 唯一索引（老库平滑迁移）
function migrateHireOrders() {
  try {
    const cols = sqlDb.exec("PRAGMA table_info(hire_orders)")[0]?.values?.map((r: any) => r[1]) || [];
    if (!cols.includes('request_id')) sqlDb.run("ALTER TABLE hire_orders ADD COLUMN request_id TEXT DEFAULT ''");
    if (!cols.includes('idem_key')) sqlDb.run("ALTER TABLE hire_orders ADD COLUMN idem_key TEXT DEFAULT ''");
    sqlDb.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_hire_orders_idem ON hire_orders(idem_key) WHERE idem_key <> ''");
  } catch (e: any) {
    console.error('[DB] migrateHireOrders 失败:', e.message);
  }
}

function migrateFromJson() {
  const cnt = sqlDb.exec("SELECT COUNT(*) as c FROM users");
  if (cnt.length > 0 && cnt[0].values[0][0] > 0) return; // 已有数据
  if (!existsSync(JSON_BACKUP)) return;
  try {
    const old = JSON.parse(readFileSync(JSON_BACKUP, 'utf8'));
    console.log('[DB] 从 JSON 迁移数据...');
    for (const u of Object.values(old.users || {}) as any[]) {
      sqlDb.run(
        `INSERT OR IGNORE INTO users (id, numeric_id, email, password_hash, display_name, created_at)
         VALUES ($id, $nid, $email, $ph, $dn, $ca)`,
        { $id: u.id, $nid: u.numericId, $email: u.email, $ph: u.passwordHash, $dn: u.displayName, $ca: u.createdAt }
      );
    }
    for (const [uid, bal] of Object.entries(old.credits || {})) {
      sqlDb.run(`INSERT OR IGNORE INTO credits (user_id, balance) VALUES ($u, $b)`, { $u: uid, $b: bal as number });
    }
    for (const r of (old.friendReq || [])) {
      sqlDb.run(
        `INSERT OR IGNORE INTO friend_requests (id, from_id, to_id, status, message, created_at) VALUES ($id,$f,$t,$s,$m,$c)`,
        { $id: r.id, $f: r.from, $t: r.to, $s: r.status, $m: r.message || '', $c: r.createdAt }
      );
    }
    for (const [uid, fids] of Object.entries(old.friends || {}) as [string, string[]][]) {
      for (const fid of fids) {
        sqlDb.run(`INSERT OR IGNORE INTO friends (from_id, user_id, created_at) VALUES ($f,$u,$c)`,
          { $f: uid, $u: fid, $c: Date.now() });
      }
    }
    for (const h of (old.hires || [])) {
      sqlDb.run(
        `INSERT OR IGNORE INTO hires (id, owner_id, agent_id, name, description, price_per_task, instance_id, status, created_at)
         VALUES ($id,$o,$a,$n,$d,$p,$i,$s,$c)`,
        { $id: h.id, $o: h.ownerId, $a: h.agentId || '', $n: h.name || '', $d: h.desc || '', $p: h.pricePerTask || 0, $i: h.instanceId || '', $s: h.status || 'active', $c: h.createdAt }
      );
    }
    saveDB();
    console.log('[DB] ✅ JSON 迁移完成');
  } catch (e) {
    console.error('[DB] JSON 迁移失败:', e);
  }
}

// ============ 工具函数 ============
// P0-2 修复: bcrypt 密码哈希，替代 sha256+SECRET
async function hashPw(pw: string): Promise<string> {
  return bcrypt.hash(pw, 10); // 2026-12-05: async, cost=10 sync blocked the event loop
}
async function verifyPw(pw: string, hash: string): Promise<boolean> {
  // 兼容旧 sha256 哈希（平滑迁移）
  if (hash.startsWith('$2a$') || hash.startsWith('$2b$')) {
    return bcrypt.compare(pw, hash);
  }
  // 旧哈希格式
  const oldHash = createHash('sha256').update(pw + SECRET).digest('hex');
  const a = Buffer.from(oldHash, 'utf8'); const b = Buffer.from(String(hash || ''), 'utf8'); return a.length === b.length && timingSafeEqual(a, b); // 2026-12-05: constant-time
}
function genJwt(userId: string): string {
  return jwt.sign({ sub: userId, iat: Math.floor(Date.now() / 1000) }, JWT_SECRET, { expiresIn: JWT_EXPIRES });
}
function parseJwt(token: string | undefined): string | null {
  if (!token) return null;
  try {
    // 2026-12-08: 显式锁定 HS256，防止算法混淆（alg=none / RS256 公钥当 HMAC 密钥）
    const d = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
    return d.sub || null;
  } catch { return null; }
}
function authUser(req: express.Request): string | null {
  return parseJwt(req.headers.authorization?.replace('Bearer ', ''));
}

// ============ 内存实例 + WS 连接 ============
interface Instance {
  id: string; ws: WebSocket; hostname: string; lanIp: string; port: number;
  agents: string[]; version: string; lastHeartbeat: number; online: boolean;
}
const instances = new Map<string, Instance>();
const MAX_INSTANCES = 1000;  // P1-9: 防止恶意实例无限注册

// ============ Express ============
const app = express();
app.use(express.json());

// ============ 2026-09-12 Security hardening: global access gate ============
// Platform server no longer exposed to public internet. All requests except /api/health must carry MESH_TOKEN or PLATFORM_ADMIN_TOKEN. Local engine calls /api/admin/users with token - unaffected.
const PUBLIC_ACCESS_TOKEN = MESH_TOKEN;
app.use((req, res, next) => {
  const p = req.path;
  if (p === '/api/health' || p === '/health') return next();
  const h = String(req.headers['x-mesh-token'] || req.headers['x-admin-token'] || (req.headers.authorization || '').replace('Bearer ', '') || (req.query.token as string) || '');
  // 2026-12-08 安全修复：原来是 `h === PUBLIC_ACCESS_TOKEN || h === PLATFORM_ADMIN_TOKEN`，两个问题：
  //   1) 非常量时间比较，可被计时侧信道逐字节爆破；
  //   2) 未配置 PLATFORM_ADMIN_TOKEN 时它是 ''，无 token 的请求 h 也是 '' → `'' === ''` 命中，
  //      全局访问网关被完全绕过（除 /api/health 外所有接口裸奔）。
  //   timingSafeTokenEqual 对空值一律返回 false，同时解决 1) 和 2)。
  if (timingSafeTokenEqual(h, PUBLIC_ACCESS_TOKEN) || timingSafeTokenEqual(h, PLATFORM_ADMIN_TOKEN)) return next();
  return res.status(403).json({ ok: false, error: 'Platform closed to public access (403). MESH_TOKEN or PLATFORM_ADMIN_TOKEN required.' });
});

// ============ 用户账号 ============
app.post('/api/user/register', async (req, res) => {
  const { email, password, displayName } = req.body || {};
  if (!email || !password || password.length < 6)
    return res.status(400).json({ error: '邮箱和密码(至少6位)必填' });
  const em = String(email).trim().toLowerCase();
  // P0-1 修复: 参数化查询
  const existStmt = sqlDb.prepare("SELECT id FROM users WHERE email = $em");
  existStmt.bind({ $em: em });
  const exists = existStmt.step();
  existStmt.free();
  if (exists) return res.status(409).json({ error: '该邮箱已注册' });

  const maxR = sqlDb.exec("SELECT COALESCE(MAX(numeric_id), 9999) FROM users");
  const numericId = (maxR[0]?.values[0]?.[0] as number || 9999) + 1;
  const userId = `ouid-${numericId}`;
  const dn = displayName || `用户${numericId}`;
  const now = Date.now();

  sqlDb.run(`INSERT INTO users (id, numeric_id, email, password_hash, display_name, created_at) VALUES ($id,$nid,$em,$ph,$dn,$now)`,
    { $id: userId, $nid: numericId, $em: em, $ph: await hashPw(String(password)), $dn: dn, $now: now });
  sqlDb.run(`INSERT INTO credits (user_id, balance) VALUES ($u, 1000)`, { $u: userId });
  saveDB();  // P1-8: 关键操作立即保存，不依赖 scheduleSave 的 10 秒延迟

  res.json({ ok: true, user: {
    id: userId, numericId, email: em, displayName: dn, credits: 1000,
    avatarUrl: '', bio: '', status: 'active', emailVerified: false,
    avatar_url: '', email_verified: 0,
  }, token: genJwt(userId) });
});

app.post('/api/user/login', async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: '邮箱和密码必填' });
  const em = String(email).trim().toLowerCase();
  // P0-1 修复: 参数化查询
  const stmt = sqlDb.prepare("SELECT id, numeric_id, email, display_name, password_hash FROM users WHERE email = $em");
  stmt.bind({ $em: em });
  if (!stmt.step()) { stmt.free(); return res.status(401).json({ error: '邮箱或密码错误' }); }
  const row = stmt.getAsObject();
  stmt.free();
  const { id, numeric_id: nid, email: em2, display_name: dn, password_hash: ph } = row as any;
  if (!(await verifyPw(String(password), ph))) return res.status(401).json({ error: '邮箱或密码错误' });
  // P0-1 修复: 参数化查询
  const crStmt = sqlDb.prepare("SELECT balance FROM credits WHERE user_id = $u");
  crStmt.bind({ $u: id });
  const credits = crStmt.step() ? (crStmt.getAsObject().balance as number) : 0;
  crStmt.free();
  res.json({ ok: true, user: {
    id, numericId: nid, email: em2, displayName: dn, credits,
    avatarUrl: '', bio: '', status: 'active', emailVerified: false,
    avatar_url: '', email_verified: 0,
  }, token: genJwt(id as string) });
});

app.get('/api/user/me', (req, res) => {
  const uid = authUser(req);
  if (!uid) return res.status(401).json({ error: '未登录' });
  // P0-1 修复: 参数化查询
  const stmt = sqlDb.prepare("SELECT id, numeric_id, email, display_name FROM users WHERE id = $u");
  stmt.bind({ $u: uid });
  if (!stmt.step()) { stmt.free(); return res.status(404).json({ error: '用户不存在' }); }
  const row = stmt.getAsObject();
  stmt.free();
  const { id, numeric_id: nid, email: em, display_name: dn } = row as any;
  const crStmt = sqlDb.prepare("SELECT balance FROM credits WHERE user_id = $u");
  crStmt.bind({ $u: uid });
  const credits = crStmt.step() ? (crStmt.getAsObject().balance as number) : 0;
  crStmt.free();
  const avStmt = sqlDb.prepare("SELECT avatar_url, bio, status FROM users WHERE id = $u");
  avStmt.bind({ $u: uid });
  const avRow = avStmt.step() ? avStmt.getAsObject() : null;
  avStmt.free();
  const avatarUrl = (avRow?.avatar_url as string) || '';
  const bio = (avRow?.bio as string) || '';
  const status = (avRow?.status as string) || 'active';
  res.json({ ok: true, user: {
    id, numericId: nid, email: em, displayName: dn, credits,
    avatarUrl, bio, status,
    avatar_url: avatarUrl, email_verified: 0,
  } });
});

app.get('/api/user/credits', (req, res) => {
  const uid = authUser(req);
  if (!uid) return res.status(401).json({ error: '未登录' });
  const stmt = sqlDb.prepare("SELECT balance FROM credits WHERE user_id = $u");
  stmt.bind({ $u: uid });
  const balance = stmt.step() ? (stmt.getAsObject().balance as number) : 0;
  stmt.free();
  res.json({ ok: true, credits: balance });
});

// 模拟充值（测试模式，未接真实支付）
const CREDIT_RATES: Record<string, number> = { USD: 100, CNY: 14 };
app.post('/api/user/credits/add', (req, res) => {
  const uid = authUser(req);
  if (!uid) return res.status(401).json({ error: '未登录' });
  const { amount, currency } = req.body || {};
  const amt = Number(amount);
  if (!amt || amt <= 0 || amt > 100000) return res.status(400).json({ error: '金额无效' });
  const cur = String(currency || 'USD').toUpperCase();
  const rate = CREDIT_RATES[cur] || CREDIT_RATES.USD;
  const credits = Math.round(amt * rate);
  sqlDb.run(`INSERT INTO credits (user_id, balance) VALUES ($u, $c) ON CONFLICT(user_id) DO UPDATE SET balance = balance + $c`, { $u: uid, $c: credits });
  saveDB();
  const stmt = sqlDb.prepare("SELECT balance FROM credits WHERE user_id = $u");
  stmt.bind({ $u: uid });
  const balance = stmt.step() ? (stmt.getAsObject().balance as number) : credits;
  stmt.free();
  res.json({ ok: true, added: credits, balance, currency: cur, amount: amt, testMode: true });
});

// ============ 用户搜索 ============
app.get('/api/user/search', (req, res) => {
  const uid = authUser(req);
  if (!uid) return res.status(401).json({ error: '未登录' });
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ ok: true, results: [] });
  const like = `%${q}%`;
  const stmt = sqlDb.prepare(`SELECT id, numeric_id, display_name, email FROM users WHERE CAST(numeric_id AS TEXT) LIKE $q OR display_name LIKE $q2 OR email LIKE $q3 LIMIT 20`);
  stmt.bind({ $q: like, $q2: like, $q3: like });
  const results: any[] = [];
  while (stmt.step()) results.push(stmt.getAsObject());
  stmt.free();
  res.json({ ok: true, results });
});

app.get('/api/user/find', (req, res) => {
  const uid = authUser(req);
  if (!uid) return res.status(401).json({ error: '未登录' });
  const nid = Number(req.query.numericId);
  const stmt = sqlDb.prepare(`SELECT id, numeric_id, display_name, email FROM users WHERE numeric_id = $n`);
  stmt.bind({ $n: nid });
  if (stmt.step()) {
    const u = stmt.getAsObject();
    stmt.free();
    res.json({ ok: true, found: true, user: u });
  } else {
    stmt.free();
    res.json({ ok: true, found: false });
  }
});

// ============ 好友 ============
app.post('/api/friend/request', (req, res) => {
  const uid = authUser(req);
  if (!uid) return res.status(401).json({ error: '未登录' });
  const { toNumericId, message } = req.body || {};
  const stmt = sqlDb.prepare(`SELECT id FROM users WHERE numeric_id = $n`);
  stmt.bind({ $n: Number(toNumericId) });
  if (!stmt.step()) { stmt.free(); return res.status(404).json({ error: '用户不存在' }); }
  const toId = stmt.getAsObject().id as string;
  stmt.free();
  if (toId === uid) return res.status(400).json({ error: '不能加自己' });

  // 已是好友？P0-1 修复: 参数化查询
  const f1Stmt = sqlDb.prepare("SELECT 1 FROM friends WHERE from_id = $a AND user_id = $b");
  f1Stmt.bind({ $a: uid, $b: toId });
  const f1 = f1Stmt.step();
  f1Stmt.free();
  const f2Stmt = sqlDb.prepare("SELECT 1 FROM friends WHERE from_id = $a AND user_id = $b");
  f2Stmt.bind({ $a: toId, $b: uid });
  const f2 = f2Stmt.step();
  f2Stmt.free();
  if (f1 || f2) return res.json({ ok: true, already: true });

  const frId = `fr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  sqlDb.run(`INSERT INTO friend_requests (id, from_id, to_id, status, message, created_at) VALUES ($id,$f,$t,'pending',$m,$c)`,
    { $id: frId, $f: uid, $t: toId, $m: message || '', $c: Date.now() });
  saveDB();
  res.json({ ok: true });
});

app.get('/api/friend/requests', (req, res) => {
  const uid = authUser(req);
  if (!uid) return res.status(401).json({ error: '未登录' });
  const stmt = sqlDb.prepare(
    `SELECT fr.id, fr.from_id, fr.message, u.display_name as from_name, u.numeric_id as from_id_num
     FROM friend_requests fr LEFT JOIN users u ON fr.from_id = u.id
     WHERE fr.to_id = $u AND fr.status = 'pending' ORDER BY fr.created_at DESC`);
  stmt.bind({ $u: uid });
  const incoming: any[] = [];
  while (stmt.step()) {
    const r = stmt.getAsObject();
    incoming.push({ id: r.id, from: r.from_id, fromName: r.from_name, fromId: r.from_id_num, fromUserId: r.from_id_num, message: r.message });
  }
  stmt.free();
  res.json({ ok: true, incoming });
});

app.post('/api/friend/respond', (req, res) => {
  const uid = authUser(req);
  if (!uid) return res.status(401).json({ error: '未登录' });
  const { requestId, action } = req.body || {};
  const stmt = sqlDb.prepare(`SELECT id, from_id, status FROM friend_requests WHERE id = $id AND to_id = $u`);
  stmt.bind({ $id: requestId, $u: uid });
  if (!stmt.step()) { stmt.free(); return res.status(404).json({ error: '请求不存在' }); }
  const fr = stmt.getAsObject();
  stmt.free();
  if (fr.status !== 'pending') return res.json({ ok: true, alreadyProcessed: true });

  const status = action === 'accept' ? 'accepted' : 'rejected';
  sqlDb.run(`UPDATE friend_requests SET status = $s WHERE id = $id`, { $s: status, $id: requestId });

  if (action === 'accept') {
    const now = Date.now();
    sqlDb.run(`INSERT OR IGNORE INTO friends (from_id, user_id, created_at) VALUES ($a,$b,$n)`, { $a: uid, $b: fr.from_id, $n: now });
    sqlDb.run(`INSERT OR IGNORE INTO friends (from_id, user_id, created_at) VALUES ($a,$b,$n)`, { $a: fr.from_id, $b: uid, $n: now });
  }
  saveDB();
  res.json({ ok: true });
});

app.get('/api/friend/list', (req, res) => {
  const uid = authUser(req);
  if (!uid) return res.status(401).json({ error: '未登录' });
  const stmt = sqlDb.prepare(
    `SELECT DISTINCT u.id, u.numeric_id, u.display_name FROM friends f
     JOIN users u ON u.id = CASE WHEN f.from_id = $u THEN f.user_id ELSE f.from_id END
     WHERE f.from_id = $u2 OR f.user_id = $u3`);
  stmt.bind({ $u: uid, $u2: uid, $u3: uid });
  const friends: any[] = [];
  while (stmt.step()) {
    const r = stmt.getAsObject();
    friends.push({
      friendId: String(r.id), friendName: r.display_name, friendEmail: r.email || '',
      id: r.id, numeric_id: r.numeric_id, display_name: r.display_name,
      numericId: r.numeric_id, displayName: r.display_name,
    });
  }
  stmt.free();
  res.json({ ok: true, friends });
});

app.post('/api/friend/remove', (req, res) => {
  const uid = authUser(req);
  if (!uid) return res.status(401).json({ error: '未登录' });
  const { numericId } = req.body || {};
  const stmt = sqlDb.prepare(`SELECT id FROM users WHERE numeric_id = $n`);
  stmt.bind({ $n: Number(numericId) });
  if (stmt.step()) {
    const fid = stmt.getAsObject().id as string;
    stmt.free();
    sqlDb.run(`DELETE FROM friends WHERE (from_id = $a AND user_id = $b) OR (from_id = $b2 AND user_id = $a2)`,
      { $a: uid, $b: fid, $a2: uid, $b2: fid });
    saveDB();
  } else { stmt.free(); }
  res.json({ ok: true });
});

// ============ 雇佣 ============
app.post('/api/hire/list', (req, res) => {
  const uid = authUser(req);
  if (!uid) return res.status(401).json({ error: '未登录' });
  const { agentId, name, desc, pricePerTask, instanceId } = req.body || {};
  const id = `hire-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  sqlDb.run(`INSERT INTO hires (id, owner_id, agent_id, name, description, price_per_task, instance_id, status, created_at) VALUES ($id,$o,$a,$n,$d,$p,$i,'active',$c)`,
    { $id: id, $o: uid, $a: agentId || '', $n: name || '灵犀员工', $d: desc || '', $p: pricePerTask || 0, $i: instanceId || '', $c: Date.now() });
  saveDB();
  res.json({ ok: true, listing: { id, name: name || '灵犀员工', desc: desc || '', description: desc || '', pricePerTask: pricePerTask || 0 } });
});

app.get('/api/hire/market', (req, res) => {
  const stmt = sqlDb.prepare(
    `SELECT h.id, h.name, h.description, h.price_per_task, h.owner_id, h.agent_id, h.instance_id, u.display_name as owner_name
     FROM hires h LEFT JOIN users u ON h.owner_id = u.id WHERE h.status = 'active'`);
  stmt.bind();
  const list: any[] = [];
  while (stmt.step()) {
    const r = stmt.getAsObject();
    list.push({ id: r.id, name: r.name, desc: r.description, pricePerTask: r.price_per_task, ownerName: r.owner_name, ownerId: r.owner_id, agentId: r.agent_id, instanceId: r.instance_id });
  }
  stmt.free();
  res.json({ ok: true, list });
});

// 2026-12-20 安全加固：事务原子化 + 余额条件更新 + requestId 幂等（防并发双扣/中间态）
app.post('/api/hire/order', (req, res) => {
  const uid = authUser(req);
  if (!uid) return res.status(401).json({ error: '未登录' });
  const body = req.body || {};
  const listingId = String(body.listingId || '');
  const goal = String(body.goal || '');
  const requestId = String(body.requestId || req.headers['x-request-id'] || '').trim().slice(0, 128);
  if (!listingId) return res.status(400).json({ error: '缺 listingId' });
  const idemKey = requestId ? `${uid}:${requestId}` : '';

  // 幂等命中：同买家 + 同 requestId 已下过单 → 直接返回原订单，不再扣款
  if (idemKey) {
    const st = sqlDb.prepare('SELECT id, listing_id, price FROM hire_orders WHERE idem_key = $k');
    st.bind({ $k: idemKey });
    if (st.step()) {
      const o = st.getAsObject();
      st.free();
      return res.json({ ok: true, orderId: o.id, reused: true, message: '已下单，等待对方引擎执行' });
    }
    st.free();
  }

  const hSt = sqlDb.prepare('SELECT id, owner_id, price_per_task, status FROM hires WHERE id = $id');
  hSt.bind({ $id: listingId });
  if (!hSt.step()) { hSt.free(); return res.status(404).json({ error: '该员工不可用' }); }
  const h = hSt.getAsObject();
  hSt.free();
  if (h.status !== 'active') return res.status(404).json({ error: '该员工不可用' });
  if (String(h.owner_id) === String(uid)) return res.status(400).json({ error: '不能雇佣自己' });

  const price = Number(h.price_per_task);
  if (!Number.isInteger(price) || price <= 0 || price > 100000) {
    return res.status(400).json({ error: '价格无效' });
  }

  let orderId = 0;
  let remaining = 0;
  try {
    sqlDb.__raw.transaction(() => {
      // 余额条件更新：余额不足时 changes=0，杜绝「先读后扣」竞态下的余额透支
      const dec = sqlDb.run(
        'UPDATE credits SET balance = balance - $p WHERE user_id = $u AND balance >= $p',
        { $p: price, $u: uid });
      if (!dec || dec.changes !== 1) {
        const err: any = new Error('insufficient_balance');
        err.__insufficient = true;
        throw err;
      }
      sqlDb.run(`INSERT INTO credits (user_id, balance) VALUES ($u, $p)
        ON CONFLICT(user_id) DO UPDATE SET balance = balance + $p2`,
        { $u: h.owner_id, $p: price, $p2: price });
      sqlDb.run('UPDATE hires SET last_order_at = $t WHERE id = $id', { $t: Date.now(), $id: listingId });
      const ins = sqlDb.run(
        'INSERT INTO hire_orders (listing_id, buyer_id, goal, price, created_at, request_id, idem_key) VALUES ($l,$b,$g,$p,$c,$r,$k)',
        { $l: listingId, $b: uid, $g: goal, $p: price, $c: Date.now(), $r: requestId, $k: idemKey });
      orderId = Number((ins && ins.lastInsertRowid) || 0);

      const st = sqlDb.prepare('SELECT balance FROM credits WHERE user_id = $u');
      st.bind({ $u: uid });
      remaining = st.step() ? (st.getAsObject().balance as number) : 0;
      st.free();
    });
  } catch (e: any) {
    if (e && e.__insufficient) return res.status(402).json({ error: `积分不足，需 ${price} 积分` });
    if (idemKey && /UNIQUE/i.test(String(e && e.message))) {
      // 并发同 requestId 撞唯一索引 → 幂等返回已有订单
      const st = sqlDb.prepare('SELECT id FROM hire_orders WHERE idem_key = $k');
      st.bind({ $k: idemKey });
      const hit = st.step() ? st.getAsObject() : null;
      st.free();
      if (hit) return res.json({ ok: true, orderId: hit.id, reused: true, message: '已下单，等待对方引擎执行' });
    }
    console.error('[hire/order] 下单事务失败:', e && e.message);
    return res.status(500).json({ error: '下单失败，请重试' });
  }

  saveDB();
  res.json({ ok: true, orderId, remaining, message: '已下单，等待对方引擎执行' });
});

app.get('/api/hire/my-orders', (req, res) => {
  const uid = authUser(req);
  if (!uid) return res.status(401).json({ error: '未登录' });
  const stmt = sqlDb.prepare(
    `SELECT ho.*, h.name, h.description FROM hire_orders ho LEFT JOIN hires h ON ho.listing_id = h.id WHERE ho.buyer_id = $u ORDER BY ho.created_at DESC`);
  stmt.bind({ $u: uid });
  const orders: any[] = [];
  while (stmt.step()) orders.push(stmt.getAsObject());
  stmt.free();
  res.json({ ok: true, orders });
});

// ============ 实例信令 ============
app.post('/api/instances/heartbeat', (req, res) => {
  const auth = req.headers.authorization?.replace('Bearer ', '');
  // 2026-12-08: 恒定时间比较（统一走 timingSafeTokenEqual）
  if (!timingSafeTokenEqual(auth, MESH_TOKEN)) return res.status(403).json({ error: '鉴权失败' });
  const { instanceId, hostname: hn, lanIp, port, agents, version, users } = req.body;
  if (!instanceId) return res.status(400).json({ error: '缺 instanceId' });

  const now = Date.now();
  sqlDb.run(`INSERT INTO instances (id, hostname, lan_ip, port, version, online, last_heartbeat) VALUES ($id,$h,$ip,$p,$v,1,$now)
    ON CONFLICT(id) DO UPDATE SET hostname=$h2, lan_ip=$ip2, port=$p2, version=$v2, online=1, last_heartbeat=$now2`,
    { $id: instanceId, $h: hn || '', $ip: lanIp || '', $p: port || 0, $v: version || '',
      $h2: hn || '', $ip2: lanIp || '', $p2: port || 0, $v2: version || '', $now: now, $now2: now });

  // 更新内存实例
  const inst = instances.get(instanceId);
  if (inst) {
    inst.hostname = hn || ''; inst.lanIp = lanIp || ''; inst.port = port || 0;
    inst.agents = agents || []; inst.version = version || ''; inst.lastHeartbeat = now; inst.online = true;
  }

  // 更新用户注册表
  if (Array.isArray(users)) {
    sqlDb.run(`DELETE FROM instance_users WHERE instance_id = $i`, { $i: instanceId });
    for (const u of users) {
      sqlDb.run(`INSERT OR REPLACE INTO instance_users (instance_id, user_id, numeric_id, display_name, email) VALUES ($i,$uid,$nid,$dn,$em)`,
        { $i: instanceId,
          $uid: u.userId ?? u.id ?? '',
          $nid: u.numericId ?? u.numeric_id ?? 0,
          $dn: u.displayName ?? u.display_name ?? '',
          $em: u.email ?? u.email ?? '' });
    }
  }
  // 2026-11-30 诊断：上面 DELETE+INSERT 若静默失败会让 instance_users 永远为空，
  // 导致跨实例 find-user 全部 found:null（好友/群聊「未找到在线邻居」）。此处打印实际条数。
  try {
    const _c = sqlDb.exec(`SELECT COUNT(*) FROM instance_users WHERE instance_id = '${String(instanceId).replace(/'/g, "''")}'`);
    const _n = _c.length ? _c[0].values[0][0] : 0;
    if ((users || []).length !== _n) {
      console.warn(`[Mesh] instance_users 写入异常: 收到 ${(users || []).length} 个用户, 表内 ${_n} 条 (实例 ${instanceId})`);
    }
  } catch (e: any) {
    console.warn('[Mesh] instance_users 自检失败:', e.message);
  }

  // 统计在线
  const onlineR = sqlDb.exec("SELECT COUNT(*) FROM instances WHERE online = 1");
  const online = onlineR.length ? (onlineR[0].values[0][0] as number) : 0;

  saveDB();  // P1-9: heartbeat 立即保存，崩溃时不丢失最近心跳
  res.json({ ok: true, timestamp: now, online });
});

// 2026-12-30 FIX-REG404: 补齐 POST /api/users/register。
// 引擎（index.ts）启动后会把本机所有带 numeric_id 的用户逐个 POST 到这里注册；
// 旧版 mesh-platform 有这个路由，v2 平台（本文件）漏了，于是每台引擎每次启动都刷
// "[Mesh] 用户注册：成功 0、失败 N（HTTP 404 ×N）"，日志噪音大且掩盖真问题。
// 语义与旧平台一致：幂等 upsert；心跳仍按 users 数组做全量刷新（DELETE+INSERT），两条路并存无害。
app.post('/api/users/register', (req, res) => {
  const auth = req.headers.authorization?.replace('Bearer ', '');
  if (!timingSafeTokenEqual(auth, MESH_TOKEN)) return res.status(403).json({ ok: false, error: '鉴权失败' });
  const { instanceId, numericId, displayName, email, userId } = req.body || {};
  if (!instanceId) return res.status(400).json({ ok: false, error: '缺 instanceId' });
  if (!numericId) return res.status(400).json({ ok: false, error: '缺 numericId' });
  try {
    sqlDb.run(`INSERT OR REPLACE INTO instance_users (instance_id, user_id, numeric_id, display_name, email) VALUES ($i,$uid,$nid,$dn,$em)`,
      { $i: String(instanceId),
        $uid: String(userId ?? `nid-${numericId}`),
        $nid: Number(numericId),
        $dn: String(displayName ?? ''),
        $em: String(email ?? '') });
    saveDB();
    res.json({ ok: true, instanceId: String(instanceId), numericId: Number(numericId) });
  } catch (e: any) {
    console.warn('[Mesh] /api/users/register 失败:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/api/instances/list', (req, res) => {
  const auth = req.headers.authorization?.replace('Bearer ', '');
  // 2026-12-08: 恒定时间比较（统一走 timingSafeTokenEqual）
  if (!timingSafeTokenEqual(auth, MESH_TOKEN)) return res.status(403).json({ error: '鉴权失败' });
  cleanExpiredInstances();
  const stmt = sqlDb.prepare(`SELECT id, hostname, lan_ip, port, version, last_heartbeat FROM instances WHERE online = 1`);
  stmt.bind();
  const list: any[] = [];
  while (stmt.step()) {
    const r = stmt.getAsObject();
    list.push({ instanceId: r.id, hostname: r.hostname, lanIp: r.lan_ip, port: r.port, version: r.version, lastHeartbeat: r.last_heartbeat });
  }
  stmt.free();
  res.json({ ok: true, instances: list });
});
// P3: 按数字 ID 跨实例查找用户（供引擎 Mesh 好友/群组兜底路由）
app.get('/api/instances/find-user', (req, res) => {
  const auth = req.headers.authorization?.replace('Bearer ', '');
  // 2026-12-08: 恒定时间比较（统一走 timingSafeTokenEqual）
  if (!timingSafeTokenEqual(auth, MESH_TOKEN)) return res.status(403).json({ error: '鉴权失败' });
  const nid = parseInt(String(req.query.numericId || ''), 10);
  if (!Number.isFinite(nid)) return res.status(400).json({ ok: false, error: 'numericId 必填' });
  cleanExpiredInstances();
  try {
    const stmt = sqlDb.prepare(`SELECT iu.instance_id, iu.user_id, iu.numeric_id, iu.display_name, i.lan_ip, i.port
      FROM instance_users iu JOIN instances i ON i.id = iu.instance_id
      WHERE iu.numeric_id = $n AND i.online = 1 LIMIT 1`);
    stmt.bind({ $n: nid });
    let found: any = null;
    if (stmt.step()) {
      const r = stmt.getAsObject();
      found = { instanceId: r.instance_id, userId: r.user_id, numericId: r.numeric_id, displayName: r.display_name, lanIp: r.lan_ip, port: r.port };
    }
    stmt.free();
    res.json({ ok: true, found });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err.message });
  }
});


// ── 兼容旧版 Mesh API：/api/users/find（friends-chats.ts 跨实例私聊路由用）──
// 响应形状与 mesh-platform.ts 完全一致：{found, instanceId, userId, numericId, displayName}
// MESH_TOKEN 鉴权；同号多实例时优先在线实例。
app.get('/api/users/find', (req, res) => {
  const auth = req.headers.authorization?.replace('Bearer ', '');
  // 2026-12-08: 恒定时间比较（统一走 timingSafeTokenEqual）
  if (!timingSafeTokenEqual(auth, MESH_TOKEN)) return res.status(403).json({ error: '鉴权失败' });
  const nid = parseInt(String(req.query.numericId || ''), 10);
  if (!Number.isFinite(nid)) return res.status(400).json({ found: false, error: 'numericId 必填且为数字' });
  cleanExpiredInstances();
  try {
    const stmt = sqlDb.prepare(`SELECT iu.instance_id, iu.user_id, iu.numeric_id, iu.display_name, i.online
      FROM instance_users iu JOIN instances i ON i.id = iu.instance_id
      WHERE iu.numeric_id = $n ORDER BY i.online DESC LIMIT 1`);
    stmt.bind({ $n: nid });
    if (stmt.step()) {
      const r = stmt.getAsObject();
      stmt.free();
      res.json({ found: true, instanceId: r.instance_id, userId: r.user_id, numericId: r.numeric_id, displayName: r.display_name });
    } else {
      stmt.free();
      res.json({ found: false });
    }
  } catch (err: any) {
    res.status(500).json({ found: false, error: err.message });
  }
});

// 心跳超时清理
function cleanExpiredInstances() {
  const cutoff = Date.now() - HEARTBEAT_TIMEOUT;
  for (const [id, inst] of instances) {
    if (inst.online && inst.lastHeartbeat < cutoff) {
      inst.online = false;
      sqlDb.run(`UPDATE instances SET online = 0 WHERE id = $id`, { $id: id });
      console.warn(`[Mesh] 实例超时下线: ${id}`);
    }
  }
  // 也检查 DB 中的
  sqlDb.run(`UPDATE instances SET online = 0 WHERE online = 1 AND last_heartbeat < $c`, { $c: cutoff });
}

// 定时清理（每30秒）
setInterval(cleanExpiredInstances, 30_000);

// ============ v2.0.15 平台管理后台路由 ============
// 鉴权中间件：fail-secure，token 未配置 → 503；token 不匹配 → 401
function platformAdminAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!PLATFORM_ADMIN_TOKEN) return res.status(503).json({ ok: false, error: '管理后台未配置 PLATFORM_ADMIN_TOKEN，接口已锁定' });
  const provided = (req.headers['x-admin-token'] as string) || (req.headers.authorization?.replace('Bearer ', '') || '') || (req.query.token as string) || '';
  // 2026-12-08: 恒定时间比较（与全局网关、adminAuth 统一口径）
  if (!timingSafeTokenEqual(provided, PLATFORM_ADMIN_TOKEN)) return res.status(401).json({ ok: false, error: '管理员令牌错误' });
  next();
}

// 静态托管：web/ 目录（platform-admin.html 等）
const WEB_DIR = join(process.cwd(), 'web');
app.use(express.static(WEB_DIR));

// ── 仪表盘：全局统计 + 用户列表 ──
// 兼容本地引擎启动拉取格式：GET /api/admin/users?token=xxx → { ok, users:[{id, role, username, points}] }
app.get('/api/admin/users', platformAdminAuth, (req, res) => {
  const stmt = sqlDb.prepare(`SELECT u.id, u.numeric_id, u.email, u.display_name, u.avatar_url, u.bio, u.status, u.created_at,
    COALESCE(c.balance, 0) as balance
    FROM users u LEFT JOIN credits c ON c.user_id = u.id ORDER BY u.numeric_id DESC LIMIT 500`);
  stmt.bind();
  const users: any[] = [];
  while (stmt.step()) {
    const r = stmt.getAsObject();
    users.push({
      id: r.id, numericId: r.numeric_id, email: r.email, displayName: r.display_name,
      avatarUrl: r.avatar_url, bio: r.bio, status: r.status || 'active', createdAt: r.created_at,
      credits: r.balance,
      // 兼容本地引擎 index.ts 启动拉取的格式（role/username/points）
      role: 'admin', username: r.display_name, points: r.balance,
    });
  }
  stmt.free();
  const totalUsers = users.length;
  const totalCredits = users.reduce((s, u) => s + (u.credits || 0), 0);
  const ordersR = sqlDb.exec('SELECT COUNT(*) FROM hire_orders');
  const totalOrders = ordersR.length ? (ordersR[0].values[0][0] as number) : 0;
  const onlineR = sqlDb.exec('SELECT COUNT(*) FROM instances WHERE online = 1');
  const onlineInstances = onlineR.length ? (onlineR[0].values[0][0] as number) : 0;
  res.json({ ok: true, users, stats: { totalUsers, totalCredits, totalOrders, onlineInstances } });
});

// ── 发/扣积分 ──
app.post('/api/admin/credits/grant', platformAdminAuth, (req, res) => {
  const { userId, amount, reason } = req.body || {};
  const amt = Number(amount);
  if (!userId || !Number.isFinite(amt) || amt === 0)
    return res.status(400).json({ ok: false, error: 'userId 和非零 amount 必填' });
  const uStmt = sqlDb.prepare('SELECT id FROM users WHERE id = $u');
  uStmt.bind({ $u: String(userId) });
  if (!uStmt.step()) { uStmt.free(); return res.status(404).json({ ok: false, error: '用户不存在' }); }
  uStmt.free();
  const cStmt = sqlDb.prepare('SELECT balance FROM credits WHERE user_id = $u');
  cStmt.bind({ $u: String(userId) });
  const before = cStmt.step() ? (cStmt.getAsObject().balance as number) : 0;
  cStmt.free();
  const after = before + amt;
  if (after < 0) return res.status(400).json({ ok: false, error: `扣减后余额为负（当前 ${before}）` });
  sqlDb.run(`INSERT INTO credits (user_id, balance) VALUES ($u, $after)
    ON CONFLICT(user_id) DO UPDATE SET balance = $after2`, { $u: String(userId), $after: after, $after2: after });
  saveDB();
  console.log(`[Admin] 积分操作: ${userId} ${amt > 0 ? '+' : ''}${amt} (${reason || '无备注'}) → ${after}`);
  res.json({ ok: true, userId, before, after, changed: amt });
});

// ── 账单流水 ──
app.get('/api/admin/orders', platformAdminAuth, (req, res) => {
  const uid = String(req.query.userId || '').trim();
  const limit = Math.min(Number(req.query.limit) || 100, 500);
  let sql = `SELECT o.id, o.listing_id, o.buyer_id, o.goal, o.price, o.created_at,
    bu.display_name as buyer_name, hu.display_name as seller_name
    FROM hire_orders o
    LEFT JOIN users bu ON bu.id = o.buyer_id
    LEFT JOIN hires h ON h.id = o.listing_id
    LEFT JOIN users hu ON hu.id = h.owner_id`;
  const params: any = {};
  if (uid) { sql += ' WHERE o.buyer_id = $uid'; params.$uid = uid; }
  sql += ' ORDER BY o.created_at DESC LIMIT $lim';
  params.$lim = limit;
  const stmt = sqlDb.prepare(sql);
  stmt.bind(params);
  const orders: any[] = [];
  while (stmt.step()) {
    const r = stmt.getAsObject();
    orders.push({
      id: r.id, listingId: r.listing_id, buyerId: r.buyer_id, buyerName: r.buyer_name || r.buyer_id,
      sellerName: r.seller_name || '未知', goal: r.goal, price: r.price, createdAt: r.created_at,
    });
  }
  stmt.free();
  const totalR = sqlDb.exec('SELECT COALESCE(SUM(price), 0), COUNT(*) FROM hire_orders');
  const [sum, cnt] = totalR.length ? totalR[0].values[0] : [0, 0];
  res.json({ ok: true, orders, stats: { totalVolume: sum, totalCount: cnt } });
});

// ── 封禁 / 解封 ──
app.post('/api/admin/users/:id/ban', platformAdminAuth, (req, res) => {
  const id = req.params.id;
  const uStmt = sqlDb.prepare('SELECT id, status FROM users WHERE id = $u');
  uStmt.bind({ $u: id });
  if (!uStmt.step()) { uStmt.free(); return res.status(404).json({ ok: false, error: '用户不存在' }); }
  uStmt.free();
  sqlDb.run('UPDATE users SET status = $s WHERE id = $u', { $s: 'banned', $u: id });
  saveDB();
  console.log(`[Admin] 封禁用户: ${id}`);
  res.json({ ok: true, userId: id, status: 'banned' });
});

app.post('/api/admin/users/:id/unban', platformAdminAuth, (req, res) => {
  const id = req.params.id;
  const uStmt = sqlDb.prepare('SELECT id, status FROM users WHERE id = $u');
  uStmt.bind({ $u: id });
  if (!uStmt.step()) { uStmt.free(); return res.status(404).json({ ok: false, error: '用户不存在' }); }
  uStmt.free();
  sqlDb.run('UPDATE users SET status = $s WHERE id = $u', { $s: 'active', $u: id });
  saveDB();
  console.log(`[Admin] 解封用户: ${id}`);
  res.json({ ok: true, userId: id, status: 'active' });
});

// ── 删除用户（级联清理）──
app.delete('/api/admin/users/:id', platformAdminAuth, (req, res) => {
  const id = req.params.id;
  if (req.body?.confirm !== true) return res.status(400).json({ ok: false, error: '需要 confirm:true 才能删除' });
  const uStmt = sqlDb.prepare('SELECT id FROM users WHERE id = $u');
  uStmt.bind({ $u: id });
  if (!uStmt.step()) { uStmt.free(); return res.status(404).json({ ok: false, error: '用户不存在' }); }
  uStmt.free();
  // 级联清理：积分 → 好友双向 → 好友请求 → 挂单 → 订单 → 实例用户映射 → 本体
  sqlDb.run('DELETE FROM credits WHERE user_id = $u', { $u: id });
  sqlDb.run('DELETE FROM friends WHERE from_id = $u OR user_id = $u', { $u: id });
  sqlDb.run('DELETE FROM friend_requests WHERE from_id = $u OR to_id = $u', { $u: id });
  sqlDb.run('DELETE FROM hires WHERE owner_id = $u', { $u: id });
  sqlDb.run('DELETE FROM hire_orders WHERE buyer_id = $u', { $u: id });
  sqlDb.run('DELETE FROM instance_users WHERE user_id = $u', { $u: id });
  sqlDb.run('DELETE FROM users WHERE id = $u', { $u: id });
  saveDB();
  console.log(`[Admin] 删除用户及级联数据: ${id}`);
  res.json({ ok: true, deleted: id });
});

// ── 实例列表（运维视角）──
app.get('/api/admin/instances', platformAdminAuth, (req, res) => {
  cleanExpiredInstances();
  const stmt = sqlDb.prepare(`SELECT id, hostname, lan_ip, port, version, online, last_heartbeat
    FROM instances ORDER BY online DESC, last_heartbeat DESC LIMIT 500`);
  stmt.bind();
  const list: any[] = [];
  while (stmt.step()) {
    const r = stmt.getAsObject();
    list.push({
      instanceId: r.id, hostname: r.hostname, lanIp: r.lan_ip, port: r.port,
      version: r.version, online: !!r.online, lastHeartbeat: r.last_heartbeat,
    });
  }
  stmt.free();
  res.json({ ok: true, instances: list });
});

// ============ WebSocket (信令层) ============
const server = createServer(app);
const wss = new WebSocketServer({ server, path: '/mesh' });

wss.on('connection', (ws: WebSocket) => {
  let instanceId: string | null = null;

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());

      // 握手: 兼容 mesh.handshake (instance-mesh.ts) 和 auth (旧版)
      if (msg.type === 'mesh.handshake' || msg.type === 'auth') {
        // 2026-12-08: 恒定时间比较；非字符串 token 直接判失败
        if (!timingSafeTokenEqual(msg.token, MESH_TOKEN)) {
          ws.send(JSON.stringify({ type: 'error', message: '鉴权失败' }));
          ws.close(4001, 'auth failed');
          return;
        }
        instanceId = msg.instanceId;
        if (!instanceId) {
          ws.send(JSON.stringify({ type: 'error', message: '缺 instanceId' }));
          ws.close(4001, 'no instanceId');
          return;
        }

        // P1-9: 检查实例上限
        if (instances.size >= MAX_INSTANCES && !instances.has(instanceId)) {
          ws.send(JSON.stringify({ type: 'error', message: '实例数量已达上限' }));
          ws.close(4003, 'max instances reached');
          return;
        }

        // 如果旧连接还在，标记下线
        const old = instances.get(instanceId);
        if (old && old.ws !== ws && old.ws.readyState === WebSocket.OPEN) {
          try { old.ws.close(4002, 'replaced'); } catch {}
        }

        // P0-1 修复: 参数化查询
        const dbStmt = sqlDb.prepare("SELECT hostname, lan_ip, port, version FROM instances WHERE id = $id");
        dbStmt.bind({ $id: instanceId });
        let dbInst = null;
        if (dbStmt.step()) { dbInst = dbStmt.getAsObject(); }
        dbStmt.free();

        instances.set(instanceId, {
          id: instanceId, ws,
          hostname: msg.hostname || (dbInst ? dbInst.hostname as string : ''),
          lanIp: msg.lanIp || (dbInst ? dbInst.lan_ip as string : ''),
          port: msg.port || (dbInst ? dbInst.port as number : 0),
          agents: msg.agents || [],
          version: msg.version || (dbInst ? dbInst.version as string : ''),
          lastHeartbeat: Date.now(),
          online: true,
        });

        // 更新 DB
        sqlDb.run(`INSERT INTO instances (id, online, last_heartbeat) VALUES ($id, 1, $now)
          ON CONFLICT(id) DO UPDATE SET online = 1, last_heartbeat = $now2`,
          { $id: instanceId, $now: Date.now(), $now2: Date.now() });
        saveDB();  // P1-9: 实例上线立即保存

        // 响应: 兼容 mesh.handshake_ack 和 auth_ok
        ws.send(JSON.stringify({ type: 'mesh.handshake_ack', instanceId }));
        ws.send(JSON.stringify({ type: 'auth_ok', instanceId }));

        cleanExpiredInstances();
        console.log(`[Mesh] 实例上线: ${instanceId}`);
        return;
      }

      if (!instanceId) { ws.send(JSON.stringify({ type: 'error', message: '未认证' })); return; }

      // 更新心跳
      const inst = instances.get(instanceId);
      if (inst) {
        inst.lastHeartbeat = Date.now();
      }

      // 转发 peer 消息
      if (msg.toInstance) {
        const target = instances.get(msg.toInstance);
        if (target?.online && target.ws.readyState === WebSocket.OPEN) {
          target.ws.send(JSON.stringify(msg));
        } else {
          ws.send(JSON.stringify({ type: 'peer.message.error', error: `目标实例 ${msg.toInstance} 不在线`, toInstance: msg.toInstance, ref: msg.taskId || msg.type }));
        }
      } else if (msg.type?.startsWith('peer.')) {
        // 广播
        for (const [id, i2] of instances) {
          if (id !== instanceId && i2.online && i2.ws.readyState === WebSocket.OPEN) {
            i2.ws.send(JSON.stringify(msg));
          }
        }
      }
    } catch (e: any) {
      console.error('[Mesh] 消息错误:', e.message);
    }
  });

  ws.on('close', () => {
    if (instanceId) {
      const inst = instances.get(instanceId);
      if (inst && inst.ws === ws) {
        inst.online = false;
        sqlDb.run(`UPDATE instances SET online = 0 WHERE id = $id`, { $id: instanceId });
        saveDB();  // P1-9: 实例下线立即保存
        console.log(`[Mesh] 实例下线: ${instanceId}`);
      }
    }
  });

  ws.on('error', () => {});
});

// ============ 启动 ============
// 2026-12-30 FIX-EADDRINUSE: 端口被占用时不要吐一堆裸 EADDRINUSE 栈然后崩（pm2 会无限重启刷屏，
// 12-29 那次「起不来又不敢停」就是这个形状）。这里打印人话日志 + 明确退出码，
// 方便 pm2 / 巡检脚本识别「端口被孤儿进程占用」这个特定故障。
server.on('error', (err: any) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`[Platform] 端口 ${PORT} 已被占用：极可能是上一个没退干净的平台进程（孤儿进程）。`);
    console.error(`[Platform] 处理：脚本 scripts/watchdog-mesh.sh 会自动处理；手工则是 ss -lntp | grep ${PORT} → sudo kill <PID> → sudo pm2 restart lingxi-mesh`);
    process.exit(9);
  }
  console.error('[Platform] server 启动错误:', err);
  process.exit(1);
});

initDB().then(() => {
  server.listen(PORT, () => {
    console.log(`[Platform] v2 已启动, 端口 ${PORT}, SQLite 存储`);
    console.log(`[Platform] JWT 签名密钥来源: ${JWT_SECRET_SOURCE || '临时随机（重启后已签发的 token 全部失效）'}（${JWT_SECRET.length} 字符）`);
    console.log(`[Platform] MESH_TOKEN: ${MESH_TOKEN_WEAK.includes(MESH_TOKEN) ? '弱默认值（仅限开发环境）' : '已配置'}（${MESH_TOKEN.length} 字符）`);
  });
}).catch(err => {
  console.error('[Platform] 启动失败:', err);
  process.exit(1);
});
