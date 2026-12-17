/**
 * 杂项路由 — 联邦通信、Mesh、标签、时间、工作区模式、群聊模式
 */
import { createPublicKey } from 'crypto';
import { readFileSync, statSync } from 'fs';
import { join, resolve, extname, isAbsolute, basename } from 'path';
import { Router } from 'express';
import { startInstanceMesh, setPeerMessageHandler, setPeerTaskHandler, setPeerKeyHandler, sendPeerMessage, getMeshInfo, getInstanceId, setUsersProvider, type PeerMessage } from '../core/instance-mesh.js';
import { verifyMeshSignature, meshMessageRateLimit, loadOrCreateFederationKeyPair, signMeshMessage, toBase64URL, fromBase64URL } from '../core/mesh-security.js';
import { isInsideBase, realpathInsideBase } from '../core/path-guard.js';
import { processUserMessage } from '../core/ws-handler.js';
import { adminAuth } from '../middleware/admin-auth.js';
import { isTrustedLocalSource } from '../middleware/jwt-auth.js';
import { timingSafeTokenEqual } from '../security/token-compare.js';
import type { ServerContext } from '../server/context.js';
import { getAiCallStats, listAiCalls, type AiCallStatus } from '../storage/ai-calls.js';
import { getChatMode, setChatMode, CHAT_MODES, listUsers, addMessage } from '../storage/db.js';
import { getWorkspaceRoot } from '../tools/builtin.js';
// ★ FIX-DOC-PREVIEW(2026-12-17): Word/Excel/PPT/PDF 报告此前无法在网页里打开，走这里抽文本
import { readOfficeDocument } from '../tools/office-reader.js';

export function createMiscRoutes(ctx: ServerContext): Router {
  const router = Router();
  const { router: msgRouter, broadcast, dataDir } = ctx;
  // ── 统一信任判定（2026-12-04 安全修复）──
  // 复用 jwt-auth 的 isTrustedLocalSource：XFF 取链尾 + socket 双重复核 + 未知取值 fail-closed。
  // 本文件原先自带一份简化版 wsTrustLocal，存在三个绕过点：
  //   1) 只看 req.ip，而 index.ts 设了 app.set('trust proxy', 1) → 公网直连可用
  //      X-Forwarded-For: 127.0.0.1 把自己伪装成本机；
  //   2) 地址解析为空时按 loopback 放行（fail-open）；
  //   3) 缺少 socket 复核。
  // 后果：无凭证读取工作区内 .md/.txt/.json/.log/.yaml/.sql 等文件。
  const requireLocalOrUser = (req: any, res: any, next: any) => {
    if ((req as any).user || isTrustedLocalSource(req)) return next();
    return res.status(401).json({ ok: false, error: '未登录' });
  };

  // B4: 联邦专用 Ed25519 签名密钥对（与 E2EE X25519 身份密钥严格分离，持久化到 dataDir）
  const fedKeys = loadOrCreateFederationKeyPair(dataDir || join(process.cwd(), 'data'));
  const getFederationPublicKey = (instanceId: string): Buffer | null => {
    const peers = (globalThis as any).__federationPeers as Map<string, any> | undefined;
    const rec = peers?.get(instanceId);
    if (!rec || typeof rec.signPublicKey !== 'string') return null;
    try { return fromBase64URL(rec.signPublicKey); } catch { return null; }
  };

  // ── 群聊协作模式 ──
  router.get('/chats/:id/mode', (req, res) => {
    const mode = getChatMode(req.params.id);
    res.json({ ok: true, mode, modes: [...CHAT_MODES] });
  });

  router.post('/chats/:id/mode', requireLocalOrUser, (req, res) => {
    try {
      const { mode } = req.body || {};
      if (!setChatMode(req.params.id, mode)) return res.status(400).json({ error: `无效模式，可选: ${CHAT_MODES.join(', ')}` });
      res.json({ ok: true, mode });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── 工作区模式 ──
  router.get('/workspace-mode', (req, res) => {
    const mode = (globalThis as any).__workspaceMode || 'personal';
    const root = (globalThis as any).__workspaceRoot || process.cwd();
    res.json({ mode, collabMode: mode === 'collab', workspaceRoot: root });
  });

  // 写操作必须鉴权（2026-12-04 修复）：此前完全无守卫，公网无凭证即可把 __workspaceRoot
  // 指到任意目录；/api/rag/scan-workspace 会按该根递归导入 .txt/.md/.json/.log/.csv，
  // 等于把攻击者指定的目录吸进知识库。同时补上路径合法性校验（绝对路径 + 必须存在且是目录）。
  router.post('/workspace-mode', requireLocalOrUser, (req, res) => {
    try {
      const { mode, workspaceRoot } = req.body || {};
      const newMode = mode === 'collab' ? 'collab' : 'personal';
      let newRoot = process.cwd();
      if (typeof workspaceRoot === 'string' && workspaceRoot.trim()) {
        const candidate = workspaceRoot.trim();
        // eslint-disable-next-line no-control-regex -- 故意匹配控制字符，拦截路径注入
        if (/[\u0000-\u001f]/.test(candidate)) return res.status(400).json({ ok: false, error: '路径非法' });
        if (!isAbsolute(candidate)) return res.status(400).json({ ok: false, error: 'workspaceRoot 必须是绝对路径' });
        let st: any;
        try { st = statSync(candidate); } catch { return res.status(400).json({ ok: false, error: `目录不存在：${candidate}` }); }
        if (!st.isDirectory()) return res.status(400).json({ ok: false, error: `不是目录：${candidate}` });
        newRoot = resolve(candidate);
      }
      (globalThis as any).__workspaceMode = newMode;
      (globalThis as any).__workspaceRoot = newRoot;
      res.json({ ok: true, mode: newMode, collabMode: newMode === 'collab', workspaceRoot: newRoot });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err && err.message ? err.message : String(err) });
    }
  });
  // ── 工作区文件预览（v2.1.x：聊天里 `docs/xxx.md` 之类的路径可点击打开）──
  // 安全策略：无论沙箱开关，HTTP 预览一律限制在候选根目录内（分隔符边界 + realpath 复核）；
  // 仅放行文本类扩展名，拦截含 NUL 的二进制内容，单文件上限 1MB。
  const WS_PREVIEW_EXTS = new Set(['.md', '.txt', '.json', '.js', '.mjs', '.cjs', '.jsx', '.tsx', '.ts', '.py',
    '.html', '.htm', '.css', '.scss', '.yml', '.yaml', '.csv', '.log', '.xml', '.svg', '.ini', '.toml',
    '.sh', '.ps1', '.bat', '.sql', '.env.example', '.gitignore', '.dockerfile', '.lock']);
  const WS_PREVIEW_MAX_BYTES = 1024 * 1024;
  // ★ FIX-DOC-PREVIEW(2026-12-17): 二进制文档类（报告常用格式）
  const WS_DOC_EXTS = new Set(['.docx', '.xlsx', '.pptx', '.pdf']);
  const WS_DOC_MAX_BYTES = 50 * 1024 * 1024;
  const WS_DOC_MIME: Record<string, string> = {
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.pdf': 'application/pdf',
  };
  const WS_PREVIEW_MAX_CHARS = 200 * 1000;
  router.get('/workspace/file', (req, res) => {
    try {
      if (!(req as any).user && !isTrustedLocalSource(req)) {
        return res.status(401).json({ ok: false, error: '未登录' });
      }
      const rel = String((req.query as any).path || '').trim();
      if (!rel) return res.status(400).json({ ok: false, error: '缺少 path 参数' });
      // eslint-disable-next-line no-control-regex -- 故意匹配控制字符，拦截路径注入
      if (rel.length > 260 || /[\u0000-\u001f]/.test(rel)) return res.status(400).json({ ok: false, error: '路径非法' });

      // 候选根：工具层 workspace 根优先；沙箱关闭时追加进程目录（AI 常把报告写到项目根 docs/）
      const roots = [getWorkspaceRoot()];
      const sandboxOn = process.env.SANDBOX_ENABLED === 'true';
      if (!sandboxOn) {
        const cwd = process.cwd();
        if (!roots.some((r) => resolve(r) === resolve(cwd))) roots.push(cwd);
      }

      let resolved: string | null = null;
      let lastErr: any = null;
      for (const root of roots) {
        const cand = resolve(root, rel);
        if (!isInsideBase(cand, root)) continue;           // ../ 逃逸
        if (!realpathInsideBase(cand, root)) continue;     // 符号链接 / junction 逃逸
        try {
          const st = statSync(cand);
          if (!st.isFile()) { lastErr = new Error('不是文件'); continue; }
          resolved = cand;
          break;
        } catch (e: any) { lastErr = e; continue; }
      }
      if (!resolved) {
        const code = lastErr && (lastErr as any).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') return res.status(404).json({ ok: false, error: `文件不存在：${rel}` });
        return res.status(403).json({ ok: false, error: `禁止访问工作区外部或非普通文件：${rel}` });
      }

      const ext = extname(resolved).toLowerCase();

      // ★ FIX-DOC-PREVIEW(2026-12-17): 报告是 .docx/.xlsx/.pptx/.pdf 时原来直接 415「不支持预览」。
      //   现在：默认抽文本回 JSON（前端弹层直接能看）；
      //        ?raw=1 时按原样 inline 返回正确 MIME，浏览器/新标签页可以直接打开或另存。
      if (WS_DOC_EXTS.has(ext)) {
        const stDoc = statSync(resolved);
        if (stDoc.size > WS_DOC_MAX_BYTES) {
          return res.status(413).json({ ok: false, error: `文档过大（${stDoc.size} 字节），预览上限 ${Math.round(WS_DOC_MAX_BYTES / 1024 / 1024)}MB` });
        }
        const rawFlag = String((req.query as any).raw || '') === '1' || String((req.query as any).raw || '') === 'true';
        if (rawFlag) {
          res.setHeader('Content-Type', WS_DOC_MIME[ext] || 'application/octet-stream');
          res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(basename(resolved))}`);
          res.setHeader('X-Content-Type-Options', 'nosniff');
          return res.sendFile(resolved);
        }
        const docResult = readOfficeDocument(resolved);
        if (!docResult.ok) return res.status(415).json({ ok: false, error: docResult.error || '文档解析失败' });
        const docFull = docResult.content || '';
        const docTrunc = docFull.length > WS_PREVIEW_MAX_CHARS;
        return res.json({
          ok: true, path: rel, size: stDoc.size, ext, docType: docResult.type,
          truncated: docTrunc, content: docTrunc ? docFull.slice(0, WS_PREVIEW_MAX_CHARS) : docFull,
        });
      }

      if (!WS_PREVIEW_EXTS.has(ext)) return res.status(415).json({ ok: false, error: `不支持预览的文件类型 ${ext || '(无扩展名)'}` });
      const st = statSync(resolved);
      if (st.size > WS_PREVIEW_MAX_BYTES) return res.status(413).json({ ok: false, error: `文件过大（${st.size} 字节），预览上限 1MB` });

      // 2026-12-18 FIX-MD-RAW: 文本类报告（.md/.txt/.csv/...）之前 raw=1 完全被忽略，
      // 新标签页里弹出来的是一坨 JSON（实测 curl 返回 application/json 14024 字节），
      // 用户视角就是「报告打不开」。这里按原样 inline 返回纯文本。
      // 故意统一给 text/plain：.html/.svg 若按 text/html 返回，同源下等于存了一个 XSS 落脚点。
      const rawTextFlag = String((req.query as any).raw || '') === '1' || String((req.query as any).raw || '') === 'true';
      if (rawTextFlag) {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(basename(resolved))}`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return res.sendFile(resolved);
      }

      const buf = readFileSync(resolved);
      if (buf.includes(0)) return res.status(415).json({ ok: false, error: '二进制文件不支持预览' });
      const full = buf.toString('utf8');
      const truncated = full.length > WS_PREVIEW_MAX_CHARS;
      res.json({ ok: true, path: rel, size: st.size, ext, truncated, content: truncated ? full.slice(0, WS_PREVIEW_MAX_CHARS) : full });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err && err.message ? err.message : String(err) });
    }
  });

  // ── 标签 ──
  router.get('/tags', (req, res) => {
    res.json({ ok: true, tags: ['技术', '产品', '设计', '运营', 'SRE', 'AI', '工具', '游戏', '音乐', '写作', '翻译', '法律', '教育', '金融', '医疗', '其他'] });
  });

  // ── 时间 ──
  router.get('/time', (req, res) => {
    const now = new Date();
    res.json({ iso: now.toISOString(), local: now.toLocaleString('zh-CN'), unix: now.getTime(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  });

  // ── AI 调用观测（2026-12-04 新增）──
  // 埋点实现在 src/ai/ai-metrics.ts（OpenAI SDK 原型补丁，随 model-health 一起被 hub 引入，
  // 覆盖全部 25+ 处 chat.completions.create 调用点）；这里只暴露管理端查询。
  // 路径落在 /api/admin/* 下，index.ts 已有全局 adminAuth；这里再显式挂一次做纵深防御
  // （fail-secure：ADMIN_TOKEN 未设置直接 503）。
  router.get('/admin/ai-stats', adminAuth, (req, res) => {
    try {
      const q = (req.query || {}) as any;
      const windowMs = Number(q.windowMs) > 0 ? Number(q.windowMs) : 3600_000;
      const includeProbes = String(q.includeProbes || '') === '1';
      res.json({ ok: true, stats: getAiCallStats({ windowMs, includeProbes }) });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || String(err) });
    }
  });

  router.get('/admin/ai-calls', adminAuth, (req, res) => {
    try {
      const q = (req.query || {}) as any;
      const rawStatus = String(q.status || '');
      const status: AiCallStatus | undefined =
        rawStatus === 'ok' || rawStatus === 'error' || rawStatus === 'aborted' ? rawStatus : undefined;
      const { rows, total, source } = listAiCalls({
        limit: Number(q.limit) > 0 ? Number(q.limit) : 50,
        offset: Number(q.offset) > 0 ? Number(q.offset) : 0,
        model: q.model ? String(q.model) : undefined,
        scene: q.scene ? String(q.scene) : undefined,
        status,
        since: Number(q.since) > 0 ? Number(q.since) : undefined,
      });
      res.json({ ok: true, total, count: rows.length, source, rows });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || String(err) });
    }
  });

  // ── 联邦通信 ──
  const FEDERATION_SECRET = process.env.FEDERATION_SECRET || ''; // fail-secure：未设置时禁用联邦通信，不再使用硬编码默认密钥
  function federationAuth(req: any, res: any, next: any) {
    const secret = req.headers['x-federation-secret'] || req.body?.secret;
    if (!FEDERATION_SECRET) return res.status(503).json({ error: 'FEDERATION_SECRET 未设置，联邦通信已禁用' });
    if (typeof secret !== 'string' || !timingSafeTokenEqual(secret, FEDERATION_SECRET)) return res.status(403).json({ error: '联邦通信密钥错误' });
    next();
  }

  router.post('/federation/register', federationAuth, (req, res) => {
    try {
      const { instanceId, baseUrl, name, signPublicKey } = req.body || {};
      if (!instanceId || !baseUrl) return res.status(400).json({ error: 'instanceId/baseUrl 必填' });
      if (!(globalThis as any).__federationPeers) (globalThis as any).__federationPeers = new Map();
      // B4: 钉住对端 Ed25519 签名公钥（base64url SPKI DER），格式非法拒绝注册
      let pinnedKey: string | undefined;
      if (signPublicKey !== undefined) {
        try {
          const k = createPublicKey({ key: fromBase64URL(String(signPublicKey)), format: 'der', type: 'spki' });
          if ((k as any).asymmetricKeyType !== 'ed25519') throw new Error('not ed25519');
          pinnedKey = String(signPublicKey);
        } catch {
          return res.status(400).json({ error: 'signPublicKey 格式非法（需 base64url 编码的 Ed25519 SPKI DER 公钥）' });
        }
      }
      (globalThis as any).__federationPeers.set(instanceId, { id: instanceId, baseUrl, name: name || instanceId, lastSeen: Date.now(), signPublicKey: pinnedKey });
      console.log(`[Federation] 实例已注册: ${name} (${baseUrl})${pinnedKey ? ' [签名公钥已钉住]' : ' [未提供公钥，消息验签将拒绝]'}`);
      res.json({ ok: true, ourId: process.env.INSTANCE_ID || 'local', ourUrl: `http://${req.headers.host}`, ourSignPublicKey: toBase64URL(fedKeys.publicKey) });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  router.get('/federation/peers', federationAuth, (_req, res) => {
    const peers = (globalThis as any).__federationPeers;
    if (!peers) return res.json({ ok: true, peers: [] });
    res.json({ ok: true, peers: Array.from(peers.values()) });
  });

  router.post('/federation/message', federationAuth, meshMessageRateLimit(30), verifyMeshSignature(getFederationPublicKey), async (req, res) => {
    try {
      const { chatId, content, senderId, senderName } = req.body || {};
      if (!chatId || !content) return res.status(400).json({ error: 'chatId/content 必填' });
      const result = await msgRouter.handleIncoming({ chatId, senderType: 'user', senderId: senderId || 'remote', content: `[${senderName || '远程'}] ${content}` });
      broadcast({ type: 'message.new', chatId, from: senderId || 'remote', senderType: 'user', content: `[${senderName || '远程'}] ${content}`, timestamp: Date.now() });
      for (const resp of result.responses) {
        const replyContent = await msgRouter.generateReply(chatId, resp.agentId, resp.triggerMessage.id);
        if (replyContent) broadcast({ type: 'message.new', chatId, from: `agent:${resp.agentId}`, senderType: 'agent', content: replyContent, timestamp: Date.now() });
      }
      res.json({ ok: true, replies: result.responses.length });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  router.post('/federation/send', federationAuth, async (req, res) => {
    try {
      const { targetInstance, chatId, content, senderId, senderName } = req.body || {};
      const peers = (globalThis as any).__federationPeers;
      if (!peers || !peers.has(targetInstance)) return res.status(404).json({ error: '目标实例未注册' });
      const peer = peers.get(targetInstance);
      // B4: 补联邦密钥头 + Ed25519 签名 + 时间戳（旧实现未带密钥头，对端必 403，链路从未通过）
      const ourId = process.env.INSTANCE_ID || 'local';
      const payload = { type: 'federation.message', chatId, content, senderId, senderName, fromInstance: ourId, toInstance: targetInstance, timestamp: Date.now() };
      const signature = signMeshMessage(payload, fedKeys.privateKey);
      const resp = await fetch(`${peer.baseUrl}/api/federation/message`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-federation-secret': FEDERATION_SECRET, 'x-instance-id': ourId, 'x-signature': signature }, body: JSON.stringify(payload), signal: AbortSignal.timeout(15000) });
      const data = await resp.json();
      res.json(data);
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  return router;
}

/**
 * 设置 Mesh — 实例网格通信
 */
export function setupMesh(ctx: ServerContext, port: number) {
  const { db, manager, router: msgRouter, broadcast } = ctx;
  const meshPlatformUrl = process.env.MESH_PLATFORM_URL || process.env.PLATFORM_URL || '';
  const meshToken = process.env.MESH_TOKEN || process.env.PLATFORM_TOKEN || '';
  let pkgVersion = '0.0.0';
  try { pkgVersion = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')).version || '0.0.0'; } catch {}

  setPeerMessageHandler((msg: PeerMessage) => {
      try {
        if (!msg.content) return;

        // 跨平台好友聊天消息
        const anyMsg = msg as any;
        if (msg.chatId && String(msg.chatId).startsWith('chat-platform-') && anyMsg.fromUserId !== undefined) {
          const chatId = msg.chatId;
          const fromUserId = String(anyMsg.fromUserId);
          const toUserId = String(anyMsg.toUserId || '');

          // 自动创建聊天和参与者
          const existing = db.listChats().find((c: any) => c.id === chatId);
          if (!existing) {
            db.createChat(chatId, 'private');
            db.addParticipant(`p-${chatId}-from`, chatId, fromUserId, undefined, 'member');
            db.addParticipant(`p-${chatId}-to`, chatId, toUserId, undefined, 'member');
            console.log(`[Mesh] 自动创建跨平台聊天 ${chatId}`);
          }

          // 存储消息
          addMessage({
            id: `msg-mesh-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            chatId,
            senderType: 'user',
            senderId: fromUserId,
            content: msg.content,
            type: 'text',
            replyTo: undefined,
            metadata: { fromInstance: msg.fromInstance },
            timestamp: Date.now(),
          });

          // 广播给前端
          broadcast({ type: 'message.new', chatId, from: fromUserId, senderId: fromUserId, senderType: 'user', content: msg.content, timestamp: Date.now() });
          console.log(`[Mesh] 好友消息注入聊天 ${chatId}: ${msg.content.slice(0, 40)}`);
          return;
        }

        // 普通 peer 消息（AI 对话）
        const chatId = resolveMeshChat(msg.chatId, db, manager);
        const senderId = `peer:${msg.fromInstance || 'unknown'}`;
        console.log(`[Mesh] peer 消息注入聊天 ${chatId}: ${msg.content.slice(0, 40)}`);
        processUserMessage(chatId, senderId, msg.content, undefined, msgRouter, broadcast);
      } catch (err: any) { console.error('[Mesh] 处理 peer 消息失败:', err.message); }
    });

    setPeerTaskHandler((msg: PeerMessage) => {
      void (async () => {
        try {
          const agents = manager.list();
          const agent = agents.find((a: any) => a.id === msg.fromAgent) || agents[0];
          if (!agent) { sendPeerMessage({ type: 'peer.response', fromInstance: getInstanceId(), toInstance: msg.fromInstance, content: '本实例没有可用的 AI Agent', taskId: msg.taskId, timestamp: Date.now() }); return; }
          const chatId = resolveMeshChat(msg.chatId, db, manager);
          const goal = msg.goal || msg.content || '';
          console.log(`[Mesh] 执行 peer 任务 (agent=${agent.id}): ${goal.slice(0, 40)}`);
          const reply = await msgRouter.generateReply(chatId, agent.id, `mesh-task-${Date.now()}`, undefined, undefined, goal);
          sendPeerMessage({ type: 'peer.response', fromInstance: getInstanceId(), toInstance: msg.fromInstance, content: reply, taskId: msg.taskId, timestamp: Date.now() });
        } catch (err: any) { sendPeerMessage({ type: 'peer.response', fromInstance: getInstanceId(), toInstance: msg.fromInstance, content: `任务执行失败: ${err.message}`, taskId: msg.taskId, timestamp: Date.now() }); }
      })();
    });

    // 接收对端公钥（用于 P2P 签名验证）
    setPeerKeyHandler((fromInstance: string, publicKey: string) => {
      try {
        console.log(`[Mesh] 存储 peer 公钥: ${fromInstance}`);
        // 这里可以存储到 DB 或内存缓存，供 P2PManager.getSignData 使用
        // 暂存到 global
        if (!(globalThis as any).__meshPeerKeys) (globalThis as any).__meshPeerKeys = new Map();
        (globalThis as any).__meshPeerKeys.set(fromInstance, publicKey);
      } catch (e: any) {
        console.warn('[Mesh] 存储 peer 公钥失败:', e.message);
      }
    });

    if (meshPlatformUrl && meshToken) {
    const agentIds = manager.list().map((a: any) => a.id);
    // 注入用户列表提供器（心跳时带上用户列表）
    setUsersProvider(() => {
      try {
        const all = listUsers() as any[];
        const mapped = all
          .filter((u: any) => u.numeric_id)
          .map((u: any) => ({ numericId: u.numeric_id, displayName: u.display_name || u.username || '', email: u.email || '', userId: u.id }));
        return mapped;
      } catch (e: any) {
        console.warn('[Mesh][Provider] 失败:', e?.message || e);
        return [];
      }
    });
    startInstanceMesh(meshPlatformUrl, meshToken, port, agentIds, pkgVersion);
    console.log(`[Mesh] 已启用，平台: ${meshPlatformUrl}`);

    // 注册本地用户到 Mesh 平台
    try {
      const allUsers = listUsers() as any[];
      for (const u of allUsers) {
        if (!u.numeric_id) continue;
        const regUrl = `${meshPlatformUrl.replace(/\/$/, '')}/api/users/register`;
        fetch(regUrl, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${meshToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ instanceId: getInstanceId(), numericId: u.numeric_id, displayName: u.display_name, email: u.email || '', userId: u.id }),
        }).then(() => {}).catch(() => {});
      }
      const count = allUsers.filter((u: any) => u.numeric_id).length;
      console.log(`[Mesh] 正在注册 ${count} 个本地用户到平台`);
    } catch (e: any) { console.warn('[Mesh] 用户注册失败:', e.message); }
  } else {
    console.log('[Mesh] 未配置 MESH_PLATFORM_URL/MESH_TOKEN，实例组网未启用');
  }
}

function resolveMeshChat(preferred: string | undefined, db: any, manager: any): string {
  if (preferred) {
    const existing = db.listChats().find((c: any) => c.id === preferred);
    if (existing) return preferred;
  }
  const chats = db.listChats();
  if (chats.length > 0) return chats[0].id;
  const chatId = `mesh-${Date.now().toString(36)}`;
  db.createChat(chatId, 'group');
  const firstAgent = manager.list()[0];
  if (firstAgent) db.addParticipant(`p-mesh-${firstAgent.id}`, chatId, undefined, firstAgent.id, 'agent');
  return chatId;
}

/**
 * Mesh REST API 路由
 */
export function createMeshRoutes(_ctx: ServerContext): Router {
  const router = Router();
  const meshPlatformUrl = process.env.MESH_PLATFORM_URL || process.env.PLATFORM_URL || '';
  const meshToken = process.env.MESH_TOKEN || process.env.PLATFORM_TOKEN || '';

  router.get('/mesh/status', (_req, res) => { res.json({ ok: true, ...getMeshInfo() }); });

  router.get('/mesh/peers', async (_req, res) => {
    try {
      if (!meshPlatformUrl || !meshToken) return res.json({ ok: true, instances: [], count: 0, disabled: true });
      const r = await fetch(`${meshPlatformUrl.replace(/\/$/, '')}/api/instances/list`, { headers: { Authorization: `Bearer ${meshToken}` } });
      const d = await r.json() as any;
      const me = getInstanceId();
      const instances = (d.instances || []).filter((i: any) => i.instanceId !== me);
      res.json({ ok: true, instances, count: instances.length });
    } catch (err: any) { res.status(500).json({ ok: false, error: err.message }); }
  });

  router.post('/mesh/send', (req, res) => {
    const { toInstance, content, chatId } = req.body || {};
    if (!toInstance || !content) return res.status(400).json({ error: '需要 toInstance 和 content' });
    const ok = sendPeerMessage({ type: 'peer.message', fromInstance: getInstanceId(), toInstance, content, chatId, timestamp: Date.now() });
    res.json({ ok });
  });

  router.post('/mesh/task', (req, res) => {
    const { toInstance, goal, agentId } = req.body || {};
    if (!toInstance || !goal) return res.status(400).json({ error: '需要 toInstance 和 goal' });
    const taskId = `task-${Date.now().toString(36)}`;
    const ok = sendPeerMessage({ type: 'peer.task', fromInstance: getInstanceId(), toInstance, goal, fromAgent: agentId, taskId, timestamp: Date.now() });
    res.json({ ok, taskId });
  });

  return router;
}
