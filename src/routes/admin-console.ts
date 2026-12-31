/**
 * 管理后台（/api/admin/*）现役路由 —— 2026-12-09 从 index.ts 抽出，逻辑逐行不变。
 *
 * 背景：index.ts 是 CI 行数棘轮盯着的单文件巨石（cap 见 .github/workflows/ci.yml），
 * 0cd1188 的安全加固内联 wiring 把它顶到 5066 行；这里是拆分的第一刀。
 *
 * ⚠️ 鉴权守卫 app.use('/api/admin/*', adminAuth) 不在本文件 —— 它留在 index.ts，
 *    且必须先于 registerAdminConsoleRoutes(app, ...) 执行（Express 按注册顺序匹配）。
 *    该顺序由 src/tests/route-mount-contracts.test.ts 锁定；不要在这里重复挂守卫。
 */
import type { Express } from 'express';
import { getDB, createInviteCode, listInviteCodes } from '../storage/db.js';
import { UsageTracker } from '../core/usage-tracker.js';
import { addAuditLog, type InboxManager } from '../core/inbox.js';
import { recordAudit, listAudit, actorFromReq } from '../core/audit-log.js';
import {
  getAllTemplates,
  getTemplate,
  setTemplate,
  deleteTemplate,
  resetTemplate,
  resetAllTemplates,
  getDeletedTemplates,
  isValidTemplateMode,
  isValidTemplatePhase,
} from '../core/chat-mode-templates.js';

export interface AdminConsoleContext {
  /** main() 里创建的收件箱管理器；模板重置时往用户收件箱写一条可见审计 */
  inboxManager: InboxManager;
  /** 20261222: 全局广播（index.ts 的 broadcast）。群发消息时给在线用户推 WS。可选。 */
  broadcast?: (event: any) => void;
}

export function registerAdminConsoleRoutes(app: Express, ctx: AdminConsoleContext): void {
  const { inboxManager } = ctx;
  const _broadcast = ctx.broadcast;
  app.post('/api/admin/invite-codes', (req, res) => {
    try {
      const { code, max_uses, expires_at } = req.body;
      if (!code) return res.status(400).json({ error: '缺少 code' });
      createInviteCode(code, 'admin', max_uses || 1, expires_at ? Number(expires_at) : undefined);
      recordAudit({ action: 'invite.create', actor: 'admin-token', target: String(code), details: { max_uses: max_uses || 1, expires_at: expires_at ?? null }, ip: actorFromReq(req).ip });
      res.json({ ok: true, code });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });
  app.get('/api/admin/invite-codes', (_req, res) => {
    res.json({ ok: true, codes: listInviteCodes() });
  });
  // ══════════════════════════════════════════════════════════════════
  // ── 2026-12-04 修复：管理后台聚合面板 + 用户封禁/删除 ──
  // 背景：/api/admin/dashboard、/api/admin/usage、/api/admin/users/* 此前只存在于
  //   从未被挂载的死文件 src/routes/auth-main.ts / src/routes/admin.ts 中，
  //   导致 web/admin.html 登录直接 404、整个管理后台无法进入（P0）；
  //   且死文件里的实现用的是 sql.js 风格 API（st.bind/step/getAsObject），
  //   与线上 DB 的 prepare().get()/all() 不兼容，照抄会静默返回全 0。
  // ══════════════════════════════════════════════════════════════════
  const adminCount = (sql: string, params: any[] = []): number => {
    try {
      const row: any = getDB().prepare(sql).get(...params);
      if (!row) return 0;
      return Number(Object.values(row)[0] ?? 0) || 0;
    } catch { return 0; }
  };

  // 20261229 修复：ban/unban 此前不校验用户是否存在，打错 ID 也返回「已封禁」。
  const userExists = (id: string): boolean => {
    try { return !!getDB().prepare('SELECT 1 AS x FROM users WHERE id = ?').get(id); } catch { return false; }
  };

  app.get('/api/admin/dashboard', (_req, res) => {
    try {
      // 注意：users 表含 password_hash，必须显式选列，不能 SELECT *
      const users = getDB().prepare(
        'SELECT id, numeric_id, display_name, email, username, status, email_verified, created_at, last_active_at FROM users ORDER BY created_at DESC'
      ).all();
      res.json({
        ok: true,
        data: {
          users,
          agentCount: adminCount('SELECT COUNT(*) AS c FROM agents'),
          chatCount: adminCount('SELECT COUNT(*) AS c FROM chats'),
          msgCount: adminCount('SELECT COUNT(*) AS c FROM messages'),
          sessionCount: adminCount('SELECT COUNT(*) AS c FROM user_sessions WHERE revoked_at IS NULL AND expires_at > ?', [Date.now()]),
          usage: UsageTracker.getStats(),
          inviteCodes: listInviteCodes(),
        },
      });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/admin/usage', (req, res) => {
    try {
      const limit = Math.min(Math.max(parseInt(String(req.query.limit)) || 50, 1), 500);
      res.json({ ok: true, recent: UsageTracker.getRecentRecords(limit) });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ── 封禁 / 解封（同时吊销会话，让封禁立即生效）──
  app.post('/api/admin/users/:id/ban', (req, res) => {
    try {
      const userId = String(req.params.id);
      if (!userExists(userId)) {
        return res.status(404).json({ ok: false, error: `用户不存在：${userId}` });
      }
      const d = getDB();
      d.run("UPDATE users SET status = 'banned', updated_at = ? WHERE id = ?", [Date.now(), userId]);
      try { d.run('UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', [Date.now(), userId]); } catch { /* 表结构升级中则忽略 */ }
      recordAudit({ action: 'user.ban', actor: 'admin-token', target: userId, ip: actorFromReq(req).ip });
      res.json({ ok: true, message: '已封禁，该用户会话已全部吊销' });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ── 审计日志查询（2026-12-05 新增）──
  app.get('/api/admin/audit-logs', (req, res) => {
    try {
      const limit = Math.min(Math.max(parseInt(String(req.query.limit)) || 50, 1), 500);
      const action = req.query.action ? String(req.query.action) : undefined;
      res.json({ ok: true, logs: listAudit({ limit, action }) });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });
  app.post('/api/admin/users/:id/unban', (req, res) => {
    try {
      const userId = String(req.params.id);
      if (!userExists(userId)) {
        return res.status(404).json({ ok: false, error: `用户不存在：${userId}` });
      }
      getDB().run("UPDATE users SET status = 'offline', updated_at = ? WHERE id = ?", [Date.now(), userId]);
      recordAudit({ action: 'user.unban', actor: 'admin-token', target: userId, ip: actorFromReq(req).ip });
      res.json({ ok: true, message: '已解封' });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ── 删除用户（级联清理；需请求体 confirm=true，前端另有二次确认）──
  // 只删除「该用户是唯一参与者」的会话；含其他成员的群聊保留（仅移除其成员身份），
  // 避免误删他人数据。
  app.delete('/api/admin/users/:id', (req, res) => {
    try {
      if (!req.body || req.body.confirm !== true) {
        return res.status(400).json({ ok: false, error: '需要确认：请求体必须带 { confirm: true }' });
      }
      const userId = String(req.params.id);
      const d = getDB();
      const swept: string[] = [];

      // 0) 先记下该用户的智能体，稍后清理其参与记录/记忆/消息
      let myAgents: string[] = [];
      try { myAgents = d.prepare('SELECT id FROM agents WHERE user_id = ?').all(userId).map((r: any) => r.id); } catch { myAgents = []; }

      // 0.5) 先算出「该用户独占的会话」——必须在清理 participants 之前查，
      //      否则该用户的 participant 行被删光后就再也查不到会话了（顺序 bug 修复）。
      //      判定：会话里除该用户本人及其名下智能体之外，没有其他参与者。
      let doomed: string[] = [];
      try {
        const myChats = d.prepare('SELECT chat_id FROM participants WHERE user_id = ?').all(userId).map((r: any) => r.chat_id);
        for (const cid of myChats) {
          const rows = d.prepare('SELECT user_id, agent_id FROM participants WHERE chat_id = ?').all(cid) as any[];
          const others = rows.filter((r: any) => r.user_id !== userId && !(r.agent_id && myAgents.includes(r.agent_id))).length;
          if (others === 0) doomed.push(cid);
        }
      } catch { doomed = []; }

      // 1) 动态清理所有带 user_id 列的表（表名来自 sqlite_master，非用户输入）
      let tables: string[] = [];
      try {
        tables = d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r: any) => r.name);
      } catch { tables = []; }
      for (const t of tables) {
        if (t === 'users') continue;
        try {
          const cols = d.prepare(`PRAGMA table_info(${t})`).all().map((c: any) => c.name);
          if (cols.includes('user_id')) { d.run(`DELETE FROM ${t} WHERE user_id = ?`, [userId]); swept.push(t); }
        } catch { /* 单表失败不影响整体 */ }
      }

      // 2) 列名特殊的关联表
      try { d.run('DELETE FROM messages WHERE sender_id = ?', [userId]); } catch {}
      try { d.run('DELETE FROM friendships WHERE from_user_id = ? OR to_user_id = ?', [userId, userId]); } catch {}
      for (const aid of myAgents) {
        try { d.run('DELETE FROM participants WHERE agent_id = ?', [aid]); } catch {}
        try { d.run('DELETE FROM chat_memories WHERE agent_id = ?', [aid]); } catch {}
        try { d.run('DELETE FROM messages WHERE sender_id = ?', [aid]); } catch {}
      }

      // 3) 删除该用户独占的会话（含其智能体参与的私聊），避免留下空壳
      for (const cid of doomed) {
        try { d.run('DELETE FROM messages WHERE chat_id = ?', [cid]); } catch {}
        try { d.run('DELETE FROM participants WHERE chat_id = ?', [cid]); } catch {}
        try { d.run('DELETE FROM chat_memories WHERE chat_id = ?', [cid]); } catch {}
        try { d.run('DELETE FROM chats WHERE id = ?', [cid]); } catch {}
      }

      // 4) 最后删用户本体
      d.run('DELETE FROM users WHERE id = ?', [userId]);
      recordAudit({ action: 'user.delete', actor: 'admin-token', target: userId, details: { sweptTables: swept, removedChats: doomed.length }, ip: actorFromReq(req).ip });
      res.json({ ok: true, message: '用户及关联数据已删除', sweptTables: swept, removedChats: doomed.length });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ── 管理后台：聊天模式模板 CRUD ──
  // 模板正文上限：核心层只校验「是字符串」，不限长；这里兜住误粘贴整篇文档撑爆 prompt 与配置文件
  const MAX_TEMPLATE_LEN = 20000;

  /** 统一错误响应：前端契约是 { ok, error }；缺 ok 会让 loadTemplates 走「无数据」分支静默空白 */
  const tplFail = (res: any, status: number, error: string) => res.status(status).json({ ok: false, error });

  app.get('/api/admin/chat-mode-templates', (_req, res) => {
    try {
      // deleted：墓碑清单（已删除的内置模板），前端据此提供「恢复默认」入口
      res.json({ ok: true, templates: getAllTemplates(), deleted: getDeletedTemplates() });
    } catch (err: any) {
      tplFail(res, 500, err.message);
    }
  });

  app.get('/api/admin/chat-mode-templates/:mode/:phase', (req, res) => {
    try {
      const { mode, phase } = req.params;
      // B12: GET 同样走白名单（与 POST/DELETE 一致），并让 TS 收窄 mode 类型
      if (!isValidTemplateMode(mode) || !isValidTemplatePhase(mode, phase)) return tplFail(res, 400, '非法的 mode/phase（白名单校验失败）');
      const template = getTemplate(mode, phase);
      if (!template) return tplFail(res, 404, '模板不存在');
      res.json({ ok: true, template });
    } catch (err: any) {
      tplFail(res, 500, err.message);
    }
  });

  app.post('/api/admin/chat-mode-templates', (req, res) => {
    try {
      const { mode, phase, template, forceJson, jsonSchema } = req.body || {};
      if (!mode || !phase || !template) return tplFail(res, 400, 'mode/phase/template 必填');
      // B12: 白名单校验，阻断 '__proto__' 等原型污染与非法阶段；template 必须为字符串
      if (!isValidTemplateMode(mode) || !isValidTemplatePhase(mode, phase)) return tplFail(res, 400, '非法的 mode/phase（白名单校验失败）');
      if (typeof template !== 'string') return tplFail(res, 400, 'template 必须为字符串');
      if (template.length > MAX_TEMPLATE_LEN) return tplFail(res, 400, `模板内容过长（${template.length} > ${MAX_TEMPLATE_LEN} 字符）`);
      // forceJson 只接受布尔；jsonSchema 只接受普通对象或 null（数组/字符串会污染渲染与持久化文件）
      if (forceJson !== undefined && typeof forceJson !== 'boolean') return tplFail(res, 400, 'forceJson 必须为布尔值');
      if (jsonSchema !== undefined && jsonSchema !== null && (typeof jsonSchema !== 'object' || Array.isArray(jsonSchema))) {
        return tplFail(res, 400, 'jsonSchema 必须是 JSON 对象或 null');
      }
      const existed = !!getTemplate(mode, phase);
      setTemplate(mode, phase, { template, forceJson: !!forceJson, jsonSchema: jsonSchema ?? undefined }, true);
      const details = { forceJson: !!forceJson, hasSchema: !!jsonSchema, length: template.length };
      // 审计写两处：recordAudit → /api/admin/audit-logs 可查；inbox → 收件箱可见
      if (existed) recordAudit({ action: 'template.update', actor: 'admin-token', target: `${mode}.${phase}`, details, ip: actorFromReq(req).ip });
      else recordAudit({ action: 'template.create', actor: 'admin-token', target: `${mode}.${phase}`, details, ip: actorFromReq(req).ip });
      if (inboxManager) addAuditLog(inboxManager, existed ? 'template_updated' : 'template_created', { mode, phase, forceJson: !!forceJson, hasSchema: !!jsonSchema });
      res.json({ ok: true, created: !existed, message: '模板已保存，热重载已生效' });
    } catch (err: any) {
      tplFail(res, 500, err.message);
    }
  });

  app.delete('/api/admin/chat-mode-templates/:mode/:phase', (req, res) => {
    try {
      const { mode, phase } = req.params;
      // B12: 删除同样走白名单，防 '__proto__.x' 之类路径注入
      if (!isValidTemplateMode(mode) || !isValidTemplatePhase(mode, phase)) return tplFail(res, 400, '非法的 mode/phase（白名单校验失败）');
      const ok = deleteTemplate(mode, phase, true);
      if (!ok) return tplFail(res, 404, '模板不存在');
      recordAudit({ action: 'template.delete', actor: 'admin-token', target: `${mode}.${phase}`, ip: actorFromReq(req).ip });
      if (inboxManager) addAuditLog(inboxManager, 'template_deleted', { mode, phase });
      res.json({ ok: true, message: '模板已删除，热重载已生效' });
    } catch (err: any) {
      tplFail(res, 500, err.message);
    }
  });

  // ── 恢复默认：删掉内置模板后唯一的回退入口（否则只能手改配置文件或重启）──
  app.post('/api/admin/chat-mode-templates/:mode/:phase/reset', (req, res) => {
    try {
      const { mode, phase } = req.params;
      if (!isValidTemplateMode(mode) || !isValidTemplatePhase(mode, phase)) return tplFail(res, 400, '非法的 mode/phase（白名单校验失败）');
      const ok = resetTemplate(mode, phase, true);
      if (!ok) return tplFail(res, 404, '该阶段没有内置默认模板可恢复');
      recordAudit({ action: 'template.reset', actor: 'admin-token', target: `${mode}.${phase}`, ip: actorFromReq(req).ip });
      if (inboxManager) addAuditLog(inboxManager, 'template_reset', { mode, phase });
      res.json({ ok: true, message: '已恢复为内置默认模板', template: getTemplate(mode, phase) });
    } catch (err: any) {
      tplFail(res, 500, err.message);
    }
  });

  app.post('/api/admin/chat-mode-templates/reset-all', (req, res) => {
    try {
      resetAllTemplates(true);
      recordAudit({ action: 'template.reset_all', actor: 'admin-token', target: '*', ip: actorFromReq(req).ip });
      if (inboxManager) addAuditLog(inboxManager, 'template_reset_all', {});
      res.json({ ok: true, message: '全部模板已恢复为内置默认值', templates: getAllTemplates() });
    } catch (err: any) {
      tplFail(res, 500, err.message);
    }
  });

  // ══════════════════════════════════════════════════════════════════
  // ── 2026-12-22 新增：流量 / 下载统计（读 nginx 日志）──
  // 背景：后台此前只有用户/用量/邀请码，没有「网站浏览量」「下载量」。
  //   这两个数只存在于 nginx 日志（/var/log/nginx/access.log 与 dl.log），
  //   此前只能 ssh 上去 grep。这里提供一个聚合接口给 admin.html 用。
  // 数据源：
  //   dl.log    → 下载（tar.gz / install.sh / install.ps1 / version.txt），nginx 专门打的 dllog
  //   access.log→ 全站请求（用于估算首页/页面浏览量）
  // 说明：日志不存在（如非 nginx 环境/Windows 本地）时返回空而**不是**报错，
  //   前端据此显示「本环境无 nginx 日志」。
  // ══════════════════════════════════════════════════════════════════
  const NGINX_DIR = String(process.env.NGINX_LOG_DIR || '/var/log/nginx');
  const readLogTail = async (file: string, maxBytes = 8 * 1024 * 1024): Promise<string> => {
    try {
      const fs = await import('fs');
      const path = await import('path');
      const full = path.join(NGINX_DIR, file);
      if (!fs.existsSync(full)) return '';
      const st = fs.statSync(full);
      const start = Math.max(0, st.size - maxBytes);
      const fd = fs.openSync(full, 'r');
      try {
        const len = st.size - start;
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, start);
        return buf.toString('utf8');
      } finally { fs.closeSync(fd); }
    } catch { return ''; }
  };
  /** 从 dl.log 行解析：`IP - 时间 "GET /path HTTP/1.1" 200 size "ua"` */
  const parseDlLine = (line: string): { path: string; ua: string } | null => {
    const m = line.match(/"\w+ ([^ ]+) [^"]*" \d+ \d+ "([^"]*)"/);
    if (!m) return null;
    const raw = m[1].split('?')[0];
    let p = raw;
    try { p = decodeURIComponent(raw); } catch { /* keep raw */ }
    return { path: p, ua: m[2] || '' };
  };
  app.get('/api/admin/traffic', async (_req, res) => {
    try {
      const dlText = await readLogTail('dl.log');
      const accText = await readLogTail('access.log');
      if (!dlText && !accText) {
        return res.json({ ok: true, available: false, reason: 'no_nginx_logs', downloads: {}, downloadsByUa: {}, pageViews: 0, pages: {}, totalRequests: 0 });
      }
      // ── 下载：按路径计数 + 按 UA 粗分类（curl/PowerShell=脚本用户，Mobile=手机，其他=浏览器）──
      const downloads: Record<string, number> = {};
      const uaClass: Record<string, number> = { script: 0, mobile: 0, browser: 0, other: 0 };
      let dlLines = 0;
      for (const line of dlText.split('\n')) {
        if (!line.trim()) continue;
        const p = parseDlLine(line);
        if (!p) continue;
        dlLines++;
        downloads[p.path] = (downloads[p.path] || 0) + 1;
        const ua = p.ua.toLowerCase();
        if (ua.includes('curl') || ua.includes('powershell') || ua.includes('wget') || ua.includes('python')) uaClass.script++;
        else if (ua.includes('mobile') || ua.includes('iphone') || ua.includes('android')) uaClass.mobile++;
        else if (ua.includes('mozilla')) uaClass.browser++;
        else uaClass.other++;
      }
      // ── 访问量：access.log 中 GET / 为首页浏览；再按 path 聚合（过滤掉机器心跳/扫描）──
      const pages: Record<string, number> = {};
      let pageViews = 0, totalRequests = 0;
      for (const line of accText.split('\n')) {
        if (!line.trim()) continue;
        const m = line.match(/"(\w+) ([^ ]+) [^"]*" (\d+) /);
        if (!m) continue;
        totalRequests++;
        const method = m[1], path0 = m[2].split('?')[0];
        if (method !== 'GET' && method !== 'HEAD') continue;
        if (path0 === '/' || path0 === '/index.html' || path0 === '/chat/' || path0 === '/download.html') {
          pageViews++;
        }
        // 只保留「不是心跳/中继/API」的页面路径，避免一堆 /api 把排行冲掉
        if (!path0.startsWith('/api/') && !path0.startsWith('/mesh-platform/') && !path0.startsWith('/ws')) {
          pages[path0] = (pages[path0] || 0) + 1;
        }
      }
      const topPages = Object.entries(pages).sort((a, b) => b[1] - a[1]).slice(0, 15)
        .map(([path, count]) => ({ path, count }));
      const topDownloads = Object.entries(downloads).sort((a, b) => b[1] - a[1]).slice(0, 20)
        .map(([path, count]) => ({ path, count }));
      res.json({
        ok: true,
        available: true,
        dlLines,
        downloads,
        topDownloads,
        downloadsByUa: uaClass,
        pageViews,
        pages,
        topPages,
        totalRequests,
      });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ══════════════════════════════════════════════════════════════════
  // ── 2026-12-22 新增：群发消息 + 单账号发消息（admin → 用户收件箱）──
  // 背景：管理后台之前只能「看用户 + 封禁/删除」，没有任何主动发消息的能力。
  //   用户问「群发消息、单个账号发消息，灵犀引擎里的信箱能不能收到」——之前答案是不能：
  //   收件箱(Inbox)只有引擎自己的系统消息（cron/webhook/审计），没有外部写入入口。
  // 设计：POST /api/admin/broadcast { to: 'all' | userId[] , title, content, kind? }
  //   - 每个收件人往 Inbox 写一条 (type='system')，前端「📦 收件箱」可见、未读角标 +1
  //   - 同时 broadcast({type:'inbox.new', ...}) 让在线用户立刻刷新角标
  //   - kind 可用于标注来源（audit/announce/…），默认 'announce' —— 仅作提示，不参与鉴权
  // 注意：Inbox 是全局表（无 user_id 列），所以「给某个用户发」的记录所有人可见。
  //   ← 这是现状，不在这里改表结构（避免动到已上线数据）；返回里已标 `shared: true`。
  // ══════════════════════════════════════════════════════════════════
  app.post('/api/admin/broadcast', (req, res) => {
    try {
      const body = req.body || {};
      const title = String(body.title || '').trim().slice(0, 200);
      const content = String(body.content || '').trim().slice(0, 20000);
      if (!title) return res.status(400).json({ ok: false, error: 'title 必填' });
      if (!content) return res.status(400).json({ ok: false, error: 'content 必填' });
      const kind = String(body.kind || 'announce').trim().slice(0, 40) || 'announce';

      // 收件人：'all' / 数组 / 单字符串
      let targets: string[] = [];
      if (Array.isArray(body.to)) targets = body.to.map((x: any) => String(x));
      else if (typeof body.to === 'string' && body.to) targets = [body.to];

      // 是否给全体 —— 目前 Inbox 是全局共享表：一条记录所有用户都能看到。
      //   所以「群发」= 写一条（无需按用户重复写，多写反而在列表里重复）。
      //   「给单个账号发」= 写一条并在标题前面标注目标账号，便于后台人肉区分；
      //   真正按用户隔离的收件箱需要给 inbox 表加 user_id —— 属于表结构变更，暂不做。
      const toAll = targets.length === 0 || targets.includes('all');
      const targetLabel = toAll ? '全体' : targets.join(',');
      const item = inboxManager.add('system', `[管理员通知 → ${targetLabel}] ${title}`, content);
      // 给在线客户端推一条事件 → 前端立刻刷新未读角标
      try {
        if (_broadcast) _broadcast({
          type: 'inbox.new',
          id: item.id,
          title: item.title,
          content: item.content,
          kind,
          target: toAll ? 'all' : targets,
          timestamp: Date.now(),
        });
      } catch { /* broadcast 失败不影响已写入的收件箱 */ }
      recordAudit({ action: 'admin.broadcast', actor: 'admin-token', target: targetLabel, details: { title, kind, chars: content.length }, ip: actorFromReq(req).ip });
      res.json({ ok: true, id: item.id, target: toAll ? 'all' : targets, shared: true });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });
}
