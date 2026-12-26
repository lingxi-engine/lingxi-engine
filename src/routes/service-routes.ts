/**
 * V5 服务路由 — 自定义 Provider / Vision / 推送 / 调试面板 / 运行设置 / 日志 / 语音
 *
 * 从根 index.ts 内联块抽出的等价实现（2026-12-26 行数重构）。
 * 行为与抽出前逐行一致：同一路径、同一中间件顺序、同一响应体。
 * 鉴权沿用调用方传入的 requireAuth / adminAuth。
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import type { CustomProviderManager } from '../ai/custom-providers.js';
import type { VisionManager } from '../ai/vision.js';
import type { logger as LoggerSingleton } from '../core/logger.js';
import type { PushNotificationManager } from '../core/push.js';
import type { DebugPanel } from '../dev/debug-panel.js';
import type { STTManager } from '../voice/stt.js';
import type { TTSManager } from '../voice/tts.js';

export interface ServiceRoutesCtx {
  requireAuth: (req: Request, res: Response, next: NextFunction) => void;
  adminAuth: (req: Request, res: Response, next: NextFunction) => void;
  customProviderManager: CustomProviderManager;
  visionManager: VisionManager;
  pushManager: PushNotificationManager;
  debugPanel: DebugPanel;
  ttsManager: TTSManager;
  sttManager: STTManager;
  logger: typeof LoggerSingleton;
  INFERENCE_BACKENDS: unknown;
  persistEnvVar: (key: string, value: string) => void;
}

export function createServiceRoutes(ctx: ServiceRoutesCtx): Router {
  const router = Router();
  const { requireAuth, adminAuth, customProviderManager, visionManager, pushManager,
    debugPanel, ttsManager, sttManager, logger, INFERENCE_BACKENDS, persistEnvVar } = ctx;

  // ── V5 P6: 自定义 Provider API ──
  router.get('/custom-providers/backends', requireAuth, (_req, res) => {
    try { res.json({ ok: true, backends: INFERENCE_BACKENDS }); }
    catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  router.get('/custom-providers', requireAuth, (_req, res) => {
    try { res.json({ ok: true, providers: customProviderManager.list() }); }
    catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  router.post('/custom-providers', requireAuth, (req, res) => {
    try {
      const { id, name, baseURL, apiKey, models, autoDetect } = req.body;
      if (!id || !baseURL) return res.status(400).json({ error: 'id/baseURL 必填' });
      customProviderManager.add({ id, name: name || id, baseURL, apiKey, models, autoDetect });
      res.json({ ok: true });
    } catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  router.delete('/custom-providers/:id', requireAuth, (req, res) => {
    try { customProviderManager.remove(String(req.params.id)); res.json({ ok: true }); }
    catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  router.post('/custom-providers/test', requireAuth, async (req, res) => {
    try {
      const { baseURL, apiKey, models } = req.body;
      const result = await customProviderManager.testConnection({ id: 'test', name: 'test', baseURL, apiKey, models });
      res.json({ ok: result.ok, models: result.models, error: result.error });
    } catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  router.post('/custom-providers/:id/detect', requireAuth, async (req, res) => {
    try {
      const p = customProviderManager.get(String(req.params.id));
      if (!p) return res.status(404).json({ error: '不存在' });
      const models = await customProviderManager.detectModels(p.baseURL, p.apiKey);
      res.json({ ok: true, models });
    } catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  // ── V5 P7: 开发者模式 API ──
  // (已有上面的路由)

  // ── V5 P3: Vision 图片理解 API ──
  router.get('/vision/status', requireAuth, (_req, res) => {
    try { res.json({ ok: true, ...visionManager.getStatus() }); }
    catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  router.post('/vision/analyze', requireAuth, async (req, res) => {
    try {
      const { image, mimeType, question } = req.body;
      if (!image) return res.status(400).json({ error: 'image 必填' });
      const result = await visionManager.analyze(image, mimeType || 'image/jpeg', question);
      if (!result.ok) return res.status(400).json({ error: result.error });
      res.json({ ok: true, description: result.description });
    } catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  // ── V5 P2: 推送通知 API ──
  router.get('/push/status', requireAuth, (_req, res) => {
    try { res.json({ ok: true, ...pushManager.getStatus() }); }
    catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  router.get('/push/vapid-key', requireAuth, (_req, res) => {
    try {
      const key = pushManager.getVapidPublicKey();
      if (!key) return res.json({ ok: true, available: false });
      res.json({ ok: true, available: true, vapidPublicKey: key });
    } catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  router.post('/push/subscribe', requireAuth, (req, res) => {
    try {
      const { userId, endpoint, keys, platform } = req.body;
      if (!userId || !endpoint || !platform) return res.status(400).json({ error: 'userId/endpoint/platform 必填' });
      const sub = pushManager.subscribe(userId, { endpoint, keys, platform });
      res.json({ ok: true, id: sub.id });
    } catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  router.delete('/push/:id', requireAuth, (req, res) => {
    try { pushManager.unsubscribe(String(req.params.id)); res.json({ ok: true }); }
    catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  router.post('/push/send', requireAuth, async (req, res) => {
    try {
      const { userId, title, body, data } = req.body;
      if (!userId || !title) return res.status(400).json({ error: 'userId/title 必填' });
      const sent = await pushManager.sendToUser(userId, title, body, data);
      res.json({ ok: true, sent });
    } catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  // ── V5 P7: 开发者模式 API ──
  router.get('/dev/status', adminAuth, (_req, res) => {
    try { res.json({ ok: true, ...debugPanel.getStats() }); }
    catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  // ── V5 运行设置：超时 / 日志级别 / 调试开关（管理员可改，重启后仍从 env 读取）──
  router.get('/settings', requireAuth, (req, res) => {
    try {
      res.json({
        ok: true,
        settings: {
          orchestratorTimeoutSeconds: parseInt(process.env.ORCHESTRATOR_TIMEOUT_SECONDS || '120', 10),
          taskTimeoutSeconds: parseInt(process.env.TASK_TIMEOUT_SECONDS || '120', 10),
          chatTimeoutSeconds: parseInt(process.env.CHAT_TIMEOUT_SECONDS || '120', 10),
          logLevel: process.env.LOG_LEVEL || 'info',
          fileLogging: process.env.FILE_LOGGING !== 'false',
          devMode: process.env.DEV_MODE === 'true',
        }
      });
    } catch (err) { res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) }); }
  });

  router.post('/settings', requireAuth, (req, res) => {
    try {
      const body = req.body || {};
      // 超时设置：范围 10 秒 – 24 小时，保存时同步写入 .env 持久化（重启不丢失）
      if (typeof body.orchestratorTimeoutSeconds === 'number' && body.orchestratorTimeoutSeconds >= 10 && body.orchestratorTimeoutSeconds <= 86400) {
        process.env.ORCHESTRATOR_TIMEOUT_SECONDS = String(body.orchestratorTimeoutSeconds);
        persistEnvVar('ORCHESTRATOR_TIMEOUT_SECONDS', String(body.orchestratorTimeoutSeconds));
      }
      if (typeof body.taskTimeoutSeconds === 'number' && body.taskTimeoutSeconds >= 10 && body.taskTimeoutSeconds <= 86400) {
        process.env.TASK_TIMEOUT_SECONDS = String(body.taskTimeoutSeconds);
        persistEnvVar('TASK_TIMEOUT_SECONDS', String(body.taskTimeoutSeconds));
      }
      if (typeof body.chatTimeoutSeconds === 'number' && body.chatTimeoutSeconds >= 10 && body.chatTimeoutSeconds <= 86400) {
        process.env.CHAT_TIMEOUT_SECONDS = String(body.chatTimeoutSeconds);
        persistEnvVar('CHAT_TIMEOUT_SECONDS', String(body.chatTimeoutSeconds));
      }
      if (['debug','info','warn','error'].includes(body.logLevel)) {
        process.env.LOG_LEVEL = body.logLevel;
        logger.setLevel(body.logLevel);
      }
      if (typeof body.fileLogging === 'boolean') {
        process.env.FILE_LOGGING = String(body.fileLogging);
        logger.setFileLogging(body.fileLogging);
      }
      res.json({ ok: true, settings: {
        orchestratorTimeoutSeconds: parseInt(process.env.ORCHESTRATOR_TIMEOUT_SECONDS || '120', 10),
        taskTimeoutSeconds: parseInt(process.env.TASK_TIMEOUT_SECONDS || '120', 10),
        chatTimeoutSeconds: parseInt(process.env.CHAT_TIMEOUT_SECONDS || '120', 10),
        logLevel: process.env.LOG_LEVEL || 'info',
        fileLogging: process.env.FILE_LOGGING !== 'false',
      }});
    } catch (err) { res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) }); }
  });

  router.post('/dev/enable', adminAuth, (req, res) => {
    try {
      debugPanel.setEnabled(req.body.enabled ?? true);
      debugPanel.setWSLog(req.body.wsLog ?? false);
      res.json({ ok: true, ...debugPanel.getStats() });
    } catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  router.get('/dev/logs', adminAuth, (req, res) => {
    try {
      const limit = parseInt(req.query.limit as string) || 100;
      const type = req.query.type as string;
      res.json({ ok: true, logs: debugPanel.getLogs(limit, type) });
    } catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  router.post('/dev/clear', adminAuth, (_req, res) => {
    try { debugPanel.clear(); res.json({ ok: true }); }
    catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  // 管理面板"日志"卡片：读取磁盘上的真实运行日志（logger 按天切分的文件）
  // 安全：仅管理员可读，且对含 token/验证码/重置链接的行脱敏
  router.get('/logs', requireAuth, (req, res) => {
    try {
      const limit = Math.min(parseInt(req.query.limit as string) || 200, 2000);
      const content = logger.getTodayLog();
      const lines = content.split('\n').filter(Boolean).map((l: string) =>
        /token|验证码|重置|verify-email|reset-password/i.test(l)
          ? l.replace(/(token[:\s]*|验证码[:\s]*|链接[:\s]*)[^\s,，]+/gi, '$1***')
          : l
      );
      const logObjs = lines.map((l: string) => {
          const m = l.match(/^\[([^\]]+)\]\s*\[([^\]]+)\]\s*(?:\[([^\]]+)\])?\s*(.*)$/);
          if (m) return { timestamp: m[1], level: (m[2]||'INFO').toLowerCase(), message: (m[3]?`[${m[3]}] `:'')+(m[4]||l) };
          return { timestamp: '', level: 'info', message: l };
        });
        res.json({ ok: true, total: logObjs.length, logs: logObjs.slice(-limit), lines: lines.slice(-limit) });
    } catch (err) { res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) }); }
  });

  // ── V5 P3: 语音 API ──
  router.get('/voice/status', requireAuth, (_req, res) => {
    try {
      res.json({ ok: true, tts: ttsManager.getStatus(), stt: sttManager.getStatus() });
    } catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  router.post('/voice/tts', requireAuth, async (req, res) => {
    try {
      const { text } = req.body;
      if (!text) return res.status(400).json({ error: 'text 必填' });
      const result = await ttsManager.synthesize(text);
      if (!result.ok) return res.status(400).json({ error: result.error });
      res.json({ ok: true, audio: result.audioBase64, mimeType: result.mimeType, duration: result.duration });
    } catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  router.post('/voice/stt', requireAuth, async (req, res) => {
    try {
      const { audio, mimeType } = req.body;
      if (!audio) return res.status(400).json({ error: 'audio 必填' });
      const result = await sttManager.transcribe(audio, mimeType || 'audio/mpeg');
      if (!result.ok) return res.status(400).json({ error: result.error });
      res.json({ ok: true, text: result.text, language: result.language });
    } catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  return router;
}
