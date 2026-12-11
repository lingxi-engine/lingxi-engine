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
}

export function registerAdminConsoleRoutes(app: Express, ctx: AdminConsoleContext): void {
  const { inboxManager } = ctx;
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
}
