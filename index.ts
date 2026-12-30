/**
 * Project Hub - 主入口
 */
// 必须最先加载 .env：ESM 中 import 会被提升，若在模块体中调用 dotenvConfig()，
// 则 hub.ts 等模块加载时读取的 process.env.* 全为空。用副作用导入置于首位可修复。
import 'dotenv/config';
// ── patch-v21:applied ★ .env 生效性诊断与覆盖 ──────────────────────────────────────
// 背景：dotenv 默认「不覆盖」已存在于 process.env 的键。若服务由带环境变量的父进程拉起
//（Windows 服务 / IDE / 上层平台 / setx），.env 会被静默遮蔽 → 表现为「改了 .env 却没生效」，
// 且模型路由会跑到意料之外的模型（例如本机 Ollama）上，全程无任何提示。
(() => {
  try {
    const envPath = path.join(process.cwd(), '.env');
    if (!existsSync(envPath)) return;
    const fileVals = new Map<string, string>();
    for (const rawLine of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const k = line.slice(0, eq).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;
      let v = line.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      fileVals.set(k, v);
    }
    const override = String(process.env.LINGXI_ENV_OVERRIDE ?? 'true').toLowerCase() !== 'false';
    const mask = (x: string) => (!x ? x : x.length <= 10 ? `${x.slice(0, 3)}***` : `${x.slice(0, 8)}***`);
    const shadows: string[] = [];
    for (const [k, fv] of fileVals) {
      const pv = process.env[k];
      if (pv === undefined) { process.env[k] = fv; continue; }
      if (pv === fv) continue;
      shadows.push(`${k}: 进程=${mask(pv)} / .env=${mask(fv)}`);
      if (override) process.env[k] = fv;
    }
    if (shadows.length > 0) {
      console.warn(`[ENV-SHADOW] ⚠️ 检测到 ${shadows.length} 个键被父进程环境遮蔽（dotenv 默认不覆盖）`);
      shadows.forEach(l => console.warn(`[ENV-SHADOW]   ${l}`));
      console.warn(override
        ? '[ENV-SHADOW] → 已按 .env 覆盖（LINGXI_ENV_OVERRIDE=false 可关闭该行为）'
        : '[ENV-SHADOW] → 保留进程环境值，.env 未生效！');
    } else {
      console.log(`[ENV-SHADOW] .env 未被遮蔽（${fileVals.size} 个键一致）`);
    }
    console.log(`[ENV] 生效模型配置: DEFAULT_MODEL=${process.env.DEFAULT_MODEL || '(未设)'} | TOOL_MODEL=${process.env.TOOL_MODEL || '(未设)'} | REPLY_MODEL=${process.env.REPLY_MODEL || '(未设)'} | ROUTE_ENABLED=${process.env.ROUTE_ENABLED || '(未设)'} | ALLOW_LOCAL_FALLBACK=${process.env.LINGXI_ALLOW_LOCAL_FALLBACK || '(未设)'}`);
  } catch (e) {
    console.warn('[ENV-SHADOW] 诊断失败（不影响启动）:', (e as Error).message);
  }
})();
// LAN_SECRET 迁移（2026-11-18）：停用 P1-B 自动生成的 per-instance 密钥（跨引擎 HMAC 必失败 → 加好友加不上）。
// 不再自动生成 LAN_SECRET；默认空 = 仅协议头识别（原始设计），跨引擎好友/群组开箱即用。
// 如需私有局域网 HMAC 鉴权，请在所有引擎手动设置相同的 LAN_SECRET。
(() => {
  try {
    const envPath = path.join(process.cwd(), '.env');
    if (!existsSync(envPath)) return;
    const envText = readFileSync(envPath, 'utf8');
    const { text, migrated } = neutralizeAutoLanSecret(envText);
    if (migrated) {
      writeFileSync(envPath, text, 'utf8');
      delete process.env.LAN_SECRET;
      console.log('[LAN] 已停用自动生成的 LAN_SECRET（每实例不同会导致跨引擎加好友 403）。跨引擎好友/群组恢复可用；如需私有局域网鉴权请在所有引擎手动设置相同的 LAN_SECRET。');
    }
  } catch { /* 绝不阻断启动 */ }
})();
import { randomInt, timingSafeEqual } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync } from 'fs';
import { createServer } from 'http';
import * as path from 'path';
import { join } from 'path';
import * as zlib from 'zlib';
import express from 'express';
import multer from 'multer';
import { WebSocketServer, WebSocket } from 'ws';
import { initDB, getDB, closeDB, DB, startAutoSave, saveToDisk, initNumericIdSeq, cleanupExpiredTokens, nextNumericId, userIdVariants, syncAgentToPrivateChats, getFriendshipById, withdrawFriendRequest, deleteAgent as deleteAgentRow, createLanGroup, addLanGroupMember, deleteLanGroup, removeLanGroupMember, getLanGroupMembers, updateUserPassword as dbUpdateUserPassword, revokeUserSessions as dbRevokeUserSessions, upsertLanRemoteIdentity, getFriendshipByPair, getLanGroup, getUserPrivacySettings, setUserPrivacySettings, saveLanGroupInvite, getLanGroupInviteByGroup } from './src/storage/db.js';
// FIX-BACKUP(2026-12-08): 备份实现位于 src/storage/backup.ts（此前从未被 import，
// 导致 (db as any).exportBackup() 运行时必然 TypeError → /api/export/backup 100% 报 500，
// 而 backup-roundtrip.test.ts 直接 import 该死文件，测试全绿、缺陷长期隐身）。
// 注意：只挂载导出方向 —— importBackup 会对 messages.content 调 encryptField()，
// 而 db.ts 读取路径不解密，导入后聊天记录会变成密文，故不暴露导入接口。
import { exportBackup } from './src/storage/backup.js';
// 好友系统安全/功能修复(2026-11-15)：撤回请求 + 好友请求限流

import { AppDirectoryStore } from './src/storage/app-directory.js';
import { apiRateLimit, authRateLimit, loginIpRateLimit, loginAccountRateLimit, codeSendRateLimit } from './src/middleware/rate-limit.js';
import { pairAndCreateRoom, createSameInstanceGroup } from './src/social/same-instance-social.js';
import { MessageRouter } from './src/core/router.js';
import { pickChatMode } from './src/core/chat-modes.js';
import { AIHub } from './src/ai/hub.js';
import { AgentManager } from './src/agents/manager.js';
import { handleWSMessage, wsSubscriptions, processUserMessage, setSubAgentManagerForWS, setWsAuthContext } from './src/core/ws-handler.js';
import { steerManager } from './src/core/steer.js';
import { startInstanceMesh, setPeerMessageHandler, setPeerTaskHandler, sendPeerMessage, getInstanceId, getP2PStats, p2pConnect, isP2PConnected, initP2P, bootstrapP2P, setLanRpcHandler, setUsersProvider, findMeshUserByNumericId, type PeerMessage } from './src/core/instance-mesh.js';
import { startLanDiscovery, getLanPeers, getLanSelfInfo, getLanInstanceId, registerMeshPeer, getMeshPeer, resolveMeshRouteToLanId, announceLanNow, type LanUser } from './src/net/lan-discovery.js';
import { verifyLanRequest, neutralizeAutoLanSecret } from './src/net/lan-transport.js';
import { xlanAlias } from './src/net/lan-identity.js';

/**
 * [安全 2026-12-27 P1] 16 条 /api/lan/peer/* 路由的统一鉴权入口。
 * verifyLanRequest 通过后，把「接收端观测到的发送方身份」注入 req.body（覆盖发送方自报的同名字段）：
 *  - _requestIp：TCP 对端地址（发送方伪造不了），优先 socket.remoteAddress，不信任 X-Forwarded-For / req.ip；
 *  - _fromInstance：按观测 IP 反查 LAN 发现表得到的实例 ID。同机多实例（同 IP）时，用 verifyLanRequest
 *    返回的 from 头在候选里挑选；反查不到或歧义 → 'ip:<addr>' 占位，保证与任何 ownerInstance 都不相等（fail-closed）。
 * 为什么不信 from 头：HMAC 签名体是 timestamp:nonce:path:body，不含 x-lingxi-from（审计 P4），
 * 持 LAN_SECRET 的节点可任意填写该头；TCP 来源 IP + 发现表才是接收端能独立核验的锚点。
 * lan-social.trustOf() 只读这两个字段，不读请求体自报的 ownerInstance/from。
 */
function lanAuthed(req: any, res: any): boolean {
  const from = verifyLanRequest(req, res);
  if (from === null) return false;
  const body = (req.body ??= {});
  // [安全 2026-12-27 P1] HTTP 路径永远不是 Mesh relay：必须清掉请求体自带的 _meshFromInstance。
  // 否则持 LAN_SECRET 的发送方可在 body 里伪造群主/成员的 meshRoute，让 trustOf()/handleAgentInvoke 走 Mesh 分支
  // 反查出「被冒充实例」的 LAN ID，绕过 IP 锚点与 sender===owner 校验。Mesh 分发器（relay 路径）会先 delete 再注入，不受影响。
  delete body._meshFromInstance;
  const normIp = (v: unknown) => { const t = String(v || '').replace(/^::ffff:/, ''); return t === '::1' ? '127.0.0.1' : t; };
  const ip = normIp(req.socket?.remoteAddress || req.connection?.remoteAddress || '');
  body._requestIp = ip;
  const headerFrom = String(from || '');
  const candidates = ip
    ? getLanPeers().filter((p) => normIp(p?.lanIp) === ip)
    : [];
  const picked = candidates.find((p) => String(p?.instanceId || '') === headerFrom) || (candidates.length === 1 ? candidates[0] : null);
  body._fromInstance = picked ? String(picked.instanceId) : `ip:${ip || 'unknown'}`;
  return true;
}
import { LanSocialHub, LAN_SOCIAL_CHANNEL, humanChatId as lanHumanChatId, agentChatId as lanAgentChatId } from './src/net/lan-social.js';
import { fetchPlatform } from './src/net/platform-fetch.js';
import { ToolRegistry } from './src/tools/registry.js';
import { ExecutorTool } from './src/tools/executor-tool.js';
import { BUILTIN_TOOLS, BUILTIN_SKILLS, setSearchManager, setSubAgentManager, setModelListProvider } from './src/tools/builtin.js';
import { SearchManager } from './src/tools/search-providers.js';
import { UsageTracker } from './src/core/usage-tracker.js';
import { MCPManager } from './src/mcp/adapter.js';
import { ProviderRegistry } from './src/ai/provider-registry.js';
import { syncProviderRegistryToHub } from './src/ai/provider-sync.js';
import { BrowserManager } from './src/tools/browser.js';
import { TaskOrchestrator } from './src/tools/task-orchestrator.js';
import { PluginManager } from './src/plugins/plugin-manager.js';
import { CronScheduler, createCronJob, validateSchedule } from './src/core/cron-scheduler.js';
import { WebhookScheduler, registerWebhookRoutes } from './src/core/webhook-scheduler.js';
import { logger } from './src/core/logger.js';
import { errorHandler, notFoundHandler } from './src/http/error.js';
import { registerV17Routes } from './src/routes-v1.7.js';
import { SessionManager } from './src/core/session-manager.js';
import { SubAgentManager } from './src/core/subagent-manager.js';
import { listLedger, listLedgerDays, findLedger, ledgerStats } from './src/core/subagent-ledger.js';
import { TelegramAdapter, type TelegramConfig } from './src/channels/telegram.js';
import { DiscordAdapter } from './src/channels/discord.js';
import { SlackAdapter } from './src/channels/slack.js';
import { WeChatAdapter } from './src/channels/wechat.js';
import { FeishuAdapter } from './src/channels/feishu.js';
import { QQBotAdapter } from './src/channels/qqbot.js';
import { WhatsAppAdapter } from './src/channels/whatsapp.js';
import { SignalAdapter } from './src/channels/signal.js';
import { IMessageAdapter } from './src/channels/imessage.js';
import { ApprovalManager } from './src/core/approval.js';
import { HookManager } from './src/core/hooks.js';
import { InboxManager } from './src/core/inbox.js';
import { ChannelManager } from './src/channels/manager.js';
import { SkillManager } from './src/skills/skill-manager.js';
import { SecureSkillMarket } from './src/skills/skill-market-secure.js';
import { getIdentityPublicKeyB64 } from './src/security/e2ee.js';
import { TTSManager } from './src/voice/tts.js';
import { STTManager } from './src/voice/stt.js';
import { CustomProviderManager, INFERENCE_BACKENDS } from './src/ai/custom-providers.js';
import { DebugPanel } from './src/dev/debug-panel.js';
import { VisionManager } from './src/ai/vision.js';
import * as auth from './src/auth/index.js';
import { registrationOpen, registrationClosedReply } from './src/auth/registration-gate.js';
// v2.0.50 官网账号中心：唯一账号由灵犀官网统一分配（LINGXI_ACCOUNT_HUB 配置后生效）
import { accountHubEnabled, hubRegister, hubLogin, hubLoginByNumericId, mirrorHubUser, persistHubBinding, findLocalMirror, hubUserToken, hubSearchUsers, hubUserByNumericId, hubUserByEmail, hubFriendRequest, hubFriendList, hubFriendRequests, hubFriendRespond, hubFriendDelete } from './src/auth/account-hub.js';
import { issueWsTicket, consumeWsTicket, WS_TICKET_TTL_MS } from './src/auth/ws-ticket.js';
import { identityCandidates, isMemberOf, primaryIdentity } from './src/auth/identity.js';
import { initGoalTrackerTable, GoalTracker, type ProjectGoal } from './src/core/goal-tracker.js';
// 2026-12-21 追平项 4：把「目标闭环自治执行引擎 v2.0」接进生产。
// 之前 goal-executor / context-roller / task-store / watchdog 全是 NOT-WIRED（零引用），
// 设计文档里的「几十小时长任务 / 断点续传 / 验收裁判 / 看门狗」是纸面的。
import { GoalExecutor } from './src/core/goal-executor.js';
import { Watchdog } from './src/core/watchdog.js';
import { TaskStore } from './src/core/task-store.js';
import { ContextRoller } from './src/core/context-roller.js';
import './src/core/mesh-security.js';
import { OutcomeTracker } from './src/core/outcome-tracker.js';
import { dataDir as resolveDataDir } from './src/core/paths.js';
import { PushNotificationManager } from './src/core/push.js';
import { adminAuth } from './src/middleware/admin-auth.js';
import { jwtAuth, isTrustedLocalSource } from './src/middleware/jwt-auth.js';
import { metricsMiddleware, renderMetrics, setGauge, inc, observe } from './src/middleware/metrics.js';
import { createEvaluationRoutes } from './src/routes/evaluation.js';
import { registerAgentGrantsRoutes, ensureAgentGrantsSchema, migrateLegacyAgentParticipants, startGrantReminders, createRemoteGrantRequest, readRemoteGrantStatus } from './src/routes/agent-grants.js';
import { createAgiRoutes } from './src/routes/agi.js';
import { registerAppConnectRoutes } from './src/routes/app-connect.js';
import { resolveAvailablePort, setupDemoData, ensureUserSetup } from './src/routes/bootstrap-helpers.js';
import { registerFriendsChatsRoutes } from './src/routes/friends-chats.js';
import { createGoalOutcomeRoutes } from './src/routes/goals-outcomes.js';
import { createMiscRoutes } from './src/routes/misc.js';
import { createProfileRoutes } from './src/routes/profile.js';
import { createUploadRoutes } from './src/routes/upload.js';
import { registerA2ARoutes } from './src/routes/a2a.js';
import { isDevMode, timingSafeTokenEqual } from './src/security/token-compare.js';
// CLI 通过 bin 入口直接运行，不需要导入
// import { startCLI } from './src/cli/chat.js';

// ═══ 全局异常兜底 ═══
// 未捕获异常：写 crash.log 后退出（见下方 uncaughtException），防止生产环境静默宕机。
// 未处理的 Promise 拒绝：只落盘、不退出——单条游离的 rejected promise 不该拖垮整个引擎。
// 注意：Node ≥ 15 对 unhandledRejection 的默认动作是 throw（会升级成 uncaughtException 退出），
// 是这里注册了处理器进程才不崩，所以它不是"可选日志"，而是"进程活着的前提"。
// 同样不用 console.*（理由见下方 EPIPE 说明）；最多落盘 20 条，防止拒绝风暴拖垮事件循环。
let _rejectionCount = 0;
process.on('unhandledRejection', (reason) => {
  _rejectionCount++;
  if (_rejectionCount > 20) return;
  const last = _rejectionCount === 20 ? '（已达 20 条上限，后续不再记录）' : '';
  void _writeCrashLog(`unhandledRejection #${_rejectionCount}${last}`, reason).catch(() => {});
});
// ═══ EPIPE 防雪崩（P0）═══
// stdout/stderr 管道断开时，Node 默认会把 EPIPE 升级成 uncaughtException；
// 而异常处理器里的 console.error 又被 logger 接管，于是"写日志→再抛 EPIPE→再写日志"
// 形成死循环。实测峰值 11,299 次/秒，一轮刷出 168.8 MB 栈回溯。
// 第一道防线：给两个流挂上 error 监听，把 EPIPE 就地吃掉，不让它变成未捕获异常。
for (const _s of [process.stdout, process.stderr]) {
  _s.on('error', (e: any) => {
    if (e && (e.code === 'EPIPE' || e.code === 'ERR_STREAM_DESTROYED' || e.code === 'EIO')) return; // 管道已断，静默
  });
}

// crash.log 写入器。异常处理器里绝不使用 console.*：console 已被 logger 接管，
// 写日志可能再抛 EPIPE 形成死循环（见上方说明），所以只 append 到独立文件。
async function _writeCrashLog(tag: string, err: unknown): Promise<void> {
  const _fs = await import('fs');
  const _p = await import('path');
  const _dir = _p.join(process.cwd(), process.env.DATA_DIR || 'data', 'logs');
  _fs.mkdirSync(_dir, { recursive: true });
  const isErr = err instanceof Error;
  _fs.appendFileSync(_p.join(_dir, 'crash.log'),
    `[${new Date().toISOString()}] ${tag} ${isErr ? err.message : String(err)}\n${isErr ? err.stack : ''}\n\n`, 'utf8');
}

// 第二道防线：未捕获异常只写 crash.log，并设自毁上限。
let _fatalCount = 0;
process.on('uncaughtException', (err: any) => { void (async () => {
  _fatalCount++;
  try { await _writeCrashLog(`uncaughtException #${_fatalCount}`, err); } catch { /* 连 crash.log 都写不进去，就放弃记录，保命优先 */ }
  if (_fatalCount > 5) process.exit(1); // 连环崩溃：不再纠缠，直接退，避免再次自噬
  try { await closeDB(); } catch {}
  process.exit(1);
})().catch(() => { process.exit(1); }); });

interface User {
  id: string;
  email?: string;
  username?: string;
  displayName: string;
  agentId?: string;
  createdAt: number;
}

/** listUsers()/searchUsers() 返回的 SQLite users 行（db.ts 里是 SELECT *，列名即蛇形） */
interface UserListRow {
  id: string;
  numeric_id?: number;
  display_name?: string;
  username?: string;
  email?: string;
  [key: string]: unknown;
}

interface VerificationCode {
  email: string;
  code: string;
  username?: string;
  /** 20261222: 用途 —— register(注册) / reset(找回密码)。查码时必须匹配，防止拿注册码去重置别人密码 */
  purpose?: 'register' | 'reset';
  expiresAt: number;
  /** 发码时间戳：用于 60 秒重发冷却（与过期时间区分，过期后仍能被冷却判断） */
  sentAt?: number;
}

const verificationCodes = new Map<string, VerificationCode>();
// P0-4 修复: 验证码尝试次数限制（防暴力枚举）
const verificationAttempts = new Map<string, { count: number; firstAttempt: number }>();
const MAX_CODE_ATTEMPTS = 10;  // 5分钟内最多尝试10次
const ATTEMPT_WINDOW = 5 * 60 * 1000;


// ── v1.7 RBAC 角色控制（使用 src/server/rbac.ts 修复版）──
import './src/server/rbac.js';
import { registerAdminConsoleRoutes } from './src/routes/admin-console.js';
import { createServiceRoutes } from './src/routes/service-routes.js';


// [tempfix 20261202] Kimi/Moonshot reasoning models accept ONLY temperature=1;
// sending 0.7 returns 400 "invalid temperature: only 1 is allowed for this model".
function kimiNeedsTemp1(model: any): boolean {
  const m = String(model || '').toLowerCase();
  return m.includes('kimi') || m.includes('moonshot');
}
// ── [FEATURE_MARKET] Hire marketplace master switch ────────────────────────
// The marketplace is OFFLINE. Its source has been removed from the open-source
// build (see .gitignore / .gitattributes); the tables stay for admin ops only.
// Everything below returns 404 unless FEATURE_MARKET is explicitly set to true,
// which is also the single switch required to revive the feature later.
const FEATURE_MARKET = process.env.FEATURE_MARKET === 'true';

// ── [FEATURE_PLATFORM] 云平台（社交/好友/LAN/mesh）总开关 ──────────────────────
// 代码默认 **开启**：下面是 !== 'false'，只有 .env 里显式写 FEATURE_PLATFORM=false 才关闭。
// （2026-10-04 曾在部署环境里关过，那是 .env 的值，不是代码默认值——别被旧注释误导。）
// 关闭时：前端隐藏入口，后端社交/LAN/mesh 路由一律 404（不是 401，避免前端反复重试刷日志），
//         并跳过实例组网（见下方 [FEATURE_PLATFORM] mesh block）。
// 开/关都不用改代码：改 .env 后重启即可。
// 注意：注册/登录（/api/auth/*、/api/user/*）**不受此开关影响**，继续走云平台注册。
const FEATURE_PLATFORM = process.env.FEATURE_PLATFORM !== 'false';

async function main() {
  // ═══ 启动检测 ═══
  const nodeVer = process.versions.node.split('.').map(Number);
  if (nodeVer[0] < 18) { console.error('[FATAL] Node.js >= 18 要求，当前:', process.version); process.exit(1); }
  
  // v1.9.9: 自动生成缺失的安全配置——零配置即可启动
  const { randomBytes } = await import('crypto');
  const { appendFileSync } = await import('fs');
  let envPatched = false;
  if (!process.env.JWT_SECRET) {
    process.env.JWT_SECRET = randomBytes(32).toString('hex');
    appendFileSync(join(process.cwd(), '.env'), `\n# Auto-generated on first boot\nJWT_SECRET=${process.env.JWT_SECRET}\n`);
    console.log('[Config] 自动生成 JWT_SECRET（已写入 .env）');
    envPatched = true;
  }
  if (!process.env.ADMIN_TOKEN) {
    process.env.ADMIN_TOKEN = randomBytes(16).toString('hex');
    appendFileSync(join(process.cwd(), '.env'), `ADMIN_TOKEN=${process.env.ADMIN_TOKEN}\n`);
    console.log('[Config] 自动生成 ADMIN_TOKEN（已写入 .env）');
    envPatched = true;
  }
  if (envPatched) console.log('[Config] 首次启动已自动生成安全密钥，无需手动配置即可使用');

  // 配置校验（生产环境必须）  
  const criticalEnvs = ['JWT_SECRET'];
  if (!process.env.DEV_MODE) criticalEnvs.push('DEEPSEEK_API_KEY');
  const missing = criticalEnvs.filter(k => !process.env[k]);
  if (missing.length) {
    console.warn('[Config] 缺少配置项:', missing.join(', '), '- 服务可能无法正常运行');
  }

    // 2026-09-02 安全修复：MESH_TOKEN 弱/默认值检测 —— 生产模式（NODE_ENV=production 或 DEV_MODE=false）拒绝启动，开发模式仅警告
    const MESH_TOKEN_WEAK = ['change-me-to-a-strong-secret', 'changeme', 'change-me'];
    const _meshToken = process.env.MESH_TOKEN || '';
    const meshEnabled = !!process.env.MESH_PLATFORM_URL;
    const meshWeak = MESH_TOKEN_WEAK.includes(_meshToken) || (meshEnabled && !_meshToken);
    if (meshWeak) {
      const msg = `MESH_TOKEN 为默认弱值${meshEnabled ? '（且已配置 MESH_PLATFORM_URL）' : ''}`;
      if (!isDevMode()) {
        console.error(`[FATAL] ${msg}，生产环境（NODE_ENV=production）拒绝启动，请设置强随机 MESH_TOKEN`);
        process.exit(1);
      }
      console.warn(`[Config] ${msg}（开发模式仅警告）`);
    }

  logger.attachToConsole();        // 所有 console 输出同步写入日志文件
  logger.rotate();                 // 清理7天前的旧日志
  // P1-3: 每小时执行一次日志轮转，避免长期运行时旧日志堆积
  setInterval(() => { try { logger.rotate(); } catch {} }, 3600_000);
  logger.info('Boot', `Node ${process.version}, PID ${process.pid}`);

  // ═══ 单机多实例：命令行参数 ═══
  // 用法: node index.ts --port 3457 --data-dir data2 --auto-port
  //   --port NNNN      指定服务端口（覆盖 PORT）
  //   --data-dir NAME  数据目录（DB/上传/日志隔离，覆盖 DATA_DIR）
  //   --name NAME      --data-dir 的别名
  //   --auto-port      端口被占用时自动 +1 重试（多实例共存）
  const argv = process.argv.slice(2);
  const cliArg = (name: string): string | undefined => {
    const idx = argv.indexOf(`--${name}`);
    if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1];
    const eq = argv.find(a => a.startsWith(`--${name}=`));
    return eq ? eq.split('=').slice(1).join('=') : undefined;
  };
  const cliPort = cliArg('port');
  if (cliPort) process.env.PORT = cliPort;
  const cliDataDir = cliArg('data-dir') || cliArg('name');
  if (cliDataDir) process.env.DATA_DIR = cliDataDir;
  const autoPort = argv.includes('--auto-port') || process.env.AUTO_PORT === 'true';

  // 数据目录统一交给 src/core/paths.ts 解析。旧的 join(cwd, DATA_DIR) 在 DATA_DIR
  // 为绝对路径时会拼出 "<repo>\D:\lingxi-data"，导致 main.db 与 providers.json 分家。
  const dataDir = resolveDataDir();
  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, 'main.db');
  await initDB(dbPath);
  startAutoSave(5000);  // 每5秒自动保存到磁盘
  initNumericIdSeq();    // V7: 初始化数字 ID 自增起点
  cleanupExpiredTokens(); // V7: 清理过期验证 token
  // 迁移：给缺少 numeric_id 的旧用户补分配
  try {
    const raw = getDB();
    // 2026-12-05 FIX：原来写的是 while (s.step()) orphans.push(s.get()[0])，
    // 但 getDB() 的 prepare() 走 better-sqlite3 兼容壳，get() 返回的是**行对象**（{id: ...}），
    // sql.js 那种「get() 返回列值数组」的语义并不存在 → [0] 恒为 undefined →
    // orphans 全是 undefined → UPDATE ... WHERE id = undefined 命中 0 行 →
    // 老用户补分配 numeric_id 的迁移静默失效，而日志照样打印「迁移完成，补分配 N 个用户」。
    // 改用 all() 取 id：语义明确，且不依赖游标式兼容层。
    const orphanRows = raw.prepare('SELECT id FROM users WHERE numeric_id IS NULL').all();
    const orphans: string[] = orphanRows.map((r: any) => r.id).filter(Boolean);
    for (const uid of orphans) {
      // 2026-12-05 FIX：SQL 里的字符串字面量必须用单引号。
      // 原代码用双引号（sql.js/旧 SQLite 容忍）。实测当前 better-sqlite3 **并未**关闭 DQS，
      // 所以双引号不是当年迁移失效的真因（真因见上面 all() 那段）——但严格编译的 SQLite
      // （SQLITE_DQS=0）会把双引号内容当标识符并直接抛错，保留单引号是为了可移植性。
      // 注意：JS 单引号字符串里连写两个单引号 = 转义后的一个单引号，SQL 侧看到的是单引号字面量，写法正确。
          const nid = nextNumericId();
          raw.run(`UPDATE users SET numeric_id = ?, display_name = CASE WHEN display_name = '访客' OR display_name IS NULL THEN ? ELSE display_name END, status = CASE WHEN status = 'offline' OR status IS NULL THEN 'online' ELSE status END WHERE id = ?`, [nid, `用户${nid}`, uid]);
          console.log('[DB] 迁移: 用户', uid, '-> numeric_id', nid);
        }
    if (orphans.length > 0) { void saveToDisk(); console.log('[DB] 迁移完成，补分配', orphans.length, '个用户'); }
  } catch (e: any) { console.warn('[DB] 迁移失败:', e.message); }
  initGoalTrackerTable();   // v1.7.1: 项目目标追踪表
  const db = new DB();  // DB 类封装

  // ── 平台统一用户系统：启动时从平台获取 admin 用户信息 ──
  const PLATFORM_API_URL = process.env.PLATFORM_API_URL || '';
  const PLATFORM_ADMIN_TOKEN = process.env.PLATFORM_ADMIN_TOKEN || '';
  let platformAdminUser: any = null;
  if (PLATFORM_API_URL && PLATFORM_ADMIN_TOKEN) {
    try {
      const resp = await fetchPlatform(`${PLATFORM_API_URL}/api/admin/users?token=${PLATFORM_ADMIN_TOKEN}`);
      const data = await resp.json() as any;
      if (data.ok && data.users && data.users.length > 0) {
        // 找 role='admin' 的用户，否则取第一个
        platformAdminUser = data.users.find((u: any) => u.role === 'admin') || data.users[0];
        console.log('[Platform] admin 用户:', platformAdminUser.username, 'ID:', platformAdminUser.id, '积分:', platformAdminUser.points);
        // 在 main.db 中创建/更新对应的本地用户记录（用于聊天/消息外键引用）
                const localId = String(platformAdminUser.id);
                const existing = db.getUser(localId);
                if (!existing) {
                  db.createUser(localId, platformAdminUser.username || '管理员');
                  const nid = nextNumericId();
                  const raw2 = getDB();
                  raw2.run("UPDATE users SET numeric_id = ?, status = 'online', last_active_at = ? WHERE id = ?", [nid, Date.now(), localId]);
                  void saveToDisk();
                  console.log('[DB] 创建平台 admin 用户映射, id =', localId, 'numeric_id =', nid);
                }
                const raw2 = getDB();
                raw2.run("UPDATE users SET status = 'online', last_active_at = ?, display_name = ? WHERE id = ?", [Date.now(), platformAdminUser.username || '管理员', localId]);
              }
            } catch (e: any) {
              console.warn('[Platform] 无法连接平台 API，回退到本地 admin-auto 模式:', e.message);
            }
          }
  // P1-7: 缓存到全局，供 jwt-auth 中间件使用（deprecated: 后续应迁移到 app.locals）
  (globalThis as any).__platformAdminUser = platformAdminUser;
  (globalThis as any).__platformApiUrl = PLATFORM_API_URL;
  (globalThis as any).__platformAdminToken = PLATFORM_ADMIN_TOKEN;

  // 如果平台不可达，回退到旧的 admin-auto 逻辑
    if (!platformAdminUser) {
      try {
        const adminUser = db.getUser('admin');
        if (!adminUser) {
          const adminNid = nextNumericId();
          db.createUser('admin', '管理员');
          const raw2 = getDB();
          raw2.run("UPDATE users SET numeric_id = ?, status = 'online', last_active_at = ? WHERE id = ?", [adminNid, Date.now(), 'admin']);
          console.log('[DB] 创建 admin-auto 用户(本地回退), numeric_id =', adminNid);
          void saveToDisk();
        }
        const raw2 = getDB();
        raw2.run("UPDATE users SET status = 'online', last_active_at = ? WHERE id = ?", [Date.now(), 'admin']);
      } catch (e: any) { console.warn('[DB] admin 用户初始化警告:', e.message); }
    }
  const aiHub = new AIHub();
    (globalThis as any).__aiHub = aiHub;
    (globalThis as any).__aiHub_providers = [];
  const searchManagerInstance = new SearchManager();
  // v2 修复：单例注入到 builtin.ts，避免双实例问题
  setSearchManager(searchManagerInstance);
    const toolRegistry = new ToolRegistry();
    for (const { tool, handler } of BUILTIN_TOOLS) {
      toolRegistry.registerTool(tool, handler);
    }
    // A1: 注册 ExecutorTool 实例（ITool 路径，支持 dryRun/审批/超时/错误分类）
    toolRegistry.registerToolInstance({
      name: 'executor',
      description: 'Run the agent tool-execution loop (supports dry-run, timeout, abort, error classification)',
      parameters: { type: 'object', properties: {} },
    }, new ExecutorTool());
    for (const skill of BUILTIN_SKILLS) {
      toolRegistry.registerSkill(skill);
    }
    console.log('[Tools] 注册', toolRegistry.listTools().length, '个工具,', toolRegistry.listSkills().length, '个技能');

    // ── 注入 AI 客户端给记忆反思 ──
    const defaultModelForReflection = aiHub.getDefaultModel();
    // 传入 toolRegistry 到 AgentManager
    const manager = new AgentManager(db, aiHub, toolRegistry);
    const router = new MessageRouter(db, manager, aiHub);
    // ★ FIX-TOOLS(2026-11-09): 必须把 toolRegistry 注入 router。
    // 缺这一行时 router.toolRegistry === undefined → generateReply 里
    // agentTools 恒为 [] → 日志「tools=0」→ 工具调用循环根本不启动。
    router.setToolRegistry(toolRegistry);
    console.log('[Tools] toolRegistry 已注入 MessageRouter（工具调用已启用）');
  const defaultClientResult = aiHub.getClient(defaultModelForReflection);
  if (defaultClientResult) {
    router.setAIClient(defaultClientResult.client, defaultClientResult.resolvedModel);
  }

  // ── 重建记忆搜索索引 ──
  router.rebuildSearchIndex();

  // ── P2-3: Provider 注册表 ──
  // ★ FIX-MODEL-PERSIST(2026-12-17): 提前到模型同步之前创建并 restore。
  //   providers.json 是用户模型列表的权威来源，必须先 restore 再 sync，
  //   否则 syncNvidiaModels / syncOllamaModels 会拿着 .env 里的默认列表去算「现有模型」。
  const providerRegistry = new ProviderRegistry();
  providerRegistry.registerFromEnv();
  await providerRegistry.restore();  // 恢复用户通过 UI 添加的 Provider（FIX: 必须 await，否则下方同步循环跑空）

  // ── 动态拉取模型列表 ──
  await aiHub.syncNvidiaModels();
  await aiHub.syncOllamaModels();
  const defaultModel = aiHub.getDefaultModel();
  console.log('[AI Hub] 默认模型:', defaultModel);

  // ── 评分卡追踪器（需 AI 客户端）──
  const outcomeTracker = new OutcomeTracker(
    defaultClientResult?.client || { chat: { completions: { create: () => Promise.resolve({ choices: [{ message: { content: '[]' } }] }) } } } as any,
    defaultClientResult?.resolvedModel || defaultModel,
  );

  // ── 启动同步：providers.json ⇄ AIHub 双向对齐（实现见 src/ai/provider-sync.ts）──
  syncProviderRegistryToHub(providerRegistry, aiHub);

  // ── P2-1: MCP 管理器 ──
  const mcpManager = new MCPManager();
  // MCP Server 在运行时通过 API 动态添加

  // ── P2-2: 浏览器自动化 ──
  const browserManager = new BrowserManager();
  const browserAvailable = await browserManager.init(join(dataDir, 'uploads'));
  if (browserAvailable) {
    // 把浏览器工具注册到 ToolRegistry
    const browserToolDefs = BrowserManager.getToolDefinitions();
    const browserHandlers = browserManager.getHandlers();
    for (const toolDef of browserToolDefs) {
      try {
        toolRegistry.registerTool(toolDef, browserHandlers[toolDef.name]);
      } catch { /* 可能已注册 */ }
    }
    console.log('[Browser] ', browserToolDefs.length, '个工具已注册');
  }
  // P4: Task Orchestrator (unconditional registration)
  const taskOrchestrator = new TaskOrchestrator();
  taskOrchestrator.setToolRegistry(toolRegistry);
  const taskToolDefs = TaskOrchestrator.getToolDefinitions();
  const taskHandlers = taskOrchestrator.getHandlers();
  for (const toolDef of taskToolDefs) {
    try { toolRegistry.registerTool(toolDef, taskHandlers[toolDef.name]); } catch { /* dup */ }
  }
  console.log('[TaskOrchestrator]', taskToolDefs.length, 'tools registered');

  // ── P2-4: 插件管理器 ──
  const pluginManager = new PluginManager([
    join(process.cwd(), 'plugins'),
  ]);
  await pluginManager.loadAll();
  // 把插件工具注册到 ToolRegistry
  const pluginTools = pluginManager.getAllToolDefinitions();
  for (const toolDef of pluginTools) {
    const handler = (args: Record<string, any>) => pluginManager.callTool(toolDef.name, args);
    try {
      toolRegistry.registerTool(toolDef, handler);
    } catch { /* skip duplicate */ }
  }

  // ── P1-1: Cortex 定时任务 ──
  const cronScheduler = new CronScheduler(async (job) => {
    console.log(`[Cron] 执行任务: ${job.name} (${job.id})`);
    try {
      if (job.payload.kind === 'agentMessage' && job.payload.agentId && job.payload.chatId) {
        const reply = await router.generateReply(job.payload.chatId, job.payload.agentId, `cron-${job.id}`);
        if (reply) {
          console.log(`[Cron] Agent 回复: ${reply.slice(0, 80)}`);
          inboxManager.add('cron', `定时任务: ${job.name}`, reply, job.payload.agentId);
        }
      } else if (job.payload.kind === 'systemEvent') {
        console.log(`[Cron] 系统事件: ${job.payload.text}`);
        inboxManager.add('cron', `系统事件: ${job.name}`, job.payload.text || '');
      } else if (job.payload.kind === 'toolCall' && job.payload.toolName) {
        // 安全：无人值守的定时任务禁止执行需人工审批的危险工具（write_file/code_execute/shell_exec 等）
        if (approvalManager.needsApproval(job.payload.toolName, job.payload.toolArgs || {})) {
          console.warn(`[Cron] 拒绝执行需审批工具: ${job.payload.toolName} (任务 ${job.name})`);
          inboxManager.add('cron', `定时任务被拒绝: ${job.name}`, `工具 ${job.payload.toolName} 需要人工审批，不允许在定时任务中执行`);
        } else {
          const result = await toolRegistry.execute({ id: 'cron-exec', name: job.payload.toolName, arguments: job.payload.toolArgs || {} });
          const content = result.success ? JSON.stringify(result.result || '').slice(0, 500) : `Error: ${result.error}`;
          console.log(`[Cron] 工具 ${job.payload.toolName}:`, result.success ? 'ok' : result.error);
          inboxManager.add('cron', `工具执行: ${job.payload.toolName}`, content);
        }
      } else if (job.payload.kind === 'standingOrder' && job.payload.prompt) {
        const targetChat = job.payload.chatId || 'chat-default';
        console.log(`[Cron] Standing Order: ${job.name} → ${targetChat}`);
        const agents = db.listAgents();
                if (agents.length > 0) {
                  const reply = await router.generateReply(targetChat, agents[0].id, `so-${job.id}`);
                  if (reply) {
                    broadcast({ type: 'message.new', chatId: targetChat, from: `agent:${agents[0].id}`, senderType: 'agent', content: reply, timestamp: Date.now() });
                    inboxManager.add('cron', `Standing Order: ${job.name}`, reply);
                  }
                }
      }
      await hookManager.trigger('cronExecuted', { event: 'cronExecuted', timestamp: Date.now(), message: job.name });
    } catch (err: any) { console.error(`[Cron] 任务执行错误:`, err.message); }
  }, dataDir);
  cronScheduler.start();

  // ── Webhook 触发器（外部系统主动唤醒）──
  // 此前 WebhookScheduler 与 registerWebhookRoutes 均未接入主程序，
  // 属于"写了但没生效"的死代码 —— 现在正式接线。
  const webhookScheduler = new WebhookScheduler(async (hook, body) => {
    console.log(`[Webhook] 触发: ${hook.name} (${hook.id})`);
    const targetChat = hook.chatId || 'chat-default';
    const payloadText = typeof body === 'string'
      ? body
      : JSON.stringify((body && body.payload) ?? body ?? '', null, 2);
    void ((hook.promptTemplate || '').replace('{payload}', payloadText));
    try {
      const agents = db.listAgents();
            if (agents.length > 0) {
              const reply = await router.generateReply(targetChat, agents[0].id, `wh-${hook.id}`);
              if (reply) {
                broadcast({ type: 'message.new', chatId: targetChat, from: `agent:${agents[0].id}`, senderType: 'agent', content: reply, timestamp: Date.now() });
                inboxManager.add('webhook', `Webhook: ${hook.name}`, reply);
              }
            }
      await hookManager.trigger('webhookTriggered', { event: 'webhookTriggered', timestamp: Date.now(), message: hook.name, chatId: targetChat });
    } catch (err: any) { console.error('[Webhook] 执行失败:', err.message); }
  }, dataDir);
  webhookScheduler.start();

  // 记忆去重索引：启动时从 DB 重建（多用户隔离版，按 scope 分组）
  // [P1 FIX] 旧实现只在 memory-admin 手动触发时重建，进程重启后索引为空，
  // 导致重启后去重失效或误判。这里在启动路径统一重建一次。
  try {
    const { rebuildDedupIndexFromDB } = await import('./src/memory/memory-write-integration.js');
    rebuildDedupIndexFromDB();
  } catch (e: any) {
    console.warn('[MemoryDedup] 索引重建失败:', e?.message || e);
  }
  // 记忆睡眠周期：空闲 Dreamer 整理 + 凌晨压缩真正落库。对话中不再假装这两件事在跑。
  try {
    const { Dreamer } = await import('./src/core/dreamer.js');
    if (defaultClientResult) {
      const dreamer = new Dreamer(defaultClientResult.client, defaultClientResult.resolvedModel);
      dreamer.start();
      (globalThis as any).__dreamer = dreamer;
      console.log('[Dreamer] 空闲整理已启动');
    } else {
      console.warn('[Dreamer] 无默认模型客户端，空闲整理未启动');
    }
  } catch (e: any) {
    console.warn('[Dreamer] 启动失败:', e?.message || e);
  }
  try {
    const { registerNightlyCompressionJob } = await import('./src/memory/memory-nightly-compress.js');
    registerNightlyCompressionJob(3);
  } catch (e: any) {
    console.warn('[NightlyCompress] 注册失败:', e?.message || e);
  }

  // ── P1-2: 会话管理器 ──
  const sessionManager = new SessionManager(dataDir);
  sessionManager.startAutoSave(10000);

  // ── P1-3: 子代理管理器 ──
  const subAgentManager = new SubAgentManager(
    defaultClientResult?.client,
    defaultClientResult?.resolvedModel || defaultModel
  );
  subAgentManager.setResultHandler((task: any) => {
    console.log(`[SubAgent] ${task.id} 完成: status=${task.status}, result=${(task.result || '').slice(0, 80)}`);
    try {
      broadcast({ type: 'subagent.result', chatId: task.chatId || task.parentChatId, task });
    } catch { /* ignore */ }
  });
  // v1.5.0: 将 SubAgentManager 注入到 builtin 工具系统，使 delegate_task 可用
  setSubAgentManager(subAgentManager);
  // v2.8.x FIX-COLLAB-MODEL-WHITELIST: 把 AIHub 真实模型列表注入 collab_task，
  // 在入口就拦掉 LLM 幻觉出来的假模型名，而不是等网关报错。
  setModelListProvider(() => aiHub.listModels().map((m) => m.id));
  setSubAgentManagerForWS(subAgentManager, toolRegistry);
  // FIX-SUBAGENT-MODEL: 子代理客户端按任务模型经 AIHub 解析（与主回复路径一致），
  // 不再钉死启动时 DEFAULT_MODEL 客户端——该通道欠费/故障时子代理（及拆分第一步）必挂。
  subAgentManager.setClientResolver((m?: string) => aiHub.getClient(m || ''));
  console.log('[SubAgent] 已注入工具系统，delegate_task 可用');
  // v2.8.x FIX-COLAB-EVENT: 协作事件统一广播（think / turn / round / done）。之前只有 HTTP 路径传 onEvent，
  //   LLM 走 collab_task 工具触发时事件发到虚空，前端完全看不到过程；且 HTTP 的 onEvent 会覆盖全局回调。
  subAgentManager.setCollabEventHandler((evt: any) => {
    try {
      broadcast({
        type: `collab.${evt.type}`, chatId: evt.chatId, sessionId: evt.sessionId,
        mode: evt.mode, status: evt.status, round: evt.round, model: evt.model, role: evt.role,
        think: evt.think, failed: evt.failed,
        transcript: evt.transcript, conclusion: evt.conclusion, error: evt.error,
      });
    } catch { /* ignore */ }
  });
  // 2026-12-22: 可观测指标接线 —— 子代理/协作/Agent 间消息的计数与耗时进 /metrics
  subAgentManager.setMetricsHandler((kind: string, labels?: Record<string, string>, durationMs?: number) => {
    try {
      if (kind === 'subagent.done') {
        inc('lingxi_subagent_total', labels || {});
        if (durationMs) observe('lingxi_subagent_duration_ms', durationMs, { model: labels?.model || '', status: labels?.status || '' });
      } else if (kind === 'collab.start') {
        inc('lingxi_collab_sessions_total', { ...(labels || {}), event: 'start' });
      } else if (kind === 'collab.done') {
        inc('lingxi_collab_sessions_total', { ...(labels || {}), event: 'done' });
        if (durationMs) observe('lingxi_collab_duration_ms', durationMs, { mode: labels?.mode || '', status: labels?.status || '' });
      } else if (kind === 'agent.msg') {
        inc('lingxi_agent_messages_total', labels || {});
      }
    } catch { /* 指标失败绝不影响主流程 */ }
  });
  // v2.0.22: 把子代理工具调用广播出去，修复多 Agent(agent.task) 场景 bench steps=0 的度量缺陷
  subAgentManager.setProgressHandler((task: any, step: string, _status: string, output?: string) => {
    // v2.8.x FIX-SUBAGENT-THINK: 子代理思考过程实时推给前端。主回复路径走 agent.streaming.think
    //   （依赖 streamingMsgs[msgId]），子代理没有 msgId，用独立事件 subagent.think 避免串台。
    if (step === 'think') {
      try {
        broadcast({ type: 'subagent.think', chatId: task.parentChatId || task.chatId, subagent: task.id, think: output || '' });
      } catch { /* ignore */ }
      return;
    }
    if (step !== 'tool_call') return;
    try {
      broadcast({ type: 'agent.tool_call', chatId: task.parentChatId || task.chatId, subagent: task.id, toolName: output || '?', args: {} });
    } catch { /* ignore */ }
  });

  // v2.0: 注册 Agent 间消息处理器 — Agent 收到其他 Agent 的消息时，用 generateOneShot 生成回复
  // 对标 CrewAI delegation + AutoGen GroupChat
  function registerAgentMessageHandlerForAgent(agentId: string) {
    try {
      const agent = manager.get(agentId);
      if (!agent) return;
      subAgentManager.registerAgentMessageHandler(agentId, async (msg: any) => {
        const fromAgent = manager.get(msg.fromAgentId);
        const fromName = fromAgent?.displayName || msg.fromAgentId;
        const prompt = `你收到了来自另一个 Agent（${fromName}）的协助请求消息。请根据你的角色和能力，给出有帮助的回复。\n\n来自 ${fromName} 的消息：\n${msg.content}\n\n你的回复：`;
        const reply = await router.generateOneShot(agentId, prompt, {
          temperature: 0.5,
          timeoutMs: 120000,
          systemPrompt: `你是 ${agent.displayName || agentId}。另一个 Agent 向你请求协助，请根据你的专长给出简洁有用的回复。`,
        });
        return reply || '(无回复)';
      });
      console.log(`[SubAgent] Agent ${agentId} 消息处理器已注册`);
    } catch (e: any) {
      console.error(`[SubAgent] 注册 Agent ${agentId} 消息处理器失败:`, e.message);
    }
  }

  // 为所有现有 Agent 注册消息处理器
  try {
    const allAgents = manager.list();
    for (const agent of allAgents) {
      const agentId = agent.id;
      if (agentId) registerAgentMessageHandlerForAgent(agentId);
    }
    console.log(`[SubAgent] 已为 ${allAgents.length} 个现有 Agent 注册消息处理器`);
  } catch (e: any) {
    console.error('[SubAgent] 批量注册 Agent 消息处理器失败:', e.message);
  }

  // 导出供后续创建 Agent 时调用
  (globalThis as any).__registerAgentMessageHandler = registerAgentMessageHandlerForAgent;

  // ── V5 P1: 审批管理器 ──
  const approvalManager = new ApprovalManager(300000);
  console.log('[Approval] 审批管理器已初始化 (timeout=5min)');
  // 注入到 toolRegistry，使危险工具调用走审批流
  toolRegistry.setApprovalManager(approvalManager);

  // ── V5 P1: Hook 管理器 ──
  const hookManager = new HookManager(dataDir);
  console.log('[Hooks] Hook 管理器已初始化, 已加载', hookManager.list().length, '个 Hook');

  // ── V5 P1: 收件箱管理器 ──
  const inboxManager = new InboxManager(dataDir, getDB());
  console.log('[Inbox] 收件箱已初始化, 未读', inboxManager.unreadCount(), '条');

  // ── V5 P4: 技能管理器 ──
  const skillsDir = join(process.cwd(), 'skills');
  const skillManager = new SkillManager(skillsDir, dataDir);
  skillManager.scanLocal();
  console.log('[Skills] 技能管理器已初始化, 已安装', skillManager.list().length, '个技能');

  // ── V5 P5: 渠道管理器 ──
  const channelManager = new ChannelManager(dataDir);
  channelManager.load();
  console.log('[Channels] 渠道管理器已初始化, 已配置', channelManager.list().length, '个渠道');

  // ── V5 P3: 语音模块 ──
  const ttsManager = new TTSManager();
  const sttManager = new STTManager();
  console.log('[Voice] TTS:', ttsManager.getStatus(), '| STT:', sttManager.getStatus());

  // ── V5 P6: 自定义 Provider 管理器 ──
  const customProviderManager = new CustomProviderManager();
  console.log('[CustomProviders] 管理器已初始化, 支持', INFERENCE_BACKENDS.length, '种推理后端');

  // ── V5 P7: 调试面板 ──
  const debugPanel = new DebugPanel();
  console.log('[Debug] 调试面板已初始化 (默认关闭)');

  // ── V5 P3: Vision 图片理解 ──
  const visionManager = new VisionManager(aiHub);
  console.log('[Vision] 图片理解:', visionManager.getStatus());

  // ── V5 P2: 推送通知 ──
  const pushManager = new PushNotificationManager(dataDir);
  console.log('[Push] 推送通知:', pushManager.getStatus());

  // ── P1-4: Telegram 渠道（可选） ──
  let telegramAdapter: TelegramAdapter | null = null;
  if (process.env.TELEGRAM_BOT_TOKEN) {
    const tgConfig: TelegramConfig = {
      botToken: process.env.TELEGRAM_BOT_TOKEN,
      enabled: true,
      allowedChats: process.env.TELEGRAM_ALLOWED_CHATS?.split(','),
      requireMention: process.env.TELEGRAM_REQUIRE_MENTION !== 'false',
      defaultUserId: process.env.TELEGRAM_DEFAULT_USER || 'user-shen',
      defaultChatId: process.env.TELEGRAM_DEFAULT_CHAT || 'chat-telegram',
    };
    telegramAdapter = new TelegramAdapter(tgConfig, router, manager, db);
    const tgOk = await telegramAdapter.start();
    if (!tgOk) telegramAdapter = null;
  }

  const app = express();
  app.set('trust proxy', 1); // v5-P0-C: 反代部署时 req.ip 取 X-Forwarded-For 真实客户端
  app.disable('x-powered-by');
  // v2.0.42 observability wiring: record HTTP request count/duration (metrics.ts was dead code before)
  app.use(metricsMiddleware());
  app.use(express.json({ limit: '10mb' }));
// [FEATURE_MARKET] hard 404 before static serving
if (!FEATURE_MARKET) {
  app.use(['/market.html', '/market', '/market.js', '/market.css',
           '/api/market', '/api/market/*', '/api/mvp', '/api/mvp/*',
           '/api/hire', '/api/hire/*', '/js/market.js', '/css/market.css'],
    (_req, res) => { res.status(404).json({ error: 'not_found', feature: 'market' }); });
}

// [FEATURE_PLATFORM] /api/features 必须无条件注册，不能塞进上面的 if (!FEATURE_MARKET)。
// v2.0.32 实测踩过的坑：FEATURE_MARKET=false 时整块 if 不执行 → 路由不存在 →
// 前端拿到 404/空对象 → f.platform 是 undefined → !!undefined===false
// → 误判成"平台已关闭"，把好友入口全隐藏了。功能开关自己的接口不能被别人开关掉。
app.get('/api/features', (_req, res) => {
  res.json({
    market: FEATURE_MARKET,
    credits: false,
    wallet: false,
    hire: false,
    platform: FEATURE_PLATFORM,
  });
});

// [FEATURE_PLATFORM] 云平台社交功能下线：好友 / LAN 邻居 / 群组 / mesh 组网一律 404。
// 放在 static 与所有路由之前，只拦这些前缀，不影响 /api/auth/*（注册登录）、/api/chats/*（群聊）等本地功能。
if (!FEATURE_PLATFORM) {
  const blocked = [
    '/api/lan', '/api/friends', '/api/friend', '/api/mesh',
    '/api/user/find', '/api/user/search', '/api/instances',
  ];
  app.use(blocked, (_req: any, res: any) => {
    res.status(404).json({ error: 'not_found', feature: 'platform' });
  });
  console.log('[Feature] 云平台社交功能已关闭（FEATURE_PLATFORM=false），好友/LAN/mesh 返回 404；注册登录保留');
}

// [HUB_ONLY] v2.0.43 纯连接 Hub 模式（官方 lingxi-engine.com 即此模式）：
// 只保留账号认证 + 设备目录/反向中继 + 手机接管 UI，其余 API 一律 404。
// 云端不跑任何 AI：所有智能与数据仍在用户自己的电脑上。
const HUB_ONLY = /^(1|true|on)$/i.test(String(process.env.HUB_ONLY || ''));
if (HUB_ONLY) {
  app.use((req: any, res: any, next: any) => {
    const p = String(req.path || "");
    if (p === '/api' || p.startsWith('/api/')) {
      const allow = p.startsWith('/api/auth/') || p === '/api/auth'
        || p.startsWith('/api/app/') || p === '/api/app'
        || p === '/api/health' || p === '/api/features';
      if (!allow) return res.status(404).json({ error: 'not_found', mode: 'hub_only' });
      return next();
    }
    // 聊天 UI 只允许通过 /m/（中继接管）进入；/chat/ 直访与后台页一律 404。
    if (p === '/chat' || p.startsWith('/chat/')) {
      if (p === '/chat/platform-config.js') return next();
      return res.status(404).send('Not Found');
    }
    if (p === '/admin.html' || p === '/model-management.html' || p === '/platform-admin.html') {
      return res.status(404).send('Not Found');
    }
    next();
  });
  console.log('[Hub] HUB_ONLY=1 纯连接 Hub 模式：仅 /api/auth/* 与 /api/app/* 可用，其余 API 404');
}

  // v2 安全修复：阻止备份/敏感文件被 download（必须放在 express.static 前面）
  app.use((req: any, res: any, next: any) => {
    if (/\.bak\.|\.bak-|^\/\.(env|git)|\.sql$|\.db$|\.log$/i.test(req.path)) {
      return res.status(403).send('Forbidden');
    }
    next();
  });
  // v2.0.4: 安全响应头
  app.use((_req: any, res: any, next: any) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });
  // CORS: 允许本机 + 可通过 CORS_ORIGIN 配置额外允许的域名（逗号分隔）
  app.use((_req: any, res: any, next: any) => {
    const origin = _req.headers.origin || '';
    const allowedExtra = (process.env.CORS_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean);
    const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
    const isAllowed = allowedExtra.some(d => origin === d || origin.endsWith(`.${d}`));
    if (isLocal || isAllowed) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,PATCH,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
    }
    if (_req.method === 'OPTIONS') return res.status(204).end();
    next();
  });
  // ── 2026-09-13: 零依赖 HTTP 压缩中间件（gzip / brotli）──
  // 实测：首屏关键资源 702477 B → gzip 173404 B(24.7%) / brotli 131061 B(18.7%)
  // 仅作用于静态资源白名单，不触碰任何 /api 路由（含 SSE 流式）
  app.use((req: any, res: any, next: any) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const p = String(req.path || '');
    const isStaticAsset =
      p === '/' || p === '/index.html' ||
      (/^\/(?!api\/).+\.(?:js|mjs|css|html|svg|json|txt|webmanifest|map)$/i.test(p));
    if (!isStaticAsset) return next();

    const accept = String(req.headers['accept-encoding'] || '');
    const alg = /\bbr\b/.test(accept) ? 'br' : (/\bgzip\b/.test(accept) ? 'gzip' : null);
    if (!alg) return next();

    const COMPRESSIBLE = /^(?:text\/|application\/(?:javascript|json|xml|manifest\+json)|image\/svg\+xml)/i;
    const MIN_SIZE = 1024;
    // ESM 修复(2026-09-14): zlib 改用文件顶部 import。此前用 require('zlib') 在 ESM 下直接抛
    // "require is not defined"，导致每个静态资源请求 500、Web 全站白屏。
    const chunks: Buffer[] = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);

    const push = (chunk: any, encoding?: any): boolean => {
      if (chunk == null) return true;
      chunks.push(Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(chunk, (typeof encoding === 'string' ? encoding : 'utf8') as BufferEncoding));
      return true;
    };

    res.setHeader('Vary', 'Accept-Encoding');

    res.write = function (chunk: any, encoding?: any): boolean {
      if (res.headersSent && res.getHeader('content-encoding')) return origWrite(chunk, encoding);
      return push(chunk, encoding);
    };

    res.end = function (a?: any, b?: any, c?: any): any {
      const cbs = [a, b, c].filter((x) => typeof x === 'function');
      if (typeof a !== 'function' && a != null) push(a, typeof b === 'string' ? b : undefined);
      const body = Buffer.concat(chunks);
      const ctype = String(res.getHeader('content-type') || '');
      const already = res.getHeader('content-encoding');
      // 206 分片 / Range 响应绝不能压缩（否则 Content-Range 与实际字节不符）
      const isPartial = res.statusCode === 206 || Boolean(res.getHeader('content-range'));
      const cc = String(res.getHeader('cache-control') || '').toLowerCase();
      const noTransform = cc.split(',').some((d) => d.trim() === 'no-transform');
      if (already || isPartial || noTransform || body.length < MIN_SIZE || !COMPRESSIBLE.test(ctype)) {
        if (!already) res.setHeader('Content-Length', String(body.length));
        return origEnd(body, ...cbs);
      }
      let out: Buffer;
      try {
        out = alg === 'br'
          ? zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } })
          : zlib.gzipSync(body, { level: 6 });
      } catch {
        return origEnd(body, ...cbs);
      }
      res.setHeader('Content-Encoding', alg);
      res.setHeader('Content-Length', String(out.length));
      return origEnd(out, ...cbs);
    };

    next();
  });
    // /m/ 移动端入口 -> 复用 /chat/ 界面 (响应式已适配)
  app.get('/m/', (_req, res) => {
    res.sendFile(join(process.cwd(), 'web', 'chat', 'index.html'));
  });
  app.get('/m', (_req, res) => {
    res.redirect('/m/');
  });

  // 手机 App 主入口（登录 + 我的灵犀 + 一键接管）
  app.get(/^\/app$/, (_req, res) => res.redirect('/app/'));
  app.get('/app/connect', (_req, res) => res.sendFile(join(process.cwd(), 'web', 'app', 'connect.html')));
  app.get('/app/connect/', (_req, res) => res.sendFile(join(process.cwd(), 'web', 'app', 'connect.html')));

app.use(express.static(join(process.cwd(), 'web')));
  let port = parseInt(process.env.PORT || '3456', 10);
  // 单机多实例：--auto-port 时端口被占用自动顺延，避免 EADDRINUSE 崩溃
  port = await resolveAvailablePort(port, autoPort);
  // Security: bind address configurable (default 0.0.0.0 = legacy).
  // Set BIND_ADDR=127.0.0.1 to serve this machine only (kills LAN no-login entry).
  const bindAddr = (process.env.BIND_ADDR || '0.0.0.0').trim() || '0.0.0.0';

  // ── v2.0.7: 健康检查端点（置于鉴权/限流之前，供探针与部署脚本使用）──
  // 同时保留旧响应字段 status/agents/time，兼容前端状态栏与冒烟测试
  // ── v2.0.21: 暴露 commit SHA 与构建时间，消除“代码态 ≠ 运行态”盲区 ──
  let BUILD_COMMIT = process.env.LINGXI_COMMIT || '';
  if (!BUILD_COMMIT) {
    try {
      const { execSync } = await import('node:child_process');
      BUILD_COMMIT = execSync('git rev-parse --short HEAD', { timeout: 3000 }).toString().trim();
    } catch { BUILD_COMMIT = 'unknown'; }
  }
  const BUILD_TIME = process.env.LINGXI_BUILD_TIME || new Date().toISOString();

  // -- Observability: GET /metrics (Prometheus text format, wired in v2.0.42) --
  // Access: trusted local source (TRUSTED_LOCAL_MODE) passes; remote callers must
  // send X-Admin-Token matching ADMIN_TOKEN. METRICS_ENABLED=false disables it (404).
  app.get('/metrics', (req, res) => {
    if (String(process.env.METRICS_ENABLED ?? 'true').toLowerCase() === 'false') {
      return res.status(404).json({ ok: false, error: { code: 'not_found', message: 'metrics disabled' } });
    }
    const mToken = req.headers['x-admin-token'];
    const mExpected = process.env.ADMIN_TOKEN;
    const mAdminOk = !!mExpected && typeof mToken === 'string' && timingSafeTokenEqual(mToken, mExpected);
    if (!isTrustedLocalSource(req) && !mAdminOk) {
      return res.status(403).json({ ok: false, error: { code: 'forbidden', message: '/metrics requires a trusted local source or X-Admin-Token' } });
    }
    setGauge('lingxi_agents', manager.list().length);
    setGauge('lingxi_ws_connections', clients.size);
    setGauge('lingxi_memory_rss_bytes', process.memoryUsage().rss);
    // 2026-12-22: 子代理/协作的实时 gauge（计数由 setMetricsHandler 注入的 inc/observe 维护）
    try {
      const st = subAgentManager.stats();
      setGauge('lingxi_subagents_active', st.subagents.active);
      setGauge('lingxi_subagents_running', st.subagents.running);
      setGauge('lingxi_collab_sessions_active', st.collabs.inMemory);
      setGauge('lingxi_collab_sessions_running', st.collabs.running);
    } catch { /* ignore */ }
    res.type('text/plain; version=0.0.4; charset=utf-8').send(renderMetrics());
  });
  app.get('/api/health', (_req, res) => {
    try {
      let dbOk = false;
      try { dbOk = !!db && typeof (db as any).getUser === 'function'; } catch { dbOk = false; }
      res.json({
        ok: true,
        status: 'ok',
        version: (process.env.npm_package_version) || (() => { try { return JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')).version || '0.0.0'; } catch { try { return readFileSync(join(process.cwd(), 'version.txt'), 'utf8').trim(); } catch { return '0.0.0'; } } })(),
        commit: BUILD_COMMIT,
        buildTime: BUILD_TIME,
        agents: manager.list().length,
        time: Date.now(),
        uptime: Math.floor(process.uptime()),
        memory: process.memoryUsage().rss,
        wsConnections: clients.size,
        db: dbOk,
        timestamp: Date.now(),
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── 全局鉴权兜底：所有 /api 路由至少走一次 JWT 检查 ──
  app.use('/api', jwtAuth({ required: false }));
  // ── 危险操作鉴权：破坏性/配置类/工具执行类路由必须登录（挂在具体路由上） ──
  const requireAuth = jwtAuth({ required: true }) as unknown as import('express').RequestHandler;
// v2.3.1: 市场浏览类接口使用可选鉴权（公网可浏览，登录用户可发布/雇佣）
void (jwtAuth({ required: false }) as unknown as import('express').RequestHandler);

  // ─────────────────────────────────────────────────────────────
  // 手机 App 连接层：同一账号 → 发现名下所有灵犀 → 在线才能接管
  // 云端灵犀兼任「设备在线目录」，电脑端登录后自动登记 + 60s 心跳。
  // ─────────────────────────────────────────────────────────────
  (globalThis as any).__getDB = getDB;
  (globalThis as any).__agentManager = manager;
  try {
    const appVersion = (() => {
      try { return readFileSync(join(process.cwd(), 'version.txt'), 'utf8').trim(); } catch { return '0.0.0'; }
    })();
    // 设备目录落 SQLite（与主库同一个 main.db），支撑几千到几万台设备在线登记。
    // 旧实现每次心跳全量读写 JSON，几万设备时是 O(N) 写放大，会把 Hub 磁盘 IO 打满。
    let appDirectory: AppDirectoryStore | null = null;
    try {
      appDirectory = new AppDirectoryStore(getDB());
      console.log(`[AppDirectory] 设备目录就绪（SQLite）· 已登记 ${appDirectory.count()} 台设备`);
    } catch (e: any) {
      console.warn('[AppDirectory] 初始化失败，退化为内存模式:', e?.message || e);
    }
    const appConnect = registerAppConnectRoutes(app, {
      dataDir,
      port,
      version: appVersion || '0.0.0',
      requireAuth,
      db,
      nextNumericId,
      directory: appDirectory,
    });
    appConnect.startHeartbeat();
    appConnect.startRelayClient();
    console.log(`[AppConnect] 手机连接层就绪 · 实例=${appConnect.instanceId} · 云端入口=${appConnect.hubUrl || '(未配置)'}`);
  } catch (e: any) {
    console.warn('[AppConnect] 初始化失败（不影响引擎本体）:', e?.message || e);
  }

  // ── 认证接口限流 ──
  app.use('/api/auth', authRateLimit);
  // ── v2.0.4: 通用 API 限流（30次/分钟）──
  // 公开部署（几千~几万用户）注意：旧实现按 "IP:路径" 计数，而线上所有请求都经 nginx 反代，
  // IP 恒为 127.0.0.1 → 全站用户共用一个桶，30 次/分钟立刻耗尽，表现为「点几下就 429」。
  // 改为：已登录按用户 ID 计数（每人独立额度），未登录才按 IP；额度同时放宽到 240 次/分钟。
  // 仍然防刷：登录另有 loginAccountRateLimit(账号5/分钟)+loginIpRateLimit(IP20/分钟)，
  app.use('/api', apiRateLimit);
  // 让限流拿到真实客户端 IP（nginx 反代必须）；只影响 Express 的 req.ip，
  // 不改变任何鉴权逻辑。本机单机使用时没有 XFF 头，行为与以前一致。
  try { app.set('trust proxy', 1); } catch { /* ignore */ }

  // ════════════════════════════════════════════════
  // ── V7 认证路由（持久身份：邮箱+密码+数字ID+JWT） ──
  // ════════════════════════════════════════════════

  // ── V7: 注册（邮箱 + 密码 + 数字 ID） ──
  app.post('/api/auth/register', async (req, res) => {
    if (!registrationOpen()) return registrationClosedReply(res);
    try {
      const { password, display_name, invite_code, agent_binding, email_code } = req.body || {};
      // 2026-12-23 FIX(注册-1)：邮箱统一 trim + 小写。users.email 的唯一索引区分大小写，
      // 原来 A@x.com 与 a@x.com 能注册成两个账号，之后换一种写法登录就提示「邮箱或密码错误」。
      const email = String((req.body || {}).email ?? '').trim().toLowerCase();
      // ── 注册邮箱验证码（2026-11-30 修复）──
      // 2026-12-22 强制校验：默认必填；只有显式设 REGISTRATION_REQUIRE_EMAIL_CODE=false/0/off/no 才关闭
      const requireEmailCode = !/^(0|false|off|no)$/i.test(String(process.env.REGISTRATION_REQUIRE_EMAIL_CODE ?? '').trim());
      // 管理员显式关闭验证码（REGISTRATION_REQUIRE_EMAIL_CODE=false）时视为已验证，否则生产环境登录会被
      // loginWithEmail 的「邮箱未验证」拦死（验证邮件本身只是日志 mock，用户没有任何自助验证入口）。
      let emailVerifiedByCode = !requireEmailCode;
      if (requireEmailCode || email_code) {
        if (!email_code) return res.status(400).json({ error: '请先获取邮箱验证码', code: 'email_code_required' });
        const storedCode = verificationCodes.get(email);
        if (!storedCode) return res.status(400).json({ error: '请先获取验证码' });
        // 2026-12-30 FIX(验证码用途): 注册只认 purpose='register' 的码，防止拿「找回密码」的码去注册（反之 reset 侧已有同类校验）
        if (storedCode.purpose && storedCode.purpose !== 'register') return res.status(400).json({ error: '验证码用途不匹配，请重新获取' });
        if (Date.now() > storedCode.expiresAt) { verificationCodes.delete(email); return res.status(400).json({ error: '验证码已过期，请重新获取' }); }
        // 尝试次数限制：与 register-with-email 保持一致，防 6 位验证码暴力枚举
        const _att = verificationAttempts.get(email);
        if (_att && Date.now() - _att.firstAttempt < ATTEMPT_WINDOW) {
          if (_att.count >= MAX_CODE_ATTEMPTS) return res.status(429).json({ error: '验证码尝试次数过多，请稍后再试' });
          _att.count++;
        } else {
          verificationAttempts.set(email, { count: 1, firstAttempt: Date.now() });
        }
        if (storedCode.code !== String(email_code)) return res.status(400).json({ error: '验证码错误' });
        verificationAttempts.delete(email);
        // 2026-12-23 FIX(注册-2)：验证码改为「注册成功后才作废」。原来校验一通过就立刻删除，
        // 后续任一步失败（邮箱已注册 / 官网不可达 / 建引擎失败）都得重新收一次码，网络一抖就卡死在注册页。
        emailVerifiedByCode = true;
      }
      // ── v2.0.50 官网账号中心：全网唯一账号由灵犀官网分配 ──
      // 配置了 LINGXI_ACCOUNT_HUB 时：先在官网注册（号段全网唯一），再把账号镜像到本地 users 表，
      // 本地签发 JWT（当前会话用本机 token）。
      // 2026-12-22 统一 ID：配置了官网账号中心时，注册/登录必须走官网，官网不可达或关闭注册时
      // 直接报错，绝不再回退本地自增号段 —— 否则会出现「同一邮箱一台机器一个 ID」的多套号。
      if (accountHubEnabled()) {
        try {
          const hub = await hubRegister(email, password, display_name, invite_code);
          if (hub.ok && hub.user) {
            const localId = mirrorHubUser(db, hub.user);
            const mirror = db.getUser(localId) || db.getUserByNumericId(Number(hub.user.numeric_id));
            let tokens: any = {};
            try {
              // 镜像行密码为空 → 直接建本地会话（官网已校验过密码）
              tokens = await auth.issueSessionForUser(localId);
            } catch (te: any) {
              console.warn('[AccountHub] 本地会话签发失败:', te?.message || te);
            }
            let agent: any = undefined;
            if (agent_binding === 'auto_default' && mirror) {
              try {
                agent = manager.register(mirror.id, `${display_name || mirror.display_name}的灵犀引擎`, `${display_name || mirror.display_name} 的 AI 助手`, 'semi');
                if (defaultModel) { try { await manager.update(agent.id, { model: defaultModel, modelSource: 'local' }); } catch {} }
              } catch (ae: any) { console.warn('[AccountHub] 建 AI 失败:', ae?.message || ae); }
            }
            try { persistHubBinding(mirror?.id || localId, Number(hub.user.numeric_id), hub.accessToken || ''); } catch {}
            try { announceLanNow(); } catch {}
            console.log(`[AccountHub] 官网注册成功 · numeric_id=${hub.user.numeric_id} · 本地镜像=${localId}`);
            verificationCodes.delete(email); verificationAttempts.delete(email);
            if (emailVerifiedByCode && mirror) { try { getDB().run('UPDATE users SET email_verified = 1, updated_at = ? WHERE id = ?', [Date.now(), String(mirror.id)]); } catch { /* ignore */ } }
            return res.json({
              ok: true, user: mirror || hub.user, agent,
              ...tokens,
              accountSource: 'hub',
              hubUser: hub.user,
              hubToken: hub.accessToken,
            });
          }
          if (hub.code === 'registration_closed') {
            return res.status(403).json({ error: '官网已关闭公开注册，请联系管理员', code: 'registration_closed' });
          }
          if (hub.error && /已被注册|已存在|exists/i.test(hub.error)) {
            return res.status(400).json({ error: hub.error });
          }
          return res.status(503).json({ error: `官网注册失败：${hub.error || '账号服务不可用'}`, code: hub.code || 'account_hub_failed' });
        } catch (he: any) {
          console.warn('[AccountHub] 官网注册异常:', he?.message || he);
          return res.status(503).json({ error: '官网账号服务不可达，请稍后再试', code: 'account_hub_unreachable' });
        }
      }
      const result = await auth.register({
        email, password, displayName: display_name, inviteCode: invite_code,
        agentBinding: agent_binding || 'skip',
      });
      // 2026-12-23 FIX(注册-3)：注册成功才作废验证码；验证码已校验通过 → 直接标记 email_verified。
      // 原来 register 从不置 email_verified=1，而 loginWithEmail 在 NODE_ENV=production 下强制要求已验证
      // → 生产环境「注册成功 → 登录提示邮箱未验证」，且验证邮件只是日志 mock，用户永远卡在登录页。
      verificationCodes.delete(email); verificationAttempts.delete(email);
      if (emailVerifiedByCode && result.user) {
        try { getDB().run('UPDATE users SET email_verified = 1, updated_at = ? WHERE id = ?', [Date.now(), String(result.user.id)]); } catch { /* ignore */ }
      }
      // FIX-20261220-beacon-refresh: 注册成功立刻广播信标，邻居马上能看到这个新用户
      try { announceLanNow(); } catch {}
      // 注册成功后自动登录并签发 token，前端无需再次登录
      let tokens: any = {};
      try { tokens = await auth.loginWithEmail(email, password); } catch {}
      // 如果选了 auto_default，自动创建灵犀引擎
      if (agent_binding === 'auto_default' && result.user) {
        try {
          const agent = manager.register(result.user.id, `${display_name}的灵犀引擎`, `${display_name} 的 AI 助手`, 'semi');
          if (defaultModel) {
            try { await manager.update(agent.id, { model: defaultModel, modelSource: 'local' }); } catch {}
          }
          res.json({ ok: true, user: result.user, agent, ...tokens });
        } catch (ae: any) {
          res.json({ ok: true, user: result.user, agentError: ae.message, ...tokens });
        }
      } else {
        res.json({ ok: true, user: result.user, ...tokens });
      }
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // ── V7: 邮箱验证 ──
  app.get('/api/auth/verify-email', (req, res) => {
    try {
      const token = req.query.token as string;
      if (!token) return res.status(400).json({ error: '缺少 token' });
      const result = auth.verifyEmail(token);
      res.json({ ok: true, message: '邮箱验证成功', userId: result.userId, email: result.email });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // ── V7: 登录（邮箱 + 密码） ──
  // ── 2026-12-04：封禁状态校验（此前全仓库没有任何 banned 校验，封禁形同虚设）──
  function isUserBanned(userId: any): boolean {
    if (!userId) return false;
    try {
      const row: any = getDB().prepare('SELECT status FROM users WHERE id = ?').get(String(userId));
      return !!row && row.status === 'banned';
    } catch { return false; }
  }

  app.post('/api/auth/login', loginIpRateLimit, loginAccountRateLimit, async (req, res) => {
    try {
      // 2026-12-23 FIX(登录-1)：邮箱归一化（trim + 小写），与注册侧口径一致，避免大小写不同查不到账号
      const email = String((req.body || {}).email ?? '').trim().toLowerCase();
      const password = (req.body || {}).password;
      if (!email || !password) return res.status(400).json({ error: '邮箱和密码必填' });
      // ── v2.0.50 官网账号中心：先用官网校验（全网唯一账号），成功则镜像+签发本机会话 ──
      // 2026-12-22 统一 ID：账号中心启用时登录失败必须有明确结论，不能落回本地自增号账号。
      let hubLoginDone = false;
      if (accountHubEnabled()) {
        let hubResult: any = null;
        try {
          hubResult = await hubLogin(email, password);
        } catch (he: any) { console.warn('[AccountHub] 官网登录异常:', he?.message || he); }
        if (hubResult && hubResult.ok && hubResult.user) {
          const localId = mirrorHubUser(db, hubResult.user);
          let mirror = db.getUser(localId) || db.getUserByNumericId(Number(hubResult.user.numeric_id));
          if (!mirror) {
            // 镜像行可能因为唯一键冲突没建起来（例如本地老库同号段被占用）→ 重试一次并显式报错
            try { mirror = (db as any).getUserByNumericId?.(Number(hubResult.user.numeric_id)) || null; } catch { mirror = null; }
          }
          if (!mirror) {
            console.warn('[AccountHub] 官网登录成功但本地镜像缺失，无法签发本机会话:', hubResult.user.numeric_id);
            return res.status(503).json({ error: '官网账号同步失败，请稍后再试', code: 'account_mirror_failed' });
          }
          const result = await auth.issueSessionForUser(localId);
          if (isUserBanned((result as any)?.user?.id ?? (result as any)?.userId)) {
            try { auth.logout((result as any)?.sessionId ?? (result as any)?.sid); } catch {}
            return res.status(403).json({ error: '该账号已被封禁，请联系管理员' });
          }
          try { persistHubBinding(localId, Number(hubResult.user.numeric_id), hubResult.accessToken || ''); } catch {}
          hubLoginDone = true;
          try {
            const ac: any = (globalThis as any).__appConnect;
            if (ac && email && password) void ac.linkAccount(String(email), String(password), ac.hubUrl || undefined);
          } catch { /* ignore */ }
          // 镜像行无本地密码；返回官网 token 供前端/调用方继续访问官网 API
          return res.json({ ok: true, ...result, accountSource: 'hub', hubToken: hubResult.accessToken, hubUser: hubResult.user });
        }
        if (hubResult && hubResult.code === 'account_hub_unreachable') {
          return res.status(503).json({ error: '官网账号服务不可达，请稍后再试', code: 'account_hub_unreachable' });
        }
        // 官网校验失败（密码错/账号不存在等）→ 仍然允许本地旧账号（2026-12-22 之前注册的）用本地密码登录，
        // 但不再新建任何本地单独账号（注册路径统一走官网）。
      }
      if (!hubLoginDone) {
      const result = await auth.loginWithEmail(email, password);
      // 2026-12-04：封禁拦截（密码校验通过后再查，避免泄露账号是否存在）
      if (isUserBanned((result as any)?.user?.id ?? (result as any)?.userId)) {
        try { auth.logout((result as any)?.sessionId ?? (result as any)?.sid); } catch { /* 会话已由封禁接口吊销 */ }
        return res.status(403).json({ error: '该账号已被封禁，请联系管理员' });
      }
      // 电脑端登录同一账号后自动登记到云端目录（失败不影响登录本身）
      try {
        const ac: any = (globalThis as any).__appConnect;
        if (ac && email && password) void ac.linkAccount(String(email), String(password), ac.hubUrl || undefined);
      } catch { /* ignore */ }
      res.json({ ok: true, ...result });
      }
    } catch (err: any) {
      res.status(401).json({ error: err.message });
    }
  });

  // ── V7: 登录（数字 ID + 密码） ──
  app.post('/api/auth/login-by-id', loginIpRateLimit, loginAccountRateLimit, async (req, res) => {
    try {
      const { numeric_id, password } = req.body;
      if (!numeric_id || !password) return res.status(400).json({ error: '数字ID和密码必填' });
      // v2.0.50 官网账号中心：数字 ID 是全网唯一的（官网分配），先向官网登录
      if (accountHubEnabled()) {
        let hubResult: any = null;
        try {
          hubResult = await hubLoginByNumericId(Number(numeric_id), password);
        } catch (he: any) { console.warn('[AccountHub] 官网数字ID登录异常:', he?.message || he); }
        if (hubResult && hubResult.ok && hubResult.user) {
          const localId = mirrorHubUser(db, hubResult.user);
          const mirror = db.getUser(localId) || db.getUserByNumericId(Number(hubResult.user.numeric_id));
          if (!mirror) {
            return res.status(503).json({ error: '官网账号同步失败，请稍后再试', code: 'account_mirror_failed' });
          }
          const result = await auth.issueSessionForUser(localId);
          if (isUserBanned((result as any)?.user?.id ?? (result as any)?.userId)) {
            try { auth.logout((result as any)?.sessionId ?? (result as any)?.sid); } catch {}
            return res.status(403).json({ error: '该账号已被封禁，请联系管理员' });
          }
          try { persistHubBinding(localId, Number(hubResult.user.numeric_id), hubResult.accessToken || ''); } catch {}
          return res.json({ ok: true, ...result, accountSource: 'hub', hubToken: hubResult.accessToken, hubUser: hubResult.user });
        }
        if (hubResult && hubResult.code === 'account_hub_unreachable') {
          return res.status(503).json({ error: '官网账号服务不可达，请稍后再试', code: 'account_hub_unreachable' });
        }
      }
      const result = await auth.loginWithNumericId(Number(numeric_id), password);
      // 2026-12-04：封禁拦截（密码校验通过后再查，避免泄露账号是否存在）
      if (isUserBanned((result as any)?.user?.id ?? (result as any)?.userId)) {
        try { auth.logout((result as any)?.sessionId ?? (result as any)?.sid); } catch { /* 会话已由封禁接口吊销 */ }
        return res.status(403).json({ error: '该账号已被封禁，请联系管理员' });
      }
      res.json({ ok: true, ...result });
    } catch (err: any) {
      res.status(401).json({ error: err.message });
    }
  });

  // ── 20261222: 真正可用的找回密码（验证码化）──
  // 背景：旧实现 auth.forgotPassword() 只 console.log 一个 token 链接（mock），用户根本收不到邮件 → 找回密码形同虚设。
  // 现在改为「发 6 位验证码 + 用 验证码 重置」：
  //   POST /api/auth/forgot-password { email }        → 生成 purpose='reset' 的验证码并发邮件
  //   POST /api/auth/reset-password  { email, code, new_password } → 校验验证码后改密
  // 保留旧 token 链接路径（{ token, new_password }）以兼容历史调用。
  app.post('/api/auth/forgot-password', codeSendRateLimit, async (req, res) => {
    // 无论结果如何都回 200（防邮箱枚举）
    const okBody = { ok: true, message: '如果该邮箱已注册，验证码已发送' };
    try {
      const email = String((req.body || {}).email || '').trim().toLowerCase(); // 2026-12-30 FIX(邮箱归一化)
      if (!email || !email.includes('@')) return res.status(400).json({ error: '请输入有效的邮箱' });
      // 60 秒冷却
      const prev = verificationCodes.get(email);
      const lastSentAt = prev ? (prev.sentAt ?? (prev.expiresAt - 5 * 60 * 1000)) : 0;
      if (lastSentAt && Date.now() - lastSentAt < 60 * 1000) {
        return res.status(429).json({ error: '发送太频繁，请 60 秒后再试' });
      }
      let registered = false;
      try { registered = !!db.getUserByEmail(email); } catch { /* 查询失败按未注册处理 */ }
      if (!registered) return res.json(okBody);   // 防枚举：不真的发信
      const code = String(randomInt(100000, 1000000));
      verificationCodes.set(email, { email, code, purpose: 'reset', expiresAt: Date.now() + 5 * 60 * 1000, sentAt: Date.now() });
      await _sendAuthCodeMail(email, code, 'reset');
      return res.json(okBody);
    } catch {
      return res.json(okBody);
    }
  });

  // ── 重置密码（验证码路径 + 兼容旧 token 链接路径）──
  app.post('/api/auth/reset-password', async (req, res) => {
    try {
      const { token, new_password, email, code } = req.body || {};
      if (token) {
        // 旧路径：token 链接（auth.forgotPassword 生成的）
        await auth.resetPassword(token, new_password);
        return res.json({ ok: true, message: '密码已重置，请重新登录' });
      }
      // 新路径：邮箱 + 验证码
      const em = String(email || '').trim().toLowerCase(); // 2026-12-30 FIX(邮箱归一化)
      const cc = String(code || '').trim();
      if (!em || !cc) return res.status(400).json({ error: '缺少邮箱或验证码' });
      if (!new_password || String(new_password).length < 6) return res.status(400).json({ error: '密码至少6位' });
      const stored = verificationCodes.get(em);
      if (!stored) return res.status(400).json({ error: '请先获取验证码' });
      if (stored.purpose !== 'reset') return res.status(400).json({ error: '验证码类型不匹配，请重新获取' });
      if (Date.now() > stored.expiresAt) { verificationCodes.delete(em); return res.status(400).json({ error: '验证码已过期，请重新获取' }); }
      // 尝试次数（防 6 位码暴力枚举）
      const att = verificationAttempts.get(em);
      if (att && Date.now() - att.firstAttempt < ATTEMPT_WINDOW) {
        if (att.count >= MAX_CODE_ATTEMPTS) return res.status(429).json({ error: '验证码尝试次数过多，请稍后再试' });
        att.count++;
      } else {
        verificationAttempts.set(em, { count: 1, firstAttempt: Date.now() });
      }
      if (stored.code !== cc) return res.status(400).json({ error: '验证码错误' });
      const user = db.getUserByEmail(em);
      if (!user) return res.status(400).json({ error: '该邮箱未注册' });
      const { default: bcrypt } = await import('bcryptjs');
      const newHash = await bcrypt.hash(String(new_password), 10);
      dbUpdateUserPassword(user.id, newHash);
      try { dbRevokeUserSessions(user.id); } catch { /* 老库无该表则忽略 */ }
      verificationCodes.delete(em);
      verificationAttempts.delete(em);
      return res.json({ ok: true, message: '密码已重置，请重新登录' });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // ── V7: 刷新 token ──
  app.post('/api/auth/refresh', async (req, res) => {
    try {
      const { refresh_token } = req.body;
      if (!refresh_token) return res.status(400).json({ error: '缺少 refresh_token' });
      const result = await auth.refreshAccessToken(refresh_token);
      // 2026-12-04：封禁用户不得续期 token
      if (isUserBanned((result as any)?.user?.id ?? (result as any)?.userId)) {
        return res.status(403).json({ error: '该账号已被封禁，请联系管理员' });
      }
      res.json({ ok: true, ...result });
    } catch (err: any) {
      res.status(401).json({ error: err.message });
    }
  });

  // ── 2026-12-09 P2-11: 签发一次性 WebSocket 票据 ──
  // 前端用 Authorization: Bearer <JWT> 走普通 HTTP 换票，再用 ?ticket= 升级连接。
  // 票据 30s 有效、单次消费、纯内存，JWT 不再出现在 WebSocket URL（也就不会进
  // 网关 access log / 浏览器历史 / 崩溃上报）。
  app.post('/api/ws-ticket', requireAuth, (req, res) => {
    try {
      const userId = String((req as any).user?.sub || '').trim();
      if (!userId) {
        res.status(401).json({ ok: false, error: { code: 'unauthorized', message: '未登录' } });
        return;
      }
      const ticket = issueWsTicket(userId);
      res.set('Cache-Control', 'no-store');
      res.json({ ok: true, ticket, expiresIn: Math.round(WS_TICKET_TTL_MS / 1000) });
    } catch (e: any) {
      console.error('[WS-Ticket] 签发失败:', e?.message || e);
      res.status(500).json({ ok: false, error: { code: 'ws_ticket_failed', message: e?.message || '签发失败' } });
    }
  });

  // ── V7: 注销 ──
  app.post('/api/auth/logout', jwtAuth({ required: true }), (req, res) => {
    try {
      const sid = (req as any).user?.sid;
      const uid = (req as any).user?.sub;
      if (sid) auth.logout(sid);
      // 登出时设置用户状态为 offline
      if (uid) {
        try { getDB().run('UPDATE users SET status = ?, last_active_at = ? WHERE id = ?', ['offline', Date.now(), uid]); } catch {}
        try { broadcast({ type: 'user.offline', userId: uid }); } catch {}
      }
      res.json({ ok: true, message: '已注销' });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // ── V7: 当前用户信息（需 JWT） ──
  app.get('/api/auth/me', jwtAuth({ required: true }), (req, res) => {
    const user = { ...(req as any).user };
    const platformApiUrl = (globalThis as any).__platformApiUrl || '';
    const platformAdminToken = (globalThis as any).__platformAdminToken || '';

    // 情况 1: 平台 admin-auto 模式（未登录，使用平台 admin 身份）
    if (user.sid === 'platform-admin') {
      const pa = (globalThis as any).__platformAdminUser;
      if (pa) {
        user.id = String(pa.id);
        user.display_name = pa.username;
        user.username = pa.username;
        user.numeric_id = pa.id;
        user.email = pa.email || '';
        user.points = pa.points;
        user.status = pa.status || 'active';
        user.role = pa.role || 'admin';
      }
      return res.json({ ok: true, user });
    }

    // 情况 2: 平台 JWT（用户通过平台登录，payload 含 id/username/role）
    if (user.id && !user.sub) {
      // 这是平台签发的 JWT，补全字段
      user.sub = String(user.id);
      user.numeric_id = Number(user.id);
      user.sid = user.sid || 'platform';
      user.roles = user.roles || [user.role || 'user'];
      // 从平台 API 获取最新用户信息
      if (platformApiUrl) {
        void (async () => {
          try {
            const resp = await fetchPlatform(`${platformApiUrl}/api/user/${user.id}`);
            const d = await resp.json() as any;
            if (d.ok && d.user) {
              user.username = d.user.username;
              user.display_name = d.user.username;
              user.email = d.user.email || '';
              // 补充积分等信息
              if (platformAdminToken) {
                try {
                  const ar = await fetchPlatform(`${platformApiUrl}/api/admin/users/${user.id}?token=${platformAdminToken}`);
                  const ad = await ar.json() as any;
                  if (ad.ok && ad.user) {
                    user.points = ad.user.points;
                    user.status = ad.user.status;
                  }
                } catch {}
              }
            }
          } catch {}
          // 确保 main.db 中有对应的本地记录（用于聊天引用）
          const localId = String(user?.id ?? '');
          try {
            const existing = db.getUser(localId);
            if (!existing && user.username) {
              db.createUser(localId, user.username);
              const raw2 = getDB();
              // 2026-12-05 FIX：db.createUser() 内部已按本地序列分配 numeric_id；
              // 原代码这里无条件覆盖成 Number(user.id)：平台 id 非数字 → NaN，与本地已有号撞号 → UNIQUE 报错，
              // 而整段被下面的空 catch 静默吞掉（用户登录成功但本地记录残缺、日志无痕）。
              // 现在只在「平台 id 是正整数且未被其他用户占用」时才对齐，否则保留本地分配的号。
              const platformNid = Number(user.id);
              const nidTaken =
                Number.isInteger(platformNid) && platformNid > 0
                  ? raw2.prepare('SELECT 1 FROM users WHERE numeric_id = ? AND id <> ?').get(platformNid, localId)
                  : true;
              if (!nidTaken) {
                raw2.run('UPDATE users SET numeric_id = ?, status = ? WHERE id = ?', [platformNid, 'online', localId]);
              } else {
                raw2.run('UPDATE users SET status = ? WHERE id = ?', ['online', localId]);
              }
              void saveToDisk();
            } else if (existing && user.username && existing.display_name !== user.username) {
              // 修复: 同步云平台最新 display_name 到本地数据库，避免刷新后回退为"用户+nid"
              const raw2 = getDB();
              raw2.run('UPDATE users SET display_name = ?, status = ? WHERE id = ?', [user.username, 'online', localId]);
              void saveToDisk();
            } else if (existing) {
              // 2026-12-12 FIX：老用户重新登录（昵称没变）时原来完全不碰 status —— 上次 WS 断开被标 offline 后，
              // 再登录个人中心仍显示「离线」。登录成功即视为在线；登出（/api/auth/logout）与 WS 全部断开时再置回 offline。
              const raw2 = getDB();
              raw2.run('UPDATE users SET status = ?, last_active_at = ? WHERE id = ?', ['online', Date.now(), localId]);
            }
          } catch (e: any) { console.warn(`[Auth] 平台用户 ${localId} 本地映射失败:`, e?.message || e); }
          // 注册到 Mesh 平台（让其他实例能找到此用户）
          try {
            const meshUrl = process.env.MESH_PLATFORM_URL || '';
            const meshTok = process.env.MESH_TOKEN || '';
            if (meshUrl && meshTok && user.numeric_id) {
              fetchPlatform(`${meshUrl.replace(/\/$/, '')}/api/users/register`, {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${meshTok}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ instanceId: getInstanceId(), numericId: Number(user.numeric_id), displayName: user.username || user.display_name || '', email: user.email || '', userId: String(user.id) }),
              }).catch(() => {});
            }
          } catch {}
          res.json({ ok: true, user });
        })();
      } else {
        res.json({ ok: true, user });
      }
      return;
    }

    // 情况 3: 引擎本地 JWT（admin-auto 回退模式或本地注册用户）
    try {
      const dbUser = db.getUser(user.sub || user.id || '');
      if (dbUser) {
        user.id = dbUser.id;
        user.display_name = dbUser.display_name;
        user.numeric_id = dbUser.numeric_id;
        user.email = dbUser.email;
        user.username = dbUser.username;
        user.status = dbUser.status;
        user.avatar_url = dbUser.avatar_url || '';
        user.bio = dbUser.bio || '';
        user.email_verified = !!dbUser.email_verified;
      }
    } catch {}
    // 兜底: 从 sub 取 id
    if (!user.id && user.sub) user.id = String(user.sub);
    res.json({ ok: true, user });
  });

    // ── v2.4.1: /api/user/me 兼容别名（旧前端/客户端 checkAuthStatus 调用，避免 404 误清登录态）──
  app.get('/api/user/me', jwtAuth({ required: true }), (req, res) => {
    try {
      const user = { ...(req as any).user };
      if (!user.id && user.sub) user.id = String(user.sub);
      if (user.numeric_id === undefined && user.numericId !== undefined) user.numeric_id = user.numericId;
      res.json({ ok: true, user });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

// ── V7: Admin 管理接口 ──
// 2026-12-09: 实现抽到 src/routes/admin-console.ts。守卫必须留在本文件且先于注册调用（route-mount-contracts 测试锁定该顺序）。
  app.use('/api/admin/*', adminAuth);
  registerAdminConsoleRoutes(app, {
    inboxManager,
    // 20261222: 群发消息用 —— broadcast 定义在 main() 里（function 声明，调用时已就绪）
    broadcast: (ev: any) => { try { (broadcast as any)(ev); } catch { /* ignore */ } },
  });

  // ── 旧版兼容：验证码发送（保留 demo 模式） ──
  // ── 20261222: 共用发码函数（send-code / forgot-password 都用）──
  //   返回 { mode: 'smtp' | 'local' | 'fail', error?: string }
  //   smtp: 已配置 SMTP 并成功发出；local: 未配 SMTP 且是 dev 模式（验证码直接回给客户端）；fail: 发不出去
  async function _sendAuthCodeMail(email: string, code: string, purpose: 'register' | 'reset'): Promise<{ mode: 'smtp' | 'local' | 'fail'; error?: string }> {
    if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
      try {
        const nodemailer: any = await import('nodemailer');
        const transporter = nodemailer.createTransport({
          host: process.env.SMTP_HOST,
          port: parseInt(process.env.SMTP_PORT || '465', 10),
          secure: (process.env.SMTP_SECURE || 'true') !== 'false',
          auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
        });
        await transporter.sendMail({
          from: process.env.SMTP_FROM || process.env.SMTP_USER,
          to: email,
          subject: purpose === 'reset' ? '灵犀引擎重置密码验证码' : '灵犀引擎注册验证码',
          text: purpose === 'reset' ? `您的重置密码验证码是 ${code}，5 分钟内有效。如非本人操作请忽略。` : `您的注册验证码是 ${code}，5 分钟内有效。如非本人操作请忽略。`,
        });
        console.log('[Auth] 验证码邮件已发送:', email);
        return { mode: 'smtp' };
      } catch (mailErr: any) {
        console.warn('[Auth] SMTP 发送失败:', mailErr.message);
        if (!isDevMode()) return { mode: 'fail', error: '验证码邮件发送失败，请稍后重试或联系管理员' };
      }
    }
    if (!isDevMode()) return { mode: 'fail', error: '服务端未配置邮件服务，暂时无法发送验证码' };
    console.log('[Auth] 验证码(本地开发模式):', email, code);
    return { mode: 'local' };
  }

  app.post('/api/auth/send-code', codeSendRateLimit, async (req, res) => {
    if (!registrationOpen()) return registrationClosedReply(res);
    // 2026-12-30 FIX：验证码按归一化邮箱（trim+小写）存取，与 /api/auth/register 的取值口径一致，
     // 否则用户填 A@x.com 取码、注册侧按 a@x.com 查 → 永远「请先获取验证码」。
    const email = String((req.body || {}).email ?? '').trim().toLowerCase();
    if (!email || !email.includes('@')) {
      return res.status(400).json({ error: '请输入有效的邮箱地址' });
    }
    // 60 秒重发冷却（防滥用）：上次发码不足 60s 则拒绝（用 sentAt，不用 expiresAt 倒推）
    const prevCode = verificationCodes.get(email);
    const lastSentAt = prevCode ? (prevCode.sentAt ?? (prevCode.expiresAt - 5 * 60 * 1000)) : 0;
    if (lastSentAt && Date.now() - lastSentAt < 60 * 1000) {
      return res.status(429).json({ error: '发送太频繁，请 60 秒后再试' });
    }
    // 20261222: 区分用途 —— register(默认，注册) 与 reset(找回密码)
    //   register：已注册邮箱不发码（防对老账号刷验证码邮件）
    //   reset：只有已注册邮箱才发码（找回密码必须），未注册静默不发、但仍返回 ok 防枚举
    const purpose: 'register' | 'reset' = String(req.body.purpose || 'register') === 'reset' ? 'reset' : 'register';
    let emailRegistered = false;
    try { emailRegistered = !!db.getUserByEmail(email); } catch { /* 查询失败不阻断 */ }
    if (purpose === 'register' && emailRegistered) {
      return res.status(400).json({ error: '该邮箱已注册，请直接登录或找回密码' });
    }
    if (purpose === 'reset' && !emailRegistered) {
      // 防枚举：未注册邮箱照样走完不要钱的路径，但**不真的发信**（别浪费 SMTP 配额）
      return res.json({ ok: true, mode: 'silent', message: '如果该邮箱已注册，验证码已发送', expiresIn: 300 });
    }
    const code = String(randomInt(100000, 1000000));
    const expiresAt = Date.now() + 5 * 60 * 1000;
    const username = req.body.username;
    verificationCodes.set(email, { email, code, username, purpose, expiresAt, sentAt: Date.now() });
    // ── 20261222: 复用共用发码函数 ──
    const mailRes = await _sendAuthCodeMail(email, code, purpose);
    if (mailRes.mode === 'smtp') return res.json({ ok: true, mode: 'smtp', message: '验证码已发送到邮箱，5 分钟内有效', expiresIn: 300 });
    if (mailRes.mode === 'local') return res.json({ ok: true, mode: 'local', devCode: code, message: '本地模式：未配置 SMTP，验证码已直接返回', expiresIn: 300 });
    return res.status(503).json({ error: mailRes.error || '服务端未配置邮件服务，暂时无法发送验证码' });
  });

  // ── 旧版兼容：验证码注册（保留 demo 模式） ──
  app.post('/api/auth/register-with-email', (req, res) => {
    if (!registrationOpen()) return registrationClosedReply(res);
    // 2026-12-22 统一 ID：账号中心启用后，本地自增号段的旁路注册一律关闭，所有新号只能由官网发。
    if (accountHubEnabled()) return res.status(403).json({ error: '账号统一由官网注册分配，请使用 /api/auth/register', code: 'unified_account_required' });
    try {
      const email = String((req.body || {}).email ?? '').trim().toLowerCase();
      const { code, username } = req.body;
      if (!email || !code) return res.status(400).json({ error: '邮箱和验证码必填' });
      const stored = verificationCodes.get(email);
      if (!stored) return res.status(400).json({ error: '请先获取验证码' });
      // 2026-12-30 FIX(验证码用途-B): 老版验证码注册同样只认 purpose='register'
      if (stored.purpose && stored.purpose !== 'register') return res.status(400).json({ error: '验证码用途不匹配，请重新获取' });
      if (Date.now() > stored.expiresAt) {
        verificationCodes.delete(email);
        return res.status(400).json({ error: '验证码已过期，请重新获取' });
      }
      // P0-4 修复: 验证码尝试次数检查
      const attempts = verificationAttempts.get(email);
      if (attempts && Date.now() - attempts.firstAttempt < ATTEMPT_WINDOW) {
        if (attempts.count >= MAX_CODE_ATTEMPTS) {
          return res.status(429).json({ error: '验证码尝试次数过多，请稍后再试' });
        }
        attempts.count++;
      } else {
        verificationAttempts.set(email, { count: 1, firstAttempt: Date.now() });
      }
      if (stored.code !== code) return res.status(400).json({ error: '验证码错误' });
      // 验证成功，清除尝试计数
      verificationAttempts.delete(email);
      verificationCodes.delete(email);
      const localPart = email.split('@')[0].toLowerCase().replace(/[^a-z0-9]+/g, '-');
      const numericId = nextNumericId(); const userId = String(numericId);
      const displayName = username || stored.username || localPart;
      const user: User = db.createUser(userId, displayName);
      const agent = manager.register(userId, `${displayName}的AI`, `${displayName} 的 AI 助手`, 'semi');
      if (defaultModel) {
        manager.update(agent.id, { model: defaultModel, modelSource: 'local' }).catch((e: any) => console.warn('[Auth] 默认模型设置失败:', e?.message || e));
      }
      res.json({ ok: true, user, agent });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // ── 旧版用户名注册（兼容） ──
  // P0-3 修复: 添加 requireAuth，防止无鉴权无限创建用户
  app.post('/api/users/register', requireAuth, (req, res) => {
    // 2026-12-22 统一 ID：账号中心启用后禁止本机自增号段的用户名注册
    if (accountHubEnabled()) return res.status(403).json({ error: '账号统一由官网注册分配', code: 'unified_account_required' });
    const { displayName, username } = req.body;
    const name = username || displayName;
    if (!name) return res.status(400).json({ error: '用户名不能为空' });
    const numericId = nextNumericId(); const id = String(numericId);
    const user: User = db.createUser(id, name);
    res.json({ ok: true, user });
  });

  app.post('/api/agents/register', requireAuth, (req, res) => {
    try {
      const { userId: bodyUserId, displayName, personality, autonomy, model } = req.body;
      if (!displayName) return res.status(400).json({ error: 'userId 和 displayName 必填' });
      // P0-5 修复: 越权防护 — 校验 userId 是否为 JWT 持有者
      // FIX-20261231-AGENT-CREATE-FORBIDDEN: 群成员面板「新建 AI」必报 403「无权为他人创建 agent」。
      //   根因：本地免登录/管理员令牌模式下 jwtAuth 给的是虚拟身份 sub='admin'（sid=admin-auto / admin-token），
      //   而前端提交的 userId 是真实登录 ID（lanMeId，如 user-10003 / 10003）或 clientId（u-xxx），
      //   两者永不相等 → 一律 403。/api/chats、/api/chats/:id/mode、/api/participants 早就用
      //   isLocalAuto「本机主人豁免」口径，只有这条注册路由漏了 → 口径不一致。
      //   修法：① 本地免登录/管理员/平台管理员身份豁免一致性校验（与其他路由同口径）；
      //         ② 真实登录态用 ID 变体比对（user-10003 ↔ 10003），避免前缀差异误判；
      //         ③ 未传 userId 时默认落到调用者自己的身份，前端不必再猜 ID 口径。
      const jwtUser = (req as any).user;
      const jwtUserId = String(jwtUser?.sub || jwtUser?.id || '');
      const jwtNumericId = String(jwtUser?.numeric_id ?? '');
      const jwtSid = String(jwtUser?.sid || '');
      const isLocalOwner = (jwtSid === 'admin-auto' || jwtSid === 'admin-token' || jwtSid === 'platform-admin' || jwtUserId === 'admin');
      const idVariants = (v: string): string[] => {
        const raw = String(v ?? '').trim();
        if (!raw) return [];
        const out = new Set<string>([raw]);
        if (/^user-/i.test(raw)) out.add(raw.slice(5)); else out.add('user-' + raw);
        try { for (const x of userIdVariants(raw)) out.add(String(x)); } catch (_e) {}
        return Array.from(out);
      };
      let userId = String(bodyUserId ?? '').trim();
      if (!userId) userId = jwtUserId || (jwtNumericId && jwtNumericId !== '0' ? jwtNumericId : '');
      if (!userId) return res.status(400).json({ error: 'userId 和 displayName 必填' });
      if (!isLocalOwner) {
        const mine = new Set<string>([...idVariants(jwtUserId), ...idVariants(jwtNumericId)]);
        const theirs = idVariants(userId);
        if (mine.size && !theirs.some((x) => mine.has(x))) {
          return res.status(403).json({ error: '无权为他人创建 agent' });
        }
      }
      // FIX-AGENT-MODEL: 建智能体时允许自选模型（白名单校验）。
      let pickedModel: string | undefined;
      if (model) {
        const all = (aiHub.listModels?.() || []) as { id: string }[];
        if (!all.some((m) => m.id === model)) {
          return res.status(400).json({
            error: `模型不可用: ${model}`,
            availableModels: all.map((m) => m.id),
          });
        }
        pickedModel = model;
      }
      const agent = manager.register(userId, displayName, personality || '你是一个友好的 AI 助手', autonomy || 'semi', pickedModel);
      // 新 agent 补到已有私聊
      try {
        const synced = syncAgentToPrivateChats(userId);
        if (synced > 0) console.log('[Friends] agent synced to', synced, 'private chats');
      } catch {}
      res.json({ ok: true, agent });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });





  // ── F2 修复：撤回好友请求（仅发起者可撤回自己的 pending 请求）──
  app.delete('/api/friends/request/:id', requireAuth, (req, res) => {
    try {
      const requestId = String(req.params.id || '');
      if (!requestId) return res.status(400).json({ error: 'requestId 必填' });
      const jwtUserW = (req as any).user;
      const uidW = String(jwtUserW?.sub || jwtUserW?.id || '');
      const nidW = String(jwtUserW?.numeric_id || '');
      const sidW = String(jwtUserW?.sid || '');
      const isLocalAutoW = sidW === 'admin-auto' || sidW === 'admin-token' || sidW === 'platform-admin' || uidW === 'admin';
      const rowW = getFriendshipById(requestId) as any;
      if (!rowW) return res.status(404).json({ error: '好友请求不存在' });
      if (!isLocalAutoW && String(rowW.from_user_id) !== uidW && String(rowW.from_user_id) !== nidW) {
        return res.status(403).json({ error: '只能撤回自己发起的好友请求' });
      }
      const resultW = withdrawFriendRequest(requestId);
      if (!resultW.ok) return res.status(400).json(resultW);
      res.json({ ok: true });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });













  // ── 工作流编排 API ──
  app.get('/api/workflows', requireAuth, (req, res) => {
    try {
      const stmt = getDB().prepare('SELECT id, name, created_at, updated_at FROM workflows ORDER BY updated_at DESC');
      const rows: any[] = [];
      while (stmt.step()) rows.push(stmt.getAsObject());
      stmt.free();
      res.json({ ok: true, workflows: rows });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.get('/api/workflows/:id', requireAuth, (req, res) => {
    try {
      const stmt = getDB().prepare('SELECT * FROM workflows WHERE id = ?');
      stmt.bind([req.params.id]);
      const row = stmt.step() ? stmt.getAsObject() : null;
      stmt.free();
      if (!row) return res.status(404).json({ error: '工作流不存在' });
      res.json({ ok: true, workflow: { ...row, data: JSON.parse(row.data) } });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/workflows', requireAuth, (req, res) => {
    try {
      const { id, name, data } = req.body || {};
      if (!id || !name || !data) return res.status(400).json({ error: 'id/name/data 必填' });
      const now = Date.now();
      getDB().run('INSERT OR REPLACE INTO workflows (id, name, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        [id, name, JSON.stringify(data), now, now]);
      res.json({ ok: true, id });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.put('/api/workflows/:id', requireAuth, (req, res) => {
    try {
      const { name, data } = req.body || {};
      const now = Date.now();
      if (name || data) {
        // 按字段合并，避免"只传 name 就把 data 写成 NULL / 只传 data 就丢 name"
        const sets: string[] = [];
        const vals: any[] = [];
        if (name) { sets.push('name = ?'); vals.push(name); }
        if (data) { sets.push('data = ?'); vals.push(JSON.stringify(data)); }
        sets.push('updated_at = ?'); vals.push(now);
        vals.push(req.params.id);
        getDB().run(`UPDATE workflows SET ${sets.join(', ')} WHERE id = ?`, vals);
      }
      res.json({ ok: true });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.delete('/api/workflows/:id', requireAuth, (req, res) => {
    try {
      getDB().run('DELETE FROM workflows WHERE id = ?', [req.params.id]);
      res.json({ ok: true });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // 清理协作模式缓存
  app.delete('/api/collab-cache/:chatId', requireAuth, (req, res) => {
    (globalThis as any).__chatModes?.delete(req.params.chatId);
    (globalThis as any).__roundRobinIdx?.delete(req.params.chatId);
    res.json({ ok: true });
  });


  // ── 文件上传 ──
  const uploadsDir = join(dataDir, 'uploads');
  if (!existsSync(uploadsDir)) mkdirSync(uploadsDir, { recursive: true });
  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadsDir),
    filename: (_req, file, cb) => {
      // 安全：只保留安全扩展名，其余一律改为 .bin（防止 html/svg 存储型 XSS）
      const ext = path.extname(file.originalname).toLowerCase();
      const safeExt = /\.(png|jpe?g|gif|webp|bmp|mp3|wav|ogg|m4a|mp4|webm|pdf|txt|md|csv|json)$/i.test(ext) ? ext : '.bin';
      cb(null, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}${safeExt}`);
    }
  });
  const upload = multer({ storage, limits: { fileSize: 10 * 1024 * 1024 } }); // 10MB limit

  app.post('/api/upload', requireAuth, upload.single('file'), (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
      const url = `/uploads/${req.file.filename}`;
      res.json({ ok: true, url, originalName: req.file.originalname, size: req.file.size });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // // Serve static uploads（禁止执行脚本，仅允许安全类型）
// 文本类文件（.md/.txt/.json 等）inline 打开，其余强制下载
const INLINE_EXTS = new Set([
  'md', 'markdown', 'txt', 'json', 'js', 'ts', 'jsx', 'tsx',
  'html', 'htm', 'css', 'xml', 'yaml', 'yml', 'csv', 'log',
  'py', 'java', 'cpp', 'c', 'h', 'cs', 'go', 'rs', 'rb', 'php',
  'sh', 'bat', 'ps1', 'sql', 'ini', 'cfg', 'conf', 'toml',
  'vue', 'svelte', 'dart', 'kt', 'swift', 'scala', 'clj', 'ex', 'exs'
]);
app.use('/uploads', (req: any, res: any, next: any) => {
  // 防止 HTML/JS 等可执行内容被浏览器执行导致 XSS
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // 判断扩展名：文本类 inline，其余 attachment
  const ext = (req.path.split('.').pop() || '').toLowerCase();
  if (!INLINE_EXTS.has(ext)) {
    res.setHeader('Content-Disposition', 'attachment');
  }
  next();
}, express.static(uploadsDir, { index: false }));

  // ── 头像静态文件服务 ──
  const avatarsDir = join(dataDir, 'avatars');
  if (!existsSync(avatarsDir)) mkdirSync(avatarsDir, { recursive: true });
  app.use('/avatars', (req: any, res: any, next: any) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  }, express.static(avatarsDir, { index: false }));
  // ── 视频静态文件服务（ComfyUI 生成结果）──
  const videosDir = join(dataDir, 'videos');
  if (!existsSync(videosDir)) mkdirSync(videosDir, { recursive: true });
  app.use('/videos', (req: any, res: any, next: any) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  }, express.static(videosDir, { index: false }));



  // ── 系统 API ──
  // ── 版本号：构建时间戳（如 v2026.7.5-9.33） ──
  const now = new Date();
  const Y = now.getFullYear();
  const M = now.getMonth() + 1;
  const D = now.getDate();
  const HH = now.getHours();
  const mm = now.getMinutes();
  const APP_VERSION = `v${Y}.${M}.${D}-${HH}.${mm}`;

  // v2.0.7: health 端点已前移至鉴权之前（启动段），此处旧注册移除

  app.get('/api/version', (_req, res) => {
    res.json({ version: APP_VERSION });
  });

  app.get('/api/search/providers', requireAuth, (_req, res) => {
    try {
      res.json({ ok: true, providers: searchManagerInstance.listProviders() });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/usage', requireAuth, (_req, res) => {
    try {
      res.json({ ok: true, stats: UsageTracker.getStats(), recent: UsageTracker.getRecentRecords(50) });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/usage/reset', adminAuth, (_req, res) => {
    try {
      UsageTracker.reset();
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // 模型路由配置持久化：写回 .env（read-modify-write，保留原内容与注释）
  function persistEnvVar(key: string, value: string): void {
    try {
      const envPath = path.join(process.cwd(), '.env');
      let text = '';
      if (existsSync(envPath)) text = readFileSync(envPath, 'utf8');
      const re = new RegExp(`^(${key}\\s*=).*$`, 'm');
      if (re.test(text)) {
        text = text.replace(re, `$1${value}`);
      } else {
        text += `${(text.endsWith('\n') || text === '' ? '' : '\n') + key}=${value}\n`;
      }
      writeFileSync(envPath, text, 'utf8');
    } catch (e: any) {
      console.warn('[Config] 写入 .env 失败:', e.message);
    }
  }

  // ── 模型路由配置 ──
  app.get('/api/model-route', requireAuth, (_req, res) => {
    res.json({
      ok: true,
      toolModel: process.env.TOOL_MODEL || '',
      replyModel: process.env.REPLY_MODEL || '',
      defaultModel: process.env.DEFAULT_MODEL || '',
      enabled: process.env.ROUTE_ENABLED !== 'false' ? 'true' : 'false',
    });
  });

  app.put('/api/model-route', requireAuth, (req, res) => {
    try {
      const { toolModel, replyModel, enabled } = req.body;
      if (toolModel !== undefined) { process.env.TOOL_MODEL = toolModel; persistEnvVar('TOOL_MODEL', toolModel); }
      if (replyModel !== undefined) { process.env.REPLY_MODEL = replyModel; persistEnvVar('REPLY_MODEL', replyModel); }
      if (enabled !== undefined) { process.env.ROUTE_ENABLED = String(enabled); persistEnvVar('ROUTE_ENABLED', String(enabled)); }
      res.json({ ok: true, toolModel: process.env.TOOL_MODEL, replyModel: process.env.REPLY_MODEL, enabled: process.env.ROUTE_ENABLED !== 'false' ? 'true' : 'false' });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/agents/:id/memory', requireAuth, (req, res) => {
    try {
      const agent = db.getAgent(String(req.params.id));
      if (!agent) return res.status(404).json({ error: 'Agent not found' });
      // 20261222: 一并返回手动钉死的永久记忆（pinned_facts）
      let pinned: Record<string, string> = {};
      try {
        const parsed = JSON.parse((agent as any).pinned_facts || '{}') || {};
        // 兼容：老库里可能是 DEFAULT '[]' 留下的空数组或别的非对象值 → 一律当 {}
        pinned = (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
      } catch { pinned = {}; }
      res.json({
        ok: true,
        memory: agent.memory_summary || '',
        personality: agent.personality || '',
        pinnedFacts: pinned,
      });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.put('/api/agents/:id/memory', requireAuth, (req, res) => {
    try {
      const { personality, memory, pinnedFacts } = req.body || {};
      const updates: Record<string, any> = {};
      if (personality) updates.personality = personality;
      if (memory) updates.memory_summary = memory;
      // 20261222: pinnedFacts = 手动钉死的永久记忆（每轮必注、AI 不可改）
      if (pinnedFacts !== undefined) {
        const clean: Record<string, string> = {};
        if (pinnedFacts && typeof pinnedFacts === 'object' && !Array.isArray(pinnedFacts)) {
          for (const [k, v] of Object.entries(pinnedFacts as Record<string, unknown>)) {
            const key = String(k || '').trim().slice(0, 60);
            const val = String(v ?? '').trim().slice(0, 500);
            if (key && val) clean[key] = val;
          }
        }
        updates.pinned_facts = JSON.stringify(clean);
      }
      db.updateAgent(String(req.params.id), updates);
      res.json({ ok: true });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.get('/api/agents', requireAuth, (_req, res) => {
    try { res.json({ ok: true, agents: manager.list() }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.get('/api/chats', requireAuth, (req, res) => {
    try {
      const jwtUserCl = (req as any).user;
      const uidCl = String(jwtUserCl?.sub || jwtUserCl?.id || '');
      const nidCl = String(jwtUserCl?.numeric_id || '');
      const jwtSid = String(jwtUserCl?.sid || '');
      const isLocalAuto = (jwtSid === 'admin-auto' || jwtSid === 'admin-token' || jwtSid === 'platform-admin' || uidCl === 'admin');
      const isAdminCl = (jwtUserCl?.roles || []).includes('admin');
      const allChats = db.listChats();
      // S6 修复：非本地免登录/管理员模式下，会话列表一律按 JWT 身份过滤，忽略客户端 userId（堵 IDOR，fail-closed）
      if (!isLocalAuto && !isAdminCl) {
        const myIds = [uidCl, nidCl].filter(Boolean);
        const userChats = allChats.filter((c: any) => {
          const participants = db.getChatParticipants(c.id);
          return participants.some((p: any) => myIds.includes(String(p.user_id)));
        });
        return res.json({ ok: true, chats: userChats });
      }
      // 本地免登录/管理员：保留单机兜底（可带 userId 过滤，无结果返回全部，避免 F5 左侧栏空白）
      const userId = req.query.userId as string;
      if (userId) {
        const userChats = allChats.filter((c: any) => {
          const participants = db.getChatParticipants(c.id);
          return participants.some((p: any) => p.user_id === userId);
        });
        return res.json({ ok: true, chats: userChats.length ? userChats : allChats });
      }
      res.json({ ok: true, chats: allChats });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.get('/api/models', requireAuth, (_req, res) => {
    try { res.json({ ok: true, models: aiHub.listModels() }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.get('/api/chats/:id/messages', requireAuth, (req, res) => {
    try {
      // P1-2 修复: 校验调用者是否为该会话参与者
      // FIX-20261220-group-chat-alias: 群会话有 -human / -agents 两个子会话，裸 langroup-<gid> 自动展开。
      const chatId = req.params.id as string;
      const jwtUser = (req as any).user;
      // 2026-12-31 FIX（好友聊天 P0）：原来 uid 取「sub || numeric_id」—— sub 有值时
      // 永远拿不到数字 ID，而好友私聊的参与者写的是数字 ID（前端 openChatFriend /
      // same-instance-social.safeChatId），刚加上的好友点进去看消息恒定 403。
      // 统一走 identityCandidates()：「我是谁」= 内部 ID + 数字 ID 全集。
      const uidList = identityCandidates(jwtUser, req.query.clientId);
      const uid = uidList[0] || '';
      const isAdmin = (jwtUser?.roles || []).includes('admin');
      const aliasIds: string[] = [chatId];
      if (/^langroup-/.test(chatId) && !/-(human|agents)$/.test(chatId)) {
        aliasIds.push(`${chatId}-human`, `${chatId}-agents`);
      }
      const isMine = (id: string) => isMemberOf(
        (db.getChatParticipants(id) || []).flatMap((p: any) => [p.user_id, p.agent_id]),
        uidList,
      );
      const mineIds = aliasIds.filter(isMine);
      if (mineIds.length === 0 && !isAdmin) return res.status(403).json({ error: '无权访问此会话消息' });
      // 裸群 ID：合并 -human 与 -agents 的消息（按时间排序、按 id 去重），前端拿到的就是「这个群的全部消息」
      const readIds = mineIds.length ? mineIds : aliasIds.filter((id) => (db.getChatParticipants(id) || []).length > 0);
      if (readIds.length <= 1) {
        const only = readIds[0] || chatId;
        return res.json({ ok: true, chatId: only, messages: db.listMessages(only) });
      }
      const seen = new Set<string>();
      const merged: any[] = [];
      for (const id of readIds) {
        for (const m of (db.listMessages(id) || [])) {
          const key = String((m as any).id || '');
          if (key && seen.has(key)) continue;
          if (key) seen.add(key);
          merged.push(m);
        }
      }
      merged.sort((x: any, y: any) => Number(x.timestamp || 0) - Number(y.timestamp || 0));
      res.json({ ok: true, chatId: readIds[0], chatIds: readIds, messages: merged });
    }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── 消息搜索 API ──
  app.get('/api/search/messages', requireAuth, (req, res) => {
    try {
      const q = String(req.query.q || '').trim();
      if (!q) return res.status(400).json({ error: 'q 参数必填' });
      const chatId = req.query.chatId ? String(req.query.chatId) : undefined;
      const limit = req.query.limit ? parseInt(String(req.query.limit)) : 50;
      const jwtUser = (req as any).user;
      const uid = String(jwtUser?.sub || jwtUser?.id || '');
      const nid = String(jwtUser?.numeric_id || '');
      const jwtSid = String(jwtUser?.sid || '');
      // 与 /api/chats 保持一致：本地免登录 / 管理员可全局搜索
      const isLocalAuto = (jwtSid === 'admin-auto' || jwtSid === 'admin-token' || jwtSid === 'platform-admin' || uid === 'admin');
      const isAdmin = (jwtUser?.roles || []).includes('admin');
      const canSearchAll = isAdmin || isLocalAuto;

      if (chatId) {
        // 指定会话：必须是该会话参与者（或管理员/本地免登录）
        if (!canSearchAll) {
          // 2026-12-31 FIX：与 /api/chats/:id/messages 同一把尺子（候选集交集），
          // 否则好友私聊（参与者=数字 ID）在有 sub 的账号下搜不到自己的消息。
          const participants = db.getChatParticipants(chatId) || [];
          const isParticipant = isMemberOf(
            participants.flatMap((p: any) => [p.user_id, p.agent_id]),
            identityCandidates(jwtUser, req.query.clientId),
          );
          if (!isParticipant) return res.status(403).json({ error: '无权搜索此会话消息' });
        }
        const results = (db as any).searchMessages(q, { chatId, limit });
        return res.json({ ok: true, query: q, count: results.length, results, scope: 'chat' });
      }

      // 2026-12-08 P0 越权修复：未指定 chatId 时，旧实现直接全表搜索且不做任何成员校验
      // → 任意登录用户可搜索到所有人的聊天内容。现在非管理员一律收敛到「我参与的会话」。
      if (!canSearchAll) {
        const myIds = [uid, nid].filter(Boolean);
        const chatIds = (db.listChats() || [])
          .filter((c: any) => (db.getChatParticipants(c.id) || []).some((p: any) => myIds.includes(String(p.user_id))))
          .map((c: any) => String(c.id));
        const results = (db as any).searchMessages(q, { chatIds, limit });
        return res.json({ ok: true, query: q, count: results.length, results, scope: 'mine' });
      }

      const results = (db as any).searchMessages(q, { limit });
      res.json({ ok: true, query: q, count: results.length, results, scope: 'all' });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── 数据导出 / 备份 API ──
  app.get('/api/export/backup', requireAuth, (req, res) => {
    // P1-2 修复: 全量备份仅管理员可用
    const roles = (req as any).user?.roles || [];
    if (!roles.includes('admin')) return res.status(403).json({ error: '仅管理员可导出全量备份' });
    try {
      const data = exportBackup(APP_VERSION);
      const filename = `lingxi-backup-${new Date().toISOString().slice(0, 10)}.json`;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send(JSON.stringify(data, null, 2));
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── 记忆搜索 API（P1-1: 需鉴权 + 强制 agentId/chatId 过滤，防止跨 agent 越权访问）──
  app.get('/api/memory/search', requireAuth, (req, res) => {
    try {
      const q = (req.query.q as string) || '';
      const topK = parseInt(req.query.topK as string) || 5;
      const agentId = (req.query.agentId as string) || '';
      const chatId = (req.query.chatId as string) || '';
      if (!q) return res.status(400).json({ error: 'q 参数必填' });
      if (!agentId && !chatId) return res.status(400).json({ error: 'agentId 或 chatId 至少提供一个' });
      const hits = router.searchMemory(q, topK, { agentId: agentId || undefined, chatId: chatId || undefined });
      res.json({ ok: true, query: q, hits });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── RAG 知识库初始化 ──
  router.initRAG();

  // ── RAG 知识库 API ──
  // 上传/添加文档
  app.post('/api/rag/documents', requireAuth, async (req, res) => {
    try {
      const { title, source, mimeType, content, metadata } = req.body;
      if (!title || !content) return res.status(400).json({ error: 'title 和 content 必填' });
      const doc = {
        id: `rag-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        title,
        source: source || title,
        mimeType: mimeType || 'text/plain',
        content,
        createdAt: Date.now(),
        metadata: metadata || {},
      };
      const chunkCount = await router.addRagDocument(doc);
      res.json({ ok: true, docId: doc.id, chunkCount });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // 列出文档
  app.get('/api/rag/documents', requireAuth, (req, res) => {
    try {
      const docs = router.listRagDocuments();
      res.json({ ok: true, count: docs.length, documents: docs });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // 删除文档
  app.delete('/api/rag/documents/:id', requireAuth, (req, res) => {
    try {
      const removed = router.removeRagDocument(String(req.params.id));
      if (!removed) return res.status(404).json({ error: '文档不存在' });
      res.json({ ok: true });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // 知识库（无 LLM 生成，纯检索）
  app.get('/api/rag/search', requireAuth, async (req, res) => {
    try {
      const q = (req.query.q as string) || '';
      const topK = parseInt(req.query.topK as string) || 5;
      if (!q) return res.status(400).json({ error: 'q 参数必填' });
      const hits = await router.searchRag(q, topK);
      res.json({ ok: true, query: q, hits });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // 用知识库生成问答（RAG 生成）
  app.post('/api/rag/generate', requireAuth, async (req, res) => {
    try {
      const { query, topK, systemPrompt } = req.body;
      if (!query) return res.status(400).json({ error: 'query 必填' });
      const result = await router.ragGenerate(query, { topK, systemPrompt });
      res.json({ ok: true, ...result });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });


  // 扫描工作区文档并自动导入知识库
  app.post('/api/rag/scan-workspace', requireAuth, async (req, res) => {
    try {
      const wsRoot = (globalThis as any).__workspaceRoot || process.cwd();
      const SUPPORTED_EXT = new Set(['.txt', '.md', '.markdown', '.json', '.csv', '.log']);
      const SKIP_DIRS = new Set(['node_modules', '.git', 'data', 'storage', 'uploads', 'dist', 'build', 'coverage', '.next', '.nuxt', 'avatars']);
      const existing = new Set((router.listRagDocuments() || []).map((d: any) => d.title));
      const files: string[] = [];
      const walk = (dir: string) => {
        let entries;
        try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const ent of entries) {
          if (ent.name.startsWith('.')) continue;
          const full = join(dir, ent.name);
          if (ent.isDirectory()) {
            if (!SKIP_DIRS.has(ent.name)) walk(full);
          } else if (ent.isFile()) {
            const ext = path.extname(ent.name).toLowerCase();
            if (SUPPORTED_EXT.has(ext)) files.push(full);
          }
        }
      };
      walk(wsRoot);
      let imported = 0, skipped = 0;
      for (const full of files) {
        try {
          const name = full.split(/[\\/]/).pop() || full;
          if (existing.has(name)) { skipped++; continue; }
          const stat = statSync(full);
          if (stat.size > 2 * 1024 * 1024) { skipped++; continue; }
          const content = readFileSync(full, 'utf8');
          if (!content.trim()) { skipped++; continue; }
          const ext = path.extname(name).toLowerCase();
          const doc = {
            id: `rag-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            title: name,
            source: full,
            mimeType: (ext === '.md' || ext === '.markdown') ? 'text/markdown' : 'text/plain',
            content,
            createdAt: Date.now(),
            metadata: { path: full },
          };
          await router.addRagDocument(doc);
          imported++;
          existing.add(name);
        } catch { skipped++; }
      }
      res.json({ ok: true, imported, skipped });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });
  // ── Agent 更新 API ──
  app.patch('/api/agents/:id', requireAuth, async (req, res) => {
    try {
      const updates = req.body;
      const agent = await manager.update(String(req.params.id), updates);
      res.json({ ok: true, agent });
    } catch (err: any) { res.status(400).json({ error: err.message }); }
  });

  // ── Agent 绑定技能 API ──
  // 删除智能体（前端「Agent 管理」面板 deleteAgentMgmt / batchDeleteDefaultAgents 调用）
  app.delete('/api/agents/:id', requireAuth, (req, res) => {
    try {
      const id = String(req.params.id || '');
      if (!id) return res.status(400).json({ error: '缺少 agent id' });
      const existing = (manager as any).get?.(id);
      if (!existing) return res.status(404).json({ error: '智能体不存在' });
      // 越权防护：非管理员只能删自己的 Agent
      const jwtUser = (req as any).user;
      const jwtSid = String(jwtUser?.sid || '');
      const isLocalAuto = jwtSid === 'admin-auto' || jwtSid === 'admin-token' || jwtSid === 'platform-admin' || jwtUser?.sub === 'admin';
      if (!isLocalAuto && String(existing.userId || '') !== String(jwtUser?.sub || '') && String(existing.userId || '') !== String(jwtUser?.numeric_id || '')) {
        return res.status(403).json({ error: '只能删除自己的智能体' });
      }
      const okDel = deleteAgentRow(id);
      if (!okDel) return res.status(404).json({ error: '智能体不存在' });
      res.json({ ok: true });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/agents/:id/skills', requireAuth, (req, res) => {
    try {
      const { skillIds } = req.body;
      if (!Array.isArray(skillIds)) return res.status(400).json({ error: 'skillIds 必须是数组' });
      toolRegistry.bindSkills(String(req.params.id), skillIds);
      res.json({ ok: true, agentId: String(req.params.id), skills: skillIds });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });
  // 鈹€鈹€ 璁板繂鍙嶆€?API 鈹€鈹€锛堝墠绔?reflectMemory() 璋冪敤锛?
  app.post('/api/agents/:id/reflect', requireAuth, async (req, res) => {
    try {
      const agentId = String(req.params.id);
      const chatId = (req.body && req.body.chatId) ? String(req.body.chatId) : undefined;
      const result = await router.reflectAgent(agentId, chatId);
      res.json(result);
    } catch (err: any) { res.status(500).json({ ok: false, error: err.message }); }
  });


  // ── 工具列表 API ──
  app.get('/api/tools', requireAuth, (_req, res) => {
    try { res.json({ ok: true, tools: toolRegistry.listTools(), skills: toolRegistry.listSkills() }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });


  // ── P2-3: Provider 管理 API ──
  // 模型管理前端调用的别名（/api/ai/* → /api/providers/*）
  app.get('/api/ai/config', requireAuth, (_req, res) => {
    try {
      const seen = new Set<string>();
      const providers: any[] = [];
      for (const hp of (aiHub.listProviders?.() || []) as any[]) {
        seen.add(hp.id);
        providers.push(hp);
      }
      for (const p of providerRegistry.list() as any[]) {
        if (!seen.has(p.id)) {
          seen.add(p.id);
          providers.push({ id: p.id, type: p.type, name: p.name, baseUrl: p.baseUrl, models: p.models, isLocal: p.isLocal, enabled: p.enabled, hasKey: !!(p.apiKey && p.apiKey.length > 8 && !p.apiKey.startsWith('your-')) });
        }
      }
      res.json({ ok: true, defaultModel: process.env.DEFAULT_MODEL || 'deepseek-v4-pro', providers });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.put('/api/ai/config', requireAuth, (req, res) => {
    try {
      const { defaultModel, providers } = req.body || {};
      if (defaultModel) {
        process.env.DEFAULT_MODEL = defaultModel;
        aiHub.setDefaultModel(defaultModel);
        console.log('[Providers] 默认模型已切换为:', defaultModel);
      }
      if (providers && Array.isArray(providers)) {
        for (const p of providers) {
          const existing = providerRegistry.list().find((x: any) => x.id === p.id);
          if (existing) {
            providerRegistry.unregister(existing.id);
          }
          providerRegistry.register({
            id: p.id, name: p.name || p.id, type: p.type || 'openai',
            apiKey: p.apiKey, baseUrl: p.baseUrl,
            models: p.models || [], isLocal: p.isLocal || false,
            enabled: p.enabled !== false,
          });
          try {
            aiHub.addProvider({
              id: p.id, type: p.type || 'openai',
              apiKey: p.apiKey, baseUrl: p.baseUrl,
              models: p.models || [], isLocal: p.isLocal || false,
            });
          } catch { /* 同步失败不影响 */ }
          const existingIdx = (globalThis as any).__aiHub_providers.findIndex((x: any) => x.id === p.id);
          if (existingIdx >= 0) (globalThis as any).__aiHub_providers[existingIdx] = p;
          else (globalThis as any).__aiHub_providers.push(p);
        }
      }
      res.json({ ok: true });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.delete('/api/ai/providers/:id', requireAuth, (req, res) => {
    try {
      providerRegistry.unregister(String(req.params.id));
      aiHub.removeProvider(String(req.params.id));
      res.json({ ok: true });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.get('/api/providers', requireAuth, (_req, res) => {
    try {
      const seen = new Set<string>();
      const providers: any[] = [];
      const allModels: any[] = [];
      
      // 1. AIHub 优先（启动时从 .env 加载的，URL 正确）
      for (const hp of (aiHub.listProviders?.() || []) as any[]) {
        seen.add(hp.id);
        providers.push(hp);
        for (const m of hp.models || []) {
          allModels.push({ id: m, provider: hp.id, isLocal: hp.isLocal });
        }
      }
      
      // 2. ProviderRegistry 补充（用户通过设置 UI 添加的）
      for (const p of providerRegistry.list() as any[]) {
        if (!seen.has(p.id)) {
          seen.add(p.id);
          providers.push({ id: p.id, type: p.type, name: p.name, baseUrl: p.baseUrl, models: p.models, isLocal: p.isLocal, enabled: p.enabled, hasKey: !!(p.apiKey && p.apiKey.length > 8 && !p.apiKey.startsWith('your-')) });
          for (const m of p.models || []) {
            if (!allModels.some(x => x.id === m)) {
              allModels.push({ id: m, provider: p.id, isLocal: p.isLocal });
            }
          }
        }
      }
      
      res.json({ ok: true, providers, models: allModels, defaultModel: process.env.DEFAULT_MODEL || aiHub.getDefaultModel() || '' });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── 多AI交互：不依赖群聊/Agent，直接选模型+模式进行多模型对话 ──
  app.post('/api/multi-ai', requireAuth, async (req, res) => {
    try {
      const { mode, models, message, history } = req.body || {};
      if (!message || !Array.isArray(models) || models.length === 0) {
        return res.status(400).json({ error: 'message 和 models 必填' });
      }
      if (models.length > 6) { return res.status(400).json({ error: '最多选择6个模型' }); }
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();
      const send = (event: string, data: any) => { res.write(`event: ${event}\n`); res.write(`data: ${JSON.stringify(data)}\n\n`); };
      const buildMessages = (_m: string, sys: string, extra: any[] = []) => {
        const msgs: any[] = [{ role: 'system', content: sys }];
        for (const h of (history || []).slice(-10)) msgs.push({ role: h.role || 'user', content: h.content });
        for (const h of extra) msgs.push({ role: h.role || 'user', content: h.content });
        msgs.push({ role: 'user', content: message });
        return msgs;
      };
      const callModel = async (modelId: string, sys: string, extra: any[] = []): Promise<string> => {
        const cr = aiHub.getClient(modelId);
        if (!cr) throw new Error(`找不到模型: ${modelId}`);
        const msgs = buildMessages(modelId, sys, extra);
        let full = '';
        // 获取通用助手的工具列表
        const tools = toolRegistry ? toolRegistry.listToolsForSkills(['general-assistant']).map((t: any) => ({
          type: 'function',
          function: { name: t.name, description: t.description, parameters: { type: 'object', properties: t.parameters.properties || {}, required: t.parameters.required || [] } }
        })) : undefined;
        try {
          const stream = await cr.client.chat.completions.create({ model: cr.resolvedModel, messages: msgs, stream: true, temperature: (kimiNeedsTemp1(cr.resolvedModel) ? 1 : 0.7), tools: tools as any });
          for await (const chunk of stream as any) {
            const d = chunk.choices?.[0]?.delta?.content;
            if (d) { full += d; send('chunk', { model: modelId, text: d }); }
            // 处理工具调用
            const toolCalls = chunk.choices?.[0]?.delta?.tool_calls;
            if (toolCalls && toolRegistry) {
              for (const tc of toolCalls) {
                if (tc.function?.name && tc.function?.arguments) {
                  try {
                    const args = JSON.parse(tc.function.arguments || '{}');
                    const result = await toolRegistry.execute({ id: tc.id || 'multi-ai-tool', name: tc.function.name, arguments: args });
                    send('tool', { model: modelId, tool: tc.function.name, result: JSON.stringify(result).slice(0, 200) });
                    msgs.push({ role: 'assistant', tool_calls: [tc] });
                    msgs.push({ role: 'tool', tool_call_id: tc.id || 'multi-ai-tool', content: JSON.stringify(result).slice(0, 4000) });
                  } catch(e: any) { send('tool', { model: modelId, tool: tc.function.name, error: e.message }); }
                }
              }
            }
          }
        } catch {
          const resp = await cr.client.chat.completions.create({ model: cr.resolvedModel, messages: msgs, temperature: (kimiNeedsTemp1(cr.resolvedModel) ? 1 : 0.7), tools: tools as any });
          full = resp.choices?.[0]?.message?.content || '';
          // 非流式也处理工具调用
          const respToolCalls = resp.choices?.[0]?.message?.tool_calls;
          if (respToolCalls && toolRegistry) {
            for (const tc of respToolCalls) {
              try {
                const args = JSON.parse(tc.function.arguments || '{}');
                const result = await toolRegistry.execute({ id: tc.id || 'multi-ai-tool', name: tc.function.name, arguments: args });
                send('tool', { model: modelId, tool: tc.function.name, result: JSON.stringify(result).slice(0, 200) });
                msgs.push({ role: 'assistant', tool_calls: [tc] });
                msgs.push({ role: 'tool', tool_call_id: tc.id || 'multi-ai-tool', content: JSON.stringify(result).slice(0, 4000) });
              } catch(e2: any) { send('tool', { model: modelId, tool: tc.function.name, error: e2.message }); }
            }
            // 如果有工具调用，再请求一次让模型基于工具结果回复
            if (respToolCalls.length > 0) {
              const resp2 = await cr.client.chat.completions.create({ model: cr.resolvedModel, messages: msgs, temperature: (kimiNeedsTemp1(cr.resolvedModel) ? 1 : 0.7) });
              full = resp2.choices?.[0]?.message?.content || full;
              send('chunk', { model: modelId, text: full });
            }
          }
          if (!full) { full = resp.choices?.[0]?.message?.content || ''; send('chunk', { model: modelId, text: full }); }
        }
        send('done', { model: modelId, full });
        return full;
      };
      const requestedMode = mode || 'free';
      let mt = requestedMode;
      // auto 模式：按话题特征 + 模型数量挑一个具体模式（与群聊 pickChatMode 同一套规则）
      if (requestedMode === 'auto') {
        const picked = pickChatMode(String(message || ''), models.length);
        mt = picked.mode;
        send('start', { mode: mt, requestedMode: 'auto', reason: picked.reason });
      }
      if (mt === 'free' || mt === 'brainstorm') {
        const p = mt === 'brainstorm' ? '你是一个创意顾问。请针对用户的问题提出你的独特想法和建议，要具体、有创意。' : '你是一个有用的AI助手。请回答用户的问题。';
        await Promise.all(models.map(m => callModel(m, p).catch(e => { send('error', { model: m, error: e.message }); return ''; })));
      } else if (mt === 'debate') {
        const replies: any[] = [];
        for (let i = 0; i < models.length; i++) {
          const pos = i === 0 ? '正方（支持）' : i === 1 ? '反方（反对）' : `第${i+1}方观点`;
          const dh = replies.map((r, j) => ({ role: 'assistant', content: `[${models[j]} 的发言]: ${r}` }));
          send('start', { model: models[i], position: pos });
          replies.push(await callModel(models[i], `你正在参加一场辩论。你的立场是${pos}。请针对用户的议题发表你的观点和论据。${dh.length > 0 ? '以下是其他参与者的发言，请回应他们的观点：' : ''}`, dh).catch(e => { send('error', { model: models[i], error: e.message }); return ''; }));
        }
      } else if (mt === 'roundtable') {
        const replies: any[] = [];
        for (let i = 0; i < models.length; i++) {
          const rh = replies.map((r, j) => ({ role: 'assistant', content: `[${models[j]} 的发言]: ${r}` }));
          send('start', { model: models[i], round: i + 1 });
          replies.push(await callModel(models[i], `你正在参加一个圆桌讨论。请就用户提出的话题分享你的专业见解。${rh.length > 0 ? '请参考其他参与者的发言并补充你的观点：' : ''}`, rh).catch(e => { send('error', { model: models[i], error: e.message }); return ''; }));
        }
      } else if (mt === 'chain') {
        let acc = '';
        for (let i = 0; i < models.length; i++) {
          const ch = i > 0 ? [{ role: 'assistant', content: `[上一个模型(${models[i-1]})的分析]: ${acc}` }] : [];
          send('start', { model: models[i], step: i + 1 });
          acc = await callModel(models[i], i === 0 ? '你是一个分析专家。请分析用户的问题并给出你的初步判断。' : '你是一个续写专家。上一个模型已经给出了分析，请在此基础上深入分析并给出你的结论。', ch).catch(e => { send('error', { model: models[i], error: e.message }); return ''; });
        }
      } else if (mt === 'vote') {
        const props: any[] = [];
        for (let i = 0; i < models.length; i++) {
          send('start', { model: models[i], phase: 'proposal' });
          props.push({ model: models[i], content: await callModel(models[i], '你是一个决策顾问。请针对用户的问题给出你的方案和建议。').catch(e => { send('error', { model: models[i], error: e.message }); return ''; }) });
        }
        for (let i = 0; i < models.length; i++) {
          const pt = props.map(p => `[${p.model}的方案]: ${p.content.slice(0, 500)}...`).join('\n\n');
          send('start', { model: models[i], phase: 'vote' });
          await callModel(models[i], `你是一个评委。以下是多个方案，请评价并投票选出最佳方案，说明理由。\n\n${pt}`).catch(e => { send('error', { model: models[i], error: e.message }); });
        }
      } else { return res.status(400).json({ error: `不支持的模式: ${mt}` }); }
      send('complete', { mode: mt, models });
      res.end();
    } catch (err: any) {
      console.error('[MultiAI] error:', err);
      if (!res.headersSent) res.status(500).json({ error: err.message });
      else { res.write(`event: error\ndata: ${JSON.stringify({ error: err.message })}\n\n`); res.end(); }
    }
  });

  app.post('/api/providers', requireAuth, (req, res) => {
    try {
      // 补全 id 和 baseUrl（前端可能没传）
      const DEFAULT_BASE_URLS: Record<string, string> = {
        deepseek: 'https://api.deepseek.com/v1',
        openai: 'https://api.openai.com/v1',
        anthropic: 'https://api.anthropic.com/v1',
        google: 'https://generativelanguage.googleapis.com/v1beta/openai',
        minimax: 'https://api.minimax.io/v1',
        moonshot: 'https://api.moonshot.cn/v1',
        zhipu: 'https://open.bigmodel.cn/api/paas/v4',
        qwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        stepfun: 'https://api.stepfun.com/v1',
        siliconflow: 'https://api.siliconflow.cn/v1',
        groq: 'https://api.groq.com/openai/v1',
        openrouter: 'https://openrouter.ai/api/v1',
        nvidia: 'https://integrate.api.nvidia.com/v1',
        ollama: 'http://localhost:11434/v1',
        'llama-cpp': 'http://localhost:8080/v1',
        vllm: 'http://localhost:8000/v1',
        'lm-studio': 'http://localhost:1234/v1',
        tgi: 'http://localhost:8080/v1',
        'text-gen-webui': 'http://localhost:5000/v1',
        baidu: 'https://qianfan.baidubce.com/v2',
        yi: 'https://api.lingyiwanwu.com/v1',
        baichuan: 'https://api.baichuan-ai.com/v1',
        iflytek: 'https://spark-api-open.xf-yun.com/v1',
        volcengine: 'https://ark.cn-beijing.volces.com/api/v3',
        tencent: 'https://api.hunyuan.cloud.tencent.com/v1',
        mistral: 'https://api.mistral.ai/v1',
        together: 'https://api.together.xyz/v1',
        fireworks: 'https://api.fireworks.ai/inference/v1',
        perplexity: 'https://api.perplexity.ai',
        xai: 'https://api.x.ai/v1',
      };
      const body = {
        ...req.body,
        id: req.body.id || `${req.body.type}-${Date.now().toString(36)}`,
        baseUrl: req.body.baseUrl || DEFAULT_BASE_URLS[req.body.type] || '',
      };

      // v1.9.6: 只按 ID 精确匹配同 provider，不再按 type 误杀（避免 local-ollama 覆盖 ollama-cloud）
      const existing = providerRegistry.list().find((p: any) => p.id === body.id);
      if (existing) {
        providerRegistry.unregister(existing.id);
        aiHub.removeProvider(existing.id);  // ← 同步删除 AIHub 旧 provider
      }
      providerRegistry.register(body);
      // FIX-DELETE-PERSIST(2026-12-18): 用户手动加回来的模型要解除「已删除」标记，
      // 否则下次自动发现仍然当它被删过。
      try {
        for (const m of ((body as any).models || [])) aiHub.unmarkModelUserDeleted?.((body as any).id, String(m));
      } catch {}
      // 同步到 AI Hub
      try {
        aiHub.addProvider({
          id: body.id, type: body.type || 'custom',
          apiKey: body.apiKey || "", baseUrl: body.baseUrl,
          models: body.models || [], isLocal: body.isLocal || false,
        });
      } catch(e) { console.warn('[Providers] AIHub 同步失败:', (e as Error).message); /* 同步失败不影响注册 */ }
      // 自动切换所有 Agent 到新 Provider 的第一个模型
      if (req.body.models && req.body.models.length > 0) {
        try {
          const newModel = req.body.models[0];
          const agents = db.listAgents();
          for (const agent of agents) {
            manager.update((agent as any).id || (agent as any).agent_id, { model: newModel }).catch((e: any) => console.warn('[Providers] Agent 模型切换失败:', e?.message || e));
          }
          console.log(`[Providers] ${agents.length} 个 Agent 已切换到模型: ${newModel}`);
        } catch { /* 切换失败不影响 */ }
      }
      res.json({ ok: true, id: req.body.id });
    } catch (err: any) { res.status(400).json({ error: err.message }); }
  });

  // ── 20261222 新增：Provider 连通性测试（"这个模型通不通"）──
  //   旧代码只有 /api/custom-providers/test（只能测自定义 provider 的 /models 列表），
  //   且前端从没调用过；用户说的"模型 api 测试功能"其实就是缺这一块。
  //   POST /api/providers/:id/test  → 拿到该 provider 的 key，发一次最小 chat，返回 ok/延迟/错误。
  app.post('/api/providers/:id/test', requireAuth, async (req, res) => {
    try {
      const id = String(req.params.id);
      const entry: any = (providerRegistry.list() as any[]).find((p: any) => p.id === id);
      if (!entry) return res.status(404).json({ ok: false, error: 'provider 不存在' });
      const model = String((req.body || {}).model || (entry.models && entry.models[0]) || '');
      if (!model) return res.status(400).json({ ok: false, error: '该 provider 没有可测的模型' });
      const baseUrl = String(entry.baseUrl || '').replace(/\/+$/, '');
      if (!baseUrl) return res.status(400).json({ ok: false, error: '缺少 baseUrl' });
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (entry.apiKey && entry.apiKey !== 'dummy') headers['Authorization'] = `Bearer ${entry.apiKey}`;
      const t0 = Date.now();
      // 最小请求：只发 1 个 token 的 "hi"，避免烧额度
      const r = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST', headers,
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, stream: false }),
        signal: AbortSignal.timeout(20000),
      });
      const latency = Date.now() - t0;
      const text = await r.text().catch(() => '');
      if (r.ok) {
        // 兼容：能拿到 choices 才算真通（有的代理对奇形模型回 200 但空体）
        let hasChoices = false;
        try { const j = JSON.parse(text); hasChoices = !!(j.choices && j.choices.length); } catch {}
        return res.json({ ok: true, model, latency, status: r.status, hasChoices, sample: hasChoices ? String((JSON.parse(text).choices[0]?.message?.content) || '').slice(0, 60) : '' });
      }
      // 失败：把上游 error 摘要回传（脱敏：不带头里的 key）
      let errMsg = `HTTP ${r.status}`;
      try { const j = JSON.parse(text); errMsg += `: ${String((j.error && (j.error.message || j.error)) || text.slice(0, 200))}`; } catch { errMsg += `: ${text.slice(0, 200)}`; }
      return res.json({ ok: false, model, latency, status: r.status, error: errMsg });
    } catch (err: any) {
      return res.json({ ok: false, error: (err && err.message) || String(err) });
    }
  });

  app.delete('/api/providers/:id', requireAuth, (req, res) => {
    try {
      providerRegistry.unregister(String(req.params.id));
      aiHub.removeProvider(String(req.params.id));
      res.json({ ok: true });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // PUT: 更新 Provider（主要用于前端修改 API Key）
  app.put('/api/providers/:id', requireAuth, (req, res) => {
    try {
      const id = String(req.params.id);
      const existing = providerRegistry.get(id);
      if (!existing) return res.status(404).json({ error: 'Provider 不存在' });
      const { apiKey, name, baseUrl, models } = req.body || {};
      // 构造更新后的配置
      const updated = {
        id: existing.id,
        type: existing.type,
        name: name || existing.name,
        apiKey: apiKey !== undefined ? apiKey : existing.apiKey,
        baseUrl: baseUrl || existing.baseUrl,
        models: models || existing.models,
        isLocal: existing.isLocal,
        enabled: existing.enabled,
      };
      // FIX-DELETE-PERSIST(2026-12-18): 用户在设置里保存模型列表 → 明确在列表里的模型解除删除标记
      try {
        for (const m of (updated.models || [])) aiHub.unmarkModelUserDeleted?.(id, String(m));
      } catch {}
      // 先删后加（replace 语义）
      providerRegistry.unregister(id);
      aiHub.removeProvider(id);
      providerRegistry.register(updated);
      try {
        aiHub.addProvider({
          id: updated.id, type: updated.type as any,
          apiKey: updated.apiKey || '', baseUrl: updated.baseUrl,
          models: updated.models, isLocal: updated.isLocal,
        } as any);
      } catch(e) { console.warn('[Providers] AIHub 同步失败:', (e as Error).message); }
      console.log(`[Providers] 已更新: ${id}`);
      res.json({ ok: true, id });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // PUT: set default model
  app.put('/api/providers/default', requireAuth, (req, res) => {
    try {
      const { model } = req.body;
      if (!model) return res.status(400).json({ error: 'model 必填' });
      process.env.DEFAULT_MODEL = model;
      aiHub.setDefaultModel(model);
      console.log('[Providers] 默认模型已切换为:', model);
      res.json({ ok: true, defaultModel: model });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // DELETE: 移除 Provider 下的单个模型
  app.delete('/api/providers/:id/models/:model', requireAuth, (req, res) => {
    try {
      const providerId = String(req.params.id);
      const modelName = String(req.params.model);
      const ok = providerRegistry.removeModel(providerId, modelName);
      if (!ok) return res.status(404).json({ error: '模型不存在' });
      // FIX-DELETE-PERSIST(2026-12-18): 旧实现只从 providers.json 删掉，没留任何记录，
      // 于是每次自动发现（index.ts 的 ProviderSync）/ 重启后又把模型灌回来 —— 用户视角就是
      // 「我删掉的模型又出现了」。这里落一份删除清单，同步逻辑会跳过它。
      try { aiHub.markModelUserDeleted?.(providerId, decodeURIComponent(modelName)); } catch (e: any) { console.warn('[Providers] 记录删除失败:', e?.message); }
      // 同步 AIHub
      try { aiHub.removeProvider(providerId); const p = providerRegistry.get(providerId); if (p) aiHub.addProvider({ id: p.id, type: p.type as any, apiKey: p.apiKey || '', baseUrl: p.baseUrl, models: p.models, isLocal: p.isLocal } as any); } catch {}
      console.log(`[Providers] 已移除模型: ${providerId}/${modelName}`);
      res.json({ ok: true, removed: modelName });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── P2-1: MCP 管理 API ──
  app.get('/api/mcp/servers', requireAuth, (_req, res) => {
    try { res.json({ ok: true, servers: mcpManager.listServers(), tools: mcpManager.getAllToolDefinitions() }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/mcp/servers', requireAuth, async (req, res) => {
    try {
      const config = req.body;
      const client = await mcpManager.addServer(config);
      // 把 MCP 工具桥接到 ToolRegistry
      for (const tool of client.getTools()) {
        const bridgedDef: any = {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
        };
        try {
          toolRegistry.registerTool(bridgedDef, (args: any) => mcpManager.callTool(tool.name, args));
        } catch { /* skip duplicate */ }
      }
      res.json({ ok: true, serverId: config.id, toolCount: client.getTools().length });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.delete('/api/mcp/servers/:id', requireAuth, async (req, res) => {
    try {
      await mcpManager.removeServer(String(req.params.id));
      res.json({ ok: true });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── P2-4: 插件管理 API ──
  app.get('/api/plugins', requireAuth, (_req, res) => {
    try { res.json({ ok: true, plugins: pluginManager.listPlugins() }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/plugins/:id/enable', requireAuth, (req, res) => {
    try { pluginManager.setEnabled(String(req.params.id), true); res.json({ ok: true }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/plugins/:id/disable', requireAuth, (req, res) => {
    try { pluginManager.setEnabled(String(req.params.id), false); res.json({ ok: true }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/plugins/reload', requireAuth, async (_req, res) => {
    try {
      const result = await pluginManager.loadAll();
      res.json({ ok: true, ...result });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── P2-2: 浏览器状态 API ──
  app.get('/api/browser/status', requireAuth, (_req, res) => {
    try { res.json({ ok: true, available: browserManager.isAvailable() }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── Webhook 路由（管理端需登录，触发端靠 token + IP 白名单鉴权）──
  registerWebhookRoutes(app, webhookScheduler, requireAuth);

  // ────────────────────────────────────────
  // P1 REST API
  // ────────────────────────────────────────

  // ── P1-1: Cron 定时任务 API ──
  app.get('/api/cron', requireAuth, (_req, res) => {
    try { res.json({ ok: true, jobs: cronScheduler.listJobs() }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // v1.7 Standing Orders — 常驻定时任务，结果自动发到聊天
  app.post('/api/standing-orders', requireAuth, (req, res) => {
    try {
      const { name, cron, prompt, chatId, timezone } = req.body || {};
      if (!name || !cron || !prompt) return res.status(400).json({ error: 'name/cron/prompt 必填' });
      // P1-4 修复：先校验 cron 表达式与时区
      validateSchedule({ kind: 'cron', expr: cron, tz: timezone || 'Asia/Shanghai' });
      const jobId = `so-${Date.now().toString(36)}`;
      cronScheduler.addJob({
        id: jobId,
        name: `SO: ${name}`,
        enabled: true,
        schedule: { kind: 'cron', expr: cron, tz: timezone || 'Asia/Shanghai' },
        payload: { kind: 'standingOrder', prompt, chatId: chatId || '', text: prompt },
        runCount: 0,
        createdAt: Date.now(),
      });
      res.json({ ok: true, id: jobId });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.get('/api/standing-orders', requireAuth, (_req, res) => {
    try {
      const jobs = cronScheduler.listJobs().filter((j: any) => j.id?.startsWith('so-'));
      res.json({ ok: true, jobs });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.delete('/api/standing-orders/:id', requireAuth, (req, res) => {
    try { cronScheduler.removeJob(String(req.params.id)); res.json({ ok: true }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/cron', requireAuth, (req, res) => {
    try {
      const { name, schedule, payload, enabled } = req.body;
      if (!name || !schedule || !payload) return res.status(400).json({ error: 'name/schedule/payload 必填' });
      // P1-4 修复：先校验表达式/时区/调度参数，非法直接 400，绝不落盘
      validateSchedule(schedule);
      const job = createCronJob({ name, schedule, payload, enabled: enabled ?? true });
      cronScheduler.addJob(job);
      res.json({ ok: true, job });
    } catch (err: any) { res.status(400).json({ error: err.message }); }
  });

  app.delete('/api/cron/:id', requireAuth, (req, res) => {
    try {
      const ok = cronScheduler.removeJob(String(req.params.id));
      res.json({ ok });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/cron/:id/run', requireAuth, async (req, res) => {
    try {
      const ok = await cronScheduler.runNow(String(req.params.id));
      res.json({ ok });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.patch('/api/cron/:id', requireAuth, (req, res) => {
    try {
      const { enabled } = req.body;
      if (enabled !== undefined) cronScheduler.setEnabled(String(req.params.id), enabled);
      res.json({ ok: true });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── v1.8.4: 目标系统 (GoalTracker) ──
  // project 参数缺省为 'default'（单项目场景），支持 ?project= 查询多项目
  app.get('/api/goals', requireAuth, (_req, res) => {
    try {
      const project = String(_req.query.project || 'default');
      const goals = GoalTracker.list(project);
      const done = goals.filter(g => g.status === 'done').length;
      res.json({ ok: true, project, goals, progress: { total: goals.length, done } });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.get('/api/goals/summary', requireAuth, (_req, res) => {
    try {
      const project = String(_req.query.project || 'default');
      res.json({ ok: true, summary: GoalTracker.getProgressSummary(project) });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/goals', requireAuth, (req, res) => {
    try {
      const { title, acceptanceCriteria, parentId, project } = req.body || {};
      if (!title || !String(title).trim()) return res.status(400).json({ error: 'title 必填' });
      const goal = GoalTracker.create(String(project || 'default'), String(title).trim(), acceptanceCriteria, parentId);
      res.json({ ok: true, goal });
    } catch (err: any) { res.status(400).json({ error: err.message }); }
  });

  app.patch('/api/goals/:id', requireAuth, (req, res) => {
    try {
      const id = String(req.params.id);
      const { status } = req.body || {};
      const goal = GoalTracker.get(id);
      if (!goal) return res.status(404).json({ error: '目标不存在' });
      if (status === 'done') GoalTracker.markDone(id);
      else if (status === 'in_progress') GoalTracker.markInProgress(id);
      else if (status === 'cancelled') GoalTracker.cancel(id);
      else if (status === 'pending') { getDB().run(`UPDATE project_goals SET status = 'pending', done_at = NULL WHERE id = ?`, [id]); }
      else return res.status(400).json({ error: 'status 必须是 pending/in_progress/done/cancelled' });
      res.json({ ok: true, goal: GoalTracker.get(id) });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.delete('/api/goals/:id', requireAuth, (req, res) => {
    try {
      const id = String(req.params.id);
      if (!GoalTracker.get(id)) return res.status(404).json({ error: '目标不存在' });
      // 2026-12-21 追平项 4：删除目标前先停掉执行引擎（否则后台监督循环还在跑，对着已删目标空转）
      try { if (GoalExecutor.isRunning(id)) GoalExecutor.stop(id); } catch { /* ignore */ }
      try { TaskStore.remove(id); } catch { /* ignore */ }
      try { ContextRoller.clear(id); } catch { /* ignore */ }
      GoalTracker.remove(id);
      res.json({ ok: true });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── 2026-12-21 追平项 4：GoalExecutor v2 闭环自治执行引擎 API ──
  // 之前 goal-executor.ts 零引用（NOT-WIRED），设计文档里的「几十小时长任务 / 断点续传 /
  // 验收裁判 / 看门狗」全是纸面的。这几个端点是它的正式入口。
  app.get('/api/goals/:id/exec', requireAuth, (req, res) => {
    try {
      const id = String(req.params.id);
      if (!GoalTracker.get(id)) return res.status(404).json({ error: '目标不存在' });
      const status = GoalExecutor.getStatus(id);
      const checkpoint = TaskStore.load(id);
      res.json({ ok: true, status, checkpoint, watchdog: Watchdog.snapshot().filter(h => h.goalId === id) });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/goals/:id/exec', requireAuth, (req, res) => {
    try {
      const id = String(req.params.id);
      const goal = GoalTracker.get(id);
      if (!goal) return res.status(404).json({ error: '目标不存在' });
      ensureGoalExecutorInited();
      const forceComplete = req.body?.forceComplete === true || GoalExecutor.isForceCompleteMode();
      // 绑定会话：projectId 若是 'default' 之类，交给 GoalExecutor 自己解析（回退最近会话）
      try {
        if (!TaskStore.load(id)) TaskStore.create(id, goal.title, [], { forceComplete });
      } catch { /* ignore */ }
      const started = GoalExecutor.start(goal, 0, forceComplete);
      res.json({ ok: started, started, status: GoalExecutor.getStatus(id) });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/goals/:id/stop', requireAuth, (req, res) => {
    try {
      const id = String(req.params.id);
      const stopped = GoalExecutor.stop(id);
      res.json({ ok: stopped, stopped, status: GoalExecutor.getStatus(id) });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/goals/resume-all', requireAuth, (_req, res) => {
    try {
      ensureGoalExecutorInited();
      GoalExecutor.resumeAll();
      res.json({ ok: true });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── 模块化路由挂载（目标追踪/评分卡、个人资料、杂项）──
  // v2.0.9: 仅对子路由实际路径执行 requireAuth，避免 app.use('/api', requireAuth, ...) 对所有 /api 请求先鉴权，
  // 导致无效 token 拦截到免鉴权路由（如 /api/lan/search）
  const authIfMatch = (pattern: RegExp) => (req: any, res: any, next: any) =>
    pattern.test(req.path) ? requireAuth(req, res, next) : next();
  app.use('/api', authIfMatch(/^\/(goals|outcomes)(\/|$)/), createGoalOutcomeRoutes({ outcomeTracker, db, broadcast, router } as any));
  app.use('/api', authIfMatch(/^\/evaluations(\/|$)/), createEvaluationRoutes({ router, db } as any));  // AGI: 评测体系
  // ── 灵犀 MVP 闭环（任务/报价/合同/交付/争议/结算/通知/审计/智能体预算）──
  // ── 好友/会话路由（含 PATCH /api/chats/:id/name 会话重命名）──
  // v2.0.25: 此前该模块仅被测试引用，主入口从未注册 → 生产环境改名端点 404
  // 本机用户列表（含数字 ID 与各自灵犀引擎），供灯塔广播与社交层共用
  function getLocalLanUsers(): LanUser[] {
    const agentByUser = new Map<string, string>();
    for (const a of manager.list()) {
      const owner = a.userId;
      if (owner && !agentByUser.has(owner)) agentByUser.set(owner, a.id);
    }
    return db.listUsers()
      .filter((u: UserListRow) => u.numeric_id)
      .map((u: UserListRow) => ({
        id: u.id,
        numericId: u.numeric_id,
        displayName: u.display_name || u.username || u.id,
        agentId: agentByUser.get(u.id),
      }));
  }

  const lanSocial = new LanSocialHub({ router, manager, broadcast, getLocalUsers: getLocalLanUsers });

  registerFriendsChatsRoutes(app, { db, requireAuth, broadcast, getLanSocial: () => lanSocial } as any);

  // AI 使用权授权（加好友默认无授权，需主人同意；FEATURE_AGENT_GRANTS=off 可回滚）
  ensureAgentGrantsSchema();
  migrateLegacyAgentParticipants();
  registerAgentGrantsRoutes(app, { requireAuth, broadcast, sendToUser });
  // v1.2: 授权到期前 1 天提醒借用人与主人（每 30 分钟扫一次，重启即扫）
  startGrantReminders(30 * 60 * 1000);

  // ── AGI 能力（辩论/思考树/世界模型/人格）──
  app.use('/api', authIfMatch(/^\/agi(\/|$)/), createAgiRoutes({ router, manager } as any));

  // ── 个人资料 API（GET/PUT /api/profile、头像上传）──
  app.use('/api', authIfMatch(/^\/profile(\/|$)/), createProfileRoutes({ db, dataDir } as any));

  // ── 杂项 API（时间/标签/联邦通信/Mesh/工作区模式）──
  app.use('/api', createMiscRoutes({ db, manager, router, broadcast, dataDir } as any));

  // ── 上传管理 API ──
  app.use('/api', authIfMatch(/^\/upload(\/|$)/), createUploadRoutes({ db, dataDir } as any));

  // ── GoalTracker.onGoalStarted: 任务监控/AI自动执行 ──
  // 2026-12-21 追平项 4：从 v1「单次注入 prompt」升级为 v2「闭环自治执行引擎」。
  //   v1 旧实现：拼一段 prompt 注入会话 → processUserMessage 调一次 generateReply 就结束，
  //   无监督循环 / 无验收裁判 / 无断点续传 / 无看门狗。
  //   v2 新实现：GoalExecutor（Supervisor + Executor + Verifier）+ ContextRoller + TaskStore + Watchdog。
  //   默认开关：GOAL_EXECUTOR_V2=1 才走 v2（可回滚）；未设置时保留 v1 行为不破坏现有用户。
  //   但 GoalExecutor.init 始终注入依赖 —— 这样 /api/goals/:id/exec 手动启动也能用。
  let _goalExecutorInited = false;
  const ensureGoalExecutorInited = (): void => {
    if (_goalExecutorInited) return;
    _goalExecutorInited = true;
    GoalExecutor.init(router, broadcast);
    // 看门狗：心跳超时（默认 5 分钟无心跳）判定卡死 → 从 checkpoint 断点续跑
    Watchdog.init((goalId: string) => {
      console.warn(`[GoalExecutor] Watchdog 判定目标 ${goalId} 卡死，尝试断点续跑`);
      const cp = TaskStore.load(goalId);
      const goal = GoalTracker.get(goalId);
      if (!goal) { console.warn(`[GoalExecutor] 目标 ${goalId} 已不存在，跳过续跑`); return; }
      const resumeRound = Math.max(0, (cp?.round || 1) - 1);
      try { GoalExecutor.start(goal, resumeRound, cp?.forceComplete); } catch (e: any) {
        console.error(`[GoalExecutor] Watchdog 续跑失败:`, e?.message || e);
      }
    });
    Watchdog.start();
    console.log('[GoalExecutor] v2 闭环自治执行引擎已注册（GoalExecutor + Watchdog + TaskStore + ContextRoller）');
  };
  ensureGoalExecutorInited();

  GoalTracker.onGoalStarted = (goal: ProjectGoal) => {
    // 从 projectId 提取 chatId（格式: project-<chatId> 或 default）
    let chatId: string | null = goal.projectId.startsWith('project-') ? goal.projectId.slice(8) : null;
    if (!chatId) {
      // projectId 为 'default' 时，回退到最近活跃会话
      try {
        const chats = db.listChats();
        if (chats && chats.length > 0) {
          chatId = chats[0].id;
          console.log(`[GoalTracker] 目标 "${goal.title}" projectId=${goal.projectId}，回退到最近会话 ${chatId}`);
        }
      } catch { /* ignore */ }
    }
    if (!chatId) {
      console.log(`[GoalTracker] 目标 "${goal.title}" 已开始，但未绑定会话 (projectId=${goal.projectId})`);
      return;
    }

    // ── v2 闭环引擎（GOAL_EXECUTOR_V2=1 开启）──
    const goalV2On = ['1', 'true', 'yes', 'on'].includes(String(process.env.GOAL_EXECUTOR_V2 || '').trim().toLowerCase());
    if (goalV2On) {
      ensureGoalExecutorInited();
      try {
        // 绑定会话：把 projectId 改成 project-<chatId>，让 GoalExecutor.resolveChatId 能找回会话
        goal.projectId = `project-${chatId}`;
        TaskStore.create(goal.id, goal.title, [], { forceComplete: GoalExecutor.isForceCompleteMode() });
        const started = GoalExecutor.start(goal);
        console.log(`[GoalTracker] 目标 "${goal.title}" → GoalExecutor v2 ${started ? '已启动' : '启动失败'} (chat=${chatId})`);
        return;
      } catch (e: any) {
        console.error('[GoalTracker] GoalExecutor v2 启动失败，回退 v1:', e?.message || e);
      }
    }
    const msgId = `goal-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    // 自主执行指令：AI 必须持续工作直到验收标准全部满足
    const taskPrompt = goal.acceptanceCriteria
      ? `请开始执行目标任务：「${goal.title}」\n\n验收标准：${goal.acceptanceCriteria}\n\n要求：\n1. 将目标拆解为子步骤，逐步执行\n2. 每个子步骤都需要实际完成（调用工具、生成结果），不只是写计划\n3. 全部验收标准满足后再总结报告\n4. 如果一次性无法完成，告知进度并继续\n5. 不要停下来问用户问题，不要等待确认，自主判断并执行\n6. 一旦开始就必须持续工作直到目标完全达成，中途不可暂停\n7. 遇到困难时换一种方式继续，不要放弃不要停`
      : `请开始执行目标任务：「${goal.title}」\n\n要求：\n1. 拆解为子步骤，逐步执行\n2. 每个子步骤实际完成\n3. 不要停下来问用户问题，自主判断并执行\n4. 一旦开始就必须持续工作直到全部完成，中途不可暂停\n5. 全部完成后总结`;
    const content = taskPrompt;
    try {
      db.addMessage({ id: msgId, chatId, senderType: 'user', senderId: 'goal-tracker', content, type: 'text', timestamp: Date.now() });
      broadcast({ type: 'message.new', chatId, from: 'goal-tracker', senderId: 'goal-tracker', senderType: 'user', content, timestamp: Date.now() });
      // 触发 AI 执行目标。注意：第 4 个参数是 replyTo（无回复目标，传 undefined），不是 taskGoal；
      // taskGoal 属于 router.generateReply 的参数位。此处仅单次调用——无监督循环/无验收裁判/
      // 无断点续传；完整闭环执行引擎见 src/core/goal-executor.ts（v2.0，尚未接线）
      try { processUserMessage(chatId, 'goal-tracker', content, undefined, router, broadcast); } catch (e: any) {
        console.error(`[GoalTracker] 触发AI执行失败:`, e?.message || e);
      }
      console.log(`[GoalTracker] 已向 ${chatId} 注入目标 "${goal.title}"`);
    } catch (e: any) {
      console.error(`[GoalTracker] 注入目标消息失败:`, e?.message || e);
    }
  };

  // ── P1-2: 会话管理 API ──
  app.get('/api/sessions', requireAuth, (req, res) => {
    try {
      const userId = (req.query.userId as string) || '';
      const sessions = userId ? sessionManager.listByUser(userId) : sessionManager.listAll();
      res.json({ ok: true, sessions, activeId: sessionManager.getActive()?.id || null });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/sessions', requireAuth, (req, res) => {
    try {
      const { id, label, chatId, userId, agentIds } = req.body;
      if (!id || !chatId || !userId) return res.status(400).json({ error: 'id/chatId/userId 必填' });
      const session = sessionManager.create({ id, label: label || id, chatId, userId, agentIds: agentIds || [] });
      res.json({ ok: true, session });
    } catch (err: any) { res.status(400).json({ error: err.message }); }
  });

  app.patch('/api/sessions/:id', requireAuth, (req, res) => {
    try {
      const session = sessionManager.update(String(req.params.id), req.body);
      if (!session) return res.status(404).json({ error: '会话不存在' });
      res.json({ ok: true, session });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.delete('/api/sessions/:id', requireAuth, (req, res) => {
    try {
      const ok = sessionManager.delete(String(req.params.id));
      res.json({ ok });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/sessions/:id/activate', requireAuth, (req, res) => {
    try {
      sessionManager.setActive(String(req.params.id));
      res.json({ ok: true, activeId: String(req.params.id) });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── P1-3: 子代理 API ──
  app.get('/api/subagents', requireAuth, (req, res) => {
    try {
      const parentId = (req.query.parentId as string) || '';
      res.json({ ok: true, tasks: subAgentManager.list(parentId || undefined) });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/subagents/spawn', requireAuth, async (req, res) => {
    try {
      const { objective, parentId, chatId, model, timeoutSeconds } = req.body;
      if (!objective || !parentId) return res.status(400).json({ error: 'objective/parentId 必填' });
      const taskId = await subAgentManager.spawn({
        objective,
        parentId,
        chatId: chatId || 'chat-default',
        model,
        timeoutSeconds,
      });
      res.json({ ok: true, taskId });
    } catch (err: any) { res.status(400).json({ error: err.message }); }
  });

  app.post('/api/subagents/:id/steer', requireAuth, (req, res) => {
    try {
      const ok = subAgentManager.steer(String(req.params.id), req.body.message);
      res.json({ ok });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── 2026-12-21 追平项 5：mid-turn steering HTTP 入口（WS 的 steer 指令走同一个队列）──
  // AI 正在干活（工具循环）时，用户可以中途改方向/补说明/叫停，不必先点停止再重说。
  app.post('/api/chats/:id/steer', requireAuth, (req, res) => {
    try {
      const chatId = String(req.params.id);
      const message = String(req.body?.message || '').trim();
      if (!message) return res.status(400).json({ error: 'message 必填' });
      const steerType = ['redirect', 'supplement', 'priority', 'cancel'].includes(String(req.body?.type))
        ? String(req.body?.type) : 'supplement';
      steerManager.send(chatId, steerType as any, message);
      res.json({ ok: true, chatId, type: steerType, pending: steerManager.getPending(chatId).length });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.get('/api/chats/:id/steer', requireAuth, (req, res) => {
    try {
      const chatId = String(req.params.id);
      res.json({ ok: true, chatId, pending: steerManager.getPending(chatId) });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.delete('/api/subagents/:id', requireAuth, (req, res) => {
    try {
      const ok = subAgentManager.kill(String(req.params.id));
      res.json({ ok });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });


  // ── v2.1: 多智能体协作 API ──
  app.post('/api/subagents/collab', requireAuth, async (req, res) => {
    try {
      const { mode, question, models, rounds, parentId, chatId, maxSpeakSeconds } = req.body;
      if (!mode || !question) return res.status(400).json({ error: 'mode/question 必填' });
      const validModes = ['auto', 'voting', 'debate', 'roundtable', 'pipeline', 'review', 'orchestrator'];
      if (!validModes.includes(mode)) return res.status(400).json({ error: `mode 必须是 ${validModes.join('/')}` });
      // v2.8.x FIX-COLLAB-MODEL-WHITELIST: HTTP 入口同样校验模型 ID，与 collab_task 工具保持一致
      const requestedModels: string[] = Array.isArray(models) ? models.filter((m: unknown): m is string => typeof m === 'string' && m.trim().length > 0) : [];
      if (requestedModels.length) {
        const availableIds = aiHub.listModels().map((m) => m.id);
        const bad = requestedModels.filter((m: string) => !availableIds.includes(m));
        if (bad.length) {
          return res.status(400).json({ error: `模型不可用: ${bad.join(', ')}`, availableModels: availableIds });
        }
      }
      // v2.8.x: 事件广播已由 setCollabEventHandler 全局接管，这里不再传 onEvent
      const sessionId = await subAgentManager.collab({
        mode, question, models: requestedModels,
        rounds: typeof rounds === 'number' && rounds > 0 ? rounds : undefined,
        parentId: parentId || 'api-caller',
        chatId: chatId || 'chat-default',
        maxSpeakSeconds,
      });
      const _cs = subAgentManager.getCollab(sessionId);
      res.json({ ok: true, sessionId, mode: _cs?.mode, autoReason: _cs?.autoReason });
    } catch (err: any) { res.status(400).json({ error: err.message }); }
  });

  app.get('/api/subagents/collab', requireAuth, (req, res) => {
    try { res.json({ ok: true, sessions: subAgentManager.listCollabs(50) }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.get('/api/subagents/collab/:id', requireAuth, (req, res) => {
    try {
      const s = subAgentManager.getCollab(String(req.params.id));
      if (!s) return res.status(404).json({ error: '协作会话不存在' });
      res.json({ ok: true, session: s });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/subagents/collab/:id/cancel', requireAuth, (req, res) => {
    try { res.json({ ok: subAgentManager.killCollab(String(req.params.id)) }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── 2026-12-22: 子代理/协作 可观测性 API（可观测 + 落盘查询）──
  // 实时态：内存里的 running/active 计数；历史态：data/ledger/*.jsonl（跨重启可查）
  app.get('/api/observability/subagents', requireAuth, (req, res) => {
    try {
      const day = String(req.query.day || '');
      const limit = Math.min(Math.max(parseInt(String(req.query.limit || '50'), 10) || 50, 1), 500);
      res.json({
        ok: true,
        live: subAgentManager.stats(),
        ledger: {
          subagents: listLedger('subagent', { limit, day: day || undefined }),
          collabs: listLedger('collab', { limit, day: day || undefined }),
          agentMessages: listLedger('msg', { limit, day: day || undefined }),
          days: { subagent: listLedgerDays('subagent'), collab: listLedgerDays('collab'), msg: listLedgerDays('msg') },
          storage: ledgerStats(),
        },
      });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.get('/api/observability/ledger/:kind/:id', requireAuth, (req, res) => {
    try {
      const kind = String(req.params.kind);
      if (!['subagent', 'collab', 'msg'].includes(kind)) return res.status(400).json({ error: 'kind 必须是 subagent/collab/msg' });
      const rec = findLedger(kind as any, String(req.params.id));
      if (!rec) return res.status(404).json({ error: '记录不存在（可能未落盘或已被清理）' });
      res.json({ ok: true, record: rec });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── P1-4: Telegram 状态 API ──
  app.get('/api/telegram/status', requireAuth, (_req, res) => {
    try {
      res.json({ ok: true, connected: !!telegramAdapter, token: process.env.TELEGRAM_BOT_TOKEN ? '***configured' : 'not set' });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ────────────────────────────────────────
  // V5 新增 API
  // ────────────────────────────────────────

  // ── V5 P1: 收件箱 API ──
  app.get('/api/inbox', requireAuth, (req, res) => {
    try {
      const unreadOnly = req.query.unread === 'true';
      const limit = parseInt(req.query.limit as string) || 50;
      res.json({ ok: true, items: inboxManager.list(limit, unreadOnly), unread: inboxManager.unreadCount() });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.get('/api/inbox/:id', requireAuth, (req, res) => {
    try {
      const item = inboxManager.get(String(req.params.id));
      if (!item) return res.status(404).json({ error: '不存在' });
      const fullContent = inboxManager.getFullContent(String(req.params.id));
      res.json({ ok: true, item, fullContent });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/inbox/:id/read', requireAuth, (req, res) => {
    try { inboxManager.markRead(String(req.params.id)); res.json({ ok: true }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.delete('/api/inbox/:id', requireAuth, (req, res) => {
    try { inboxManager.delete(String(req.params.id)); res.json({ ok: true }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── V5 P1: 审批 API ──
  app.get('/api/approval/pending', requireAuth, (req, res) => {
    // P1 修复: 审批列表仅管理员可查看
    const roles = (req as any).user?.roles || [];
    if (!roles.includes('admin')) return res.status(403).json({ error: '仅管理员可查看审批列表' });
    try { res.json({ ok: true, pending: approvalManager.getPending() }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/approval/:id', requireAuth, (req, res) => {
    // P1 修复: 审批操作仅管理员可执行
    const roles = (req as any).user?.roles || [];
    if (!roles.includes('admin')) return res.status(403).json({ error: '仅管理员可执行审批操作' });
    try {
      const { action, by } = req.body;
      if (action === 'approve') approvalManager.approve(String(req.params.id), by);
      else if (action === 'reject') approvalManager.reject(String(req.params.id), by, req.body.reason);
      else return res.status(400).json({ error: 'action 只能是 approve 或 reject' });
      res.json({ ok: true });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.get('/api/approval/history', requireAuth, (req, res) => {
    // P1 修复: 审批历史仅管理员可查看
    const roles = (req as any).user?.roles || [];
    if (!roles.includes('admin')) return res.status(403).json({ error: '仅管理员可查看审批历史' });
    try {
      const limit = parseInt(req.query.limit as string) || 50;
      res.json({ ok: true, history: approvalManager.getHistory(limit) });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── V5 P1: Hook API ──
  app.get('/api/hooks', requireAuth, (_req, res) => {
    try { res.json({ ok: true, hooks: hookManager.list() }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/hooks', requireAuth, (req, res) => {
    try {
      const { event, name, action, priority, filter } = req.body;
      if (!event || !name || !action) return res.status(400).json({ error: 'event/name/action 必填' });
      const hook = hookManager.register(event, name, action, priority || 0, filter);
      res.json({ ok: true, hook });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.delete('/api/hooks/:id', requireAuth, (req, res) => {
    try { hookManager.remove(String(req.params.id)); res.json({ ok: true }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/hooks/:id/enable', requireAuth, (req, res) => {
    try { hookManager.setEnabled(String(req.params.id), req.body.enabled ?? true); res.json({ ok: true }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── V5 P4: 技能 API ──
  app.get('/api/skills', requireAuth, (_req, res) => {
    try { res.json({ ok: true, skills: skillManager.list() }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/skills/scan', requireAuth, (_req, res) => {
    try { res.json({ ok: true, skills: skillManager.scanLocal() }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/skills/:id/enable', requireAuth, (req, res) => {
    try { skillManager.setEnabled(String(req.params.id), true); res.json({ ok: true }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/skills/:id/disable', requireAuth, (req, res) => {
    try { skillManager.setEnabled(String(req.params.id), false); res.json({ ok: true }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.delete('/api/skills/:id', requireAuth, (req, res) => {
    try { skillManager.uninstall(String(req.params.id)); res.json({ ok: true }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/skills/create', requireAuth, (req, res) => {
    try {
      const { id, name, description, content } = req.body;
      if (!id || !name || !content) return res.status(400).json({ error: 'id/name/content 必填' });
      skillManager.createSkill(id, name, description || '', content);
      res.json({ ok: true });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });
  // 鈹€鈹€ 鎶€鑳藉競鍦猴紙Ed25519 绛惧悕鏍￠獙鐗堬紝admin only锛夆攢鈹€
  const secureMarket = new SecureSkillMarket(skillsDir, (n: string) => skillManager.list().some(s => s.id === n));
  app.get("/api/skills/market", adminAuth, async (_req, res) => {
    try { res.json({ ok: true, items: await secureMarket.browse() }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });
  app.post("/api/skills/market/install", adminAuth, async (req, res) => {
    try {
      const { name } = req.body;
      if (!name) return res.status(400).json({ error: "name 蹇呭～" });
      const result = await secureMarket.install(String(name));
      if (result.ok) skillManager.scanLocal();
      res.status(result.ok ? 200 : 422).json(result);
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });



  // v2.0.57: 下面这一整段（自定义 Provider / Vision / 推送 / 调试 / 设置 / 日志 / 语音）
  // 已抽到 src/routes/service-routes.ts（createServiceRoutes），从根 index.ts 行数棘轮中挪走。
  app.use('/api', createServiceRoutes({ requireAuth, adminAuth, customProviderManager, visionManager,
    pushManager, debugPanel, ttsManager, sttManager, logger, INFERENCE_BACKENDS, persistEnvVar }));


  // ── V5 P5: 渠道管理 API ──
  app.get('/api/channels', requireAuth, (_req, res) => {
    try { res.json({ ok: true, definitions: channelManager.getDefinitions(), channels: channelManager.list() }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/channels', requireAuth, (req, res) => {
    try {
      const { id, type, config } = req.body;
      if (!id || !type) return res.status(400).json({ error: 'id/type 必填' });
      const channel = channelManager.configure(id, type, config || {});
      res.json({ ok: true, channel });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/channels/:id/enable', requireAuth, async (req, res) => {
    try { channelManager.setEnabled(String(req.params.id), req.body.enabled ?? true); const ch = channelManager.get(String(req.params.id)); if (ch && ch.enabled) await startChannelAdapter(ch); res.json({ ok: true }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.delete('/api/channels/:id', requireAuth, (req, res) => {
    try { channelManager.remove(String(req.params.id)); res.json({ ok: true }); }
    catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── V5 P5: 渠道 Webhook 路由 ──
  // Slack Events API
  app.post('/api/channels/slack/webhook', async (req, res) => {
    try {
      const ch = channelManager.list().find(c => c.type === 'slack');
      if (!ch) return res.status(404).json({ error: 'Slack 渠道未配置' });
      const adapter = channelManager.getAdapter(ch.id) as SlackAdapter;
      if (!adapter) return res.status(500).json({ error: 'adapter not started' });
      // v2 修复：验证签名
      if ((adapter as any).verifySignature) {
        const sig = req.headers['x-slack-signature'] as string;
        const ts = req.headers['x-slack-request-timestamp'] as string;
        const body = JSON.stringify(req.body);
        if (!(adapter as any).verifySignature(sig, ts, body)) {
          return res.status(403).json({ error: '签名验证失败' });
        }
      }
      const result = await adapter.handleEvent(req.body);
      res.json(result);
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // 微信公众号/企业微信
  app.get('/api/channels/wechat/webhook', (req, res) => {
    try {
      const ch = channelManager.list().find(c => c.type === 'wechat');
      if (!ch) return res.status(404).send('Not configured');
      const adapter = channelManager.getAdapter(ch.id) as WeChatAdapter;
      if (!adapter) return res.status(500).send('Adapter not started');
      const { signature, timestamp, nonce, echostr } = req.query as any;
      if (adapter.verifySignature(signature, timestamp, nonce)) {
        res.send(echostr);
      } else {
        res.status(403).send('Invalid signature');
      }
    } catch (err: any) { res.status(500).send(err.message); }
  });
  app.post('/api/channels/wechat/webhook', async (req, res) => {
    try {
      const ch = channelManager.list().find(c => c.type === 'wechat');
      if (!ch) return res.status(404).send('Not configured');
      const adapter = channelManager.getAdapter(ch.id) as WeChatAdapter;
      const result = adapter ? await adapter.handleMessage(req.body) : 'adapter not started';
      res.type('text/xml').send(result);
    } catch (err: any) { res.status(500).send(err.message); }
  });

  // 飞书
  app.post('/api/channels/feishu/webhook', async (req, res) => {
    try {
      const ch = channelManager.list().find(c => c.type === 'feishu');
      if (!ch) return res.status(404).json({ error: 'Feishu 渠道未配置' });
      const adapter = channelManager.getAdapter(ch.id) as FeishuAdapter;
      const result = adapter ? await adapter.handleEvent(req.body) : { ok: false, error: 'adapter not started' };
      res.json(result);
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // QQ Bot
  app.post('/api/channels/qqbot/webhook', async (req, res) => {
    try {
      const ch = channelManager.list().find(c => c.type === 'qqbot');
      if (!ch) return res.status(404).json({ error: 'QQBot 渠道未配置' });
      const adapter = channelManager.getAdapter(ch.id) as QQBotAdapter;
      const result = adapter ? await adapter.handleEvent(req.body) : { ok: false, error: 'adapter not started' };
      res.json(result);
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // WhatsApp
  app.get('/api/channels/whatsapp/webhook', (req, res) => {
    const ch = channelManager.list().find(c => c.type === 'whatsapp');
    if (!ch) return res.status(404).send('Not configured');
    const adapter = channelManager.getAdapter(ch.id) as WhatsAppAdapter;
    if (!adapter) return res.status(500).send('Adapter not started');
    const { 'hub.mode': mode, 'hub.verify_token': token, 'hub.challenge': challenge } = req.query as any;
    const result = adapter.verifyWebhook(mode, token, challenge);
    if (result !== null) res.send(result);
    else res.status(403).send('Invalid token');
  });
  app.post('/api/channels/whatsapp/webhook', async (req, res) => {
    try {
      const ch = channelManager.list().find(c => c.type === 'whatsapp');
      if (!ch) return res.status(404).json({ error: 'WhatsApp 渠道未配置' });
      const adapter = channelManager.getAdapter(ch.id) as WhatsAppAdapter;
      const result = adapter ? await adapter.handleEvent(req.body) : { ok: false };
      res.json(result);
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── V5 P5: 启用渠道时自动启动适配器 ──
  async function startChannelAdapter(ch: any) {
    if (!ch.enabled) return;
    try {
      switch (ch.type) {
        case 'telegram':
          if (!telegramAdapter && ch.config.botToken) {
            const tg = new TelegramAdapter({
              botToken: ch.config.botToken,
              enabled: true,
              requireMention: ch.config.requireMention !== false,
              defaultUserId: ch.config.defaultUserId || 'user-shen',
              defaultChatId: ch.config.defaultChatId || 'chat-telegram',
            }, router, manager, db);
            if (await tg.start()) channelManager.setAdapter(ch.id, tg);
          }
          break;
        case 'discord':
          if (!channelManager.getAdapter(ch.id) && ch.config.botToken) {
            const dc = new DiscordAdapter({
              botToken: ch.config.botToken,
              prefix: ch.config.prefix || '!',
              enabled: true,
              defaultUserId: ch.config.defaultUserId || 'user-discord',
              defaultChatId: ch.config.defaultChatId || 'chat-discord',
            }, router, manager, db);
            if (await dc.start()) channelManager.setAdapter(ch.id, dc);
          }
          break;
        case 'slack':
          if (!channelManager.getAdapter(ch.id) && ch.config.botToken) {
            const sk = new SlackAdapter({
              botToken: ch.config.botToken,
              appToken: ch.config.appToken,
              signingSecret: ch.config.signingSecret,
              enabled: true,
              defaultUserId: ch.config.defaultUserId || 'user-slack',
              defaultChatId: ch.config.defaultChatId || 'chat-slack',
            }, router, manager, db);
            if (await sk.start()) channelManager.setAdapter(ch.id, sk);
          }
          break;
        case 'wechat':
          if (!channelManager.getAdapter(ch.id) && ch.config.appId) {
            const wx = new WeChatAdapter({
              mode: ch.config.mode || 'mp',
              appId: ch.config.appId,
              appSecret: ch.config.appSecret,
              token: ch.config.token,
              encodingAESKey: ch.config.encodingAESKey,
              enabled: true,
              defaultUserId: ch.config.defaultUserId || 'user-wechat',
              defaultChatId: ch.config.defaultChatId || 'chat-wechat',
            }, router, manager, db);
            if (await wx.start()) channelManager.setAdapter(ch.id, wx);
          }
          break;
        case 'feishu':
          if (!channelManager.getAdapter(ch.id) && ch.config.appId) {
            const fs = new FeishuAdapter({
              appId: ch.config.appId,
              appSecret: ch.config.appSecret,
              verificationToken: ch.config.verificationToken,
              encryptKey: ch.config.encryptKey,
              enabled: true,
              defaultUserId: ch.config.defaultUserId || 'user-feishu',
              defaultChatId: ch.config.defaultChatId || 'chat-feishu',
            }, router, manager, db);
            if (await fs.start()) channelManager.setAdapter(ch.id, fs);
          }
          break;
        case 'qqbot':
          if (!channelManager.getAdapter(ch.id) && ch.config.appId) {
            const qq = new QQBotAdapter({
              appId: ch.config.appId,
              appSecret: ch.config.appSecret,
              enabled: true,
              defaultUserId: ch.config.defaultUserId || 'user-qqbot',
              defaultChatId: ch.config.defaultChatId || 'chat-qqbot',
            }, router, manager, db);
            if (await qq.start()) channelManager.setAdapter(ch.id, qq);
          }
          break;
        case 'whatsapp':
          if (!channelManager.getAdapter(ch.id) && ch.config.apiToken) {
            const wa = new WhatsAppAdapter({
              apiToken: ch.config.apiToken,
              phoneNumberId: ch.config.phoneNumberId,
              verifyToken: ch.config.verifyToken,
              enabled: true,
              defaultUserId: ch.config.defaultUserId || 'user-whatsapp',
              defaultChatId: ch.config.defaultChatId || 'chat-whatsapp',
            }, router, manager, db);
            if (await wa.start()) channelManager.setAdapter(ch.id, wa);
          }
          break;
        case 'signal':
          if (!channelManager.getAdapter(ch.id) && ch.config.phoneNumber) {
            const sg = new SignalAdapter({
              phoneNumber: ch.config.phoneNumber,
              signalCliPath: ch.config.signalCliPath,
              enabled: true,
              defaultUserId: ch.config.defaultUserId || 'user-signal',
              defaultChatId: ch.config.defaultChatId || 'chat-signal',
            }, router, manager, db);
            if (await sg.start()) channelManager.setAdapter(ch.id, sg);
          }
          break;
        case 'imessage':
          if (!channelManager.getAdapter(ch.id) && ch.config.appleScript) {
            const im = new IMessageAdapter({
              appleScript: ch.config.appleScript,
              enabled: true,
              defaultUserId: ch.config.defaultUserId || 'user-imessage',
              defaultChatId: ch.config.defaultChatId || 'chat-imessage',
            }, router, manager, db);
            if (await im.start()) channelManager.setAdapter(ch.id, im);
          }
          break;
      }
    } catch (err: any) {
      console.error(`[Channels] 启动 ${ch.type} 失败:`, err.message);
    }
  }

  // 启动已配置的渠道
  for (const ch of channelManager.getEnabledChannels()) {
    await startChannelAdapter(ch);
  }

  // ────────────────────────────────────────
  // WebSocket
  // ────────────────────────────────────────
  const server = createServer(app);
  // 注意：不能写成 { server, path: '/ws' }。那样 ws 库会在内部挂一个
  // upgrade 监听，把「所有不匹配 /ws 的升级请求」直接用 400 掐掉，
  // 反向中继（/api/app/relay）永远握不上手（客户端只看到 close 1006）。
  // 统一交给下面 server.on('upgrade') 分发。 __wssNoServer
  const wss = new WebSocketServer({ noServer: true });
  // V10: WS 连接管理 — 用户 → 连接集合
  const clients = new Map<string, Set<WebSocket>>();

  // V10 安全修复：按 chatId 过滤广播，只推送给订阅了该聊天的客户端
  // 定向推送：只发给指定用户的所有连接（授权通知含隐私内容，不能全局广播）
  function sendToUser(userId: string, event: any) {
    const payload = JSON.stringify(event);
    const keys = [String(userId)];
    const num = Number(userId);
    if (!isNaN(num)) keys.push(String(num));
    keys.push(`u:${userId}`);
    const seen = new Set<any>();
    for (const k of keys) {
      const set = clients.get(k);
      if (!set) continue;
      for (const ws of set) {
        if (seen.has(ws)) continue;
        seen.add(ws);
        if (ws.readyState !== WebSocket.OPEN) continue;
        try { ws.send(payload); } catch { /* ignore */ }
      }
    }
  }

  function broadcast(event: any) {
    const payload = JSON.stringify(event);
    const eventChatId = event.chatId;
    for (const [, set] of clients) {
      for (const ws of set) {
        if (ws.readyState !== WebSocket.OPEN) continue;
        // 如果有 chatId，只发给订阅该 chat 的连接；无 chatId 的事件（online/offline）全局广播
        if (eventChatId) {
          const subs = wsSubscriptions.get(ws);
          if (!subs || !subs.has(eventChatId)) continue;
        }
        try { ws.send(payload); } catch { /* 连接已断开，跳过 */ }
      }
    }
  }

  // ── 反向中继：电脑 → Hub 的出站长连接 ──
  // 电脑在 NAT 后面，手机在外网连不上 http://192.168.x.x:3456。
  // 电脑主动出站连这里建立通道，Hub 再把手机的请求反向送回电脑。
  // 电脑无需公网 IP / 端口映射 / frp / cloudflared。
  const relayWss = new WebSocketServer({ noServer: true });
  // 手机侧 WebSocket（接管后聊天流式回复要穿过中继）
  const relayPhoneWss = new WebSocketServer({ noServer: true });

  // ── 中继升级入口（顶层注册：必须早于任何连接建立，否则 /ws 会退化成普通请求走 404） __upgradeTopLevel（唯一入口，必须鉴权）──
  // 历史坑：这里既不校验实例密钥、也没有 attachRelayChannel（只 emit 了一个
  // 没人监听的 connection）。结果任何人连上来都能占住通道，而真正的电脑连上
  // 之后永远收不到请求 —— 手机端表现为「设备在线，一点接管就报错」。
  const eqToken = (x: string, y: string) => {
    try {
      const A = Buffer.from(String(x));
      const B = Buffer.from(String(y));
      if (!A.length || A.length !== B.length) return false;
      return timingSafeEqual(A, B);
    } catch { return false; }
  };
  const stripRt = (raw: string) => {
    const qIdx = raw.indexOf('?');
    if (qIdx < 0) return '';
    const kept = raw.slice(qIdx + 1).split('&').filter((p) => p && !/^rt(=|$)/.test(p));
    return kept.length ? `?${kept.join('&')}` : '';
  };
  const handleRelayUpgrade = (req: any, socket: any, head: any) => {
    const svc: any = (globalThis as any).__appConnect;
    let sp: URLSearchParams;
    try { sp = new URL(req.url || '', `http://${req.headers.host || 'localhost'}`).searchParams; } catch { sp = new URLSearchParams(); }
    const instanceId = String(sp.get('instanceId') || req.headers['x-instance-id'] || '').trim();
    const secret = String(req.headers['x-instance-secret'] || '').trim();
    const known = svc && typeof svc.getSecret === 'function' ? svc.getSecret(instanceId) : null;
    if (!svc || !instanceId || !secret || !known || !eqToken(known, secret)) {
      console.warn('[AppConnect] 中继握手被拒:', instanceId || '(no_instance_id)', known ? 'bad_secret' : 'unknown_instance');
      try { socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch { /* ignore */ }
      try { socket.destroy(); } catch { /* ignore */ }
      return;
    }
    let ownerKey = '';
    try {
      const it = typeof svc.getInstance === 'function' ? svc.getInstance(instanceId) : null;
      ownerKey = String(it?.ownerKey || '').toLowerCase();
    } catch { /* ignore */ }
    relayWss.handleUpgrade(req, socket, head, (ws: any) => {
      try { svc.attachRelayChannel(instanceId, ownerKey, ws); } catch { try { ws.close(); } catch { /* ignore */ } }
    });
  };

  // 手机侧：/api/app/relay/x/<instanceId>/ws —— 用会话键鉴权后桥接到电脑
  const handlePhoneRelayUpgrade = (req: any, socket: any, head: any, instanceId: string) => {
    const svc: any = (globalThis as any).__appConnect;
    let sp: URLSearchParams;
    try { sp = new URL(req.url || '', `http://${req.headers.host || 'localhost'}`).searchParams; } catch { sp = new URLSearchParams(); }
    const key = String(sp.get('rt') || req.headers['x-relay-key'] || '');
    if (!svc || !instanceId || typeof svc.verifyRelayKey !== 'function' || !svc.verifyRelayKey(key, instanceId)) {
      try { socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch { /* ignore */ }
      try { socket.destroy(); } catch { /* ignore */ }
      return;
    }
    const targetPath = `/ws${stripRt(String(req.url || ''))}`;
    relayPhoneWss.handleUpgrade(req, socket, head, (ws: any) => {
      try { svc.bridgePhoneWs(ws, instanceId, key, targetPath); } catch { try { ws.close(); } catch { /* ignore */ } }
    });
  };

  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try { pathname = new URL(req.url || '', `http://${req.headers.host || 'localhost'}`).pathname; } catch { /* ignore */ }
    if (pathname === '/api/app/relay') { handleRelayUpgrade(req, socket, head); return; }
    const m = pathname.match(/^\/api\/app\/relay\/x\/([^/]+)\/ws$/);
    if (m) { handlePhoneRelayUpgrade(req, socket, head, decodeURIComponent(m[1])); return; }
    if (pathname === '/ws') {
      wss.handleUpgrade(req, socket, head, (ws: any) => { wss.emit('connection', ws, req); });
      return;
    }
    socket.destroy();
  });
  (globalThis as any).__appRelayUpgrade = (req: any, res: any, instanceId: string, ownerKey: string) => {
    try {
      // ws 包的 handleUpgrade(request, socket, head, callback) —— head 必须透传，
      // 否则客户端在 upgrade 帧后立刻发的第一帧数据会丢失（HTTP 代理场景必踩）。
      relayWss.handleUpgrade(req, res as any, (req as any).head || Buffer.alloc(0), (ws: any) => {
        try {
          const svc: any = (globalThis as any).__appConnect;
          if (!svc) { ws.close(); return; }
          svc.attachRelayChannel(instanceId, ownerKey, ws);
        } catch { try { ws.close(); } catch { /* ignore */ } }
      });
    } catch (e: any) {
      console.warn('[AppConnect] 中继升级失败:', e?.message || e);
      try { res.status(500).end(); } catch { /* ignore */ }
    }
  };
  relayWss.on('error', (e: any) => console.warn('[AppConnect] relayWss 错误:', e?.message || e));

  wss.on('connection', (ws, req) => {
    const urlStr = req.url || '';
    const queryIndex = urlStr.indexOf('?');
    const params = queryIndex >= 0 ? new URLSearchParams(urlStr.slice(queryIndex + 1)) : new URLSearchParams();
    
    // V10 安全检查：验证身份，拒绝未认证连接
    // 2026-12-09 P2-11: 优先一次性票据（POST /api/ws-ticket 签发，30s、单次消费），
    // JWT 不再出现在 URL。?token= 仅作兼容兜底（手机中继桥接 / 已装旧版客户端）。
    let clientId: string | null = null;
    let authenticated = false;
    // 2026-12-31：连接身份（供 ws-handler 的会话访问裁决 canAccessChat 使用）
    let wsNumericId: string | null = null;
    let wsRoles: string[] = [];
    const ticket = params.get('ticket');
    if (ticket) {
      clientId = consumeWsTicket(ticket);
      if (clientId) authenticated = true;
      else console.warn('[WS] ticket 无效、已过期或已被使用');
    }
    const token: string | null = clientId
      ? null
      : (params.get('token') || (req.headers['sec-websocket-protocol'] as string | undefined) || null);
    if (!clientId && token) {
      try {
        const payload = auth.verifyAccessToken(token);
        if (payload) {
          clientId = payload.sub; // user-10003
          authenticated = true;
          // 2026-12-31：把 JWT 里的 numeric_id / roles 一并带入连接身份
          const nid = (payload as any).numeric_id ?? (payload as any).numericId;
          if (nid !== undefined && nid !== null && String(nid).trim() !== '') wsNumericId = String(nid);
          const rs = (payload as any).roles;
          if (Array.isArray(rs)) wsRoles = rs.map((r: any) => String(r));
        }
      } catch { /* token 无效，继续 fallback */ }
    }
    if (!clientId) {
      const devAnonId = params.get('id');
      const adminToken = process.env.ADMIN_TOKEN;
      // v2.0.7: 免登录连接仅限本地/内网来源（与 jwt-auth 中间件一致），公网必须携带 token
      const localOnly = isTrustedLocalSource(req as any);
      // v1.9.9: ADMIN_TOKEN 模式——配了 ADMIN_TOKEN 就允许免登录连接
      if (adminToken && devAnonId && localOnly) {
        clientId = devAnonId;
        console.log('[WS] ADMIN_TOKEN 模式免登录连接:', clientId);
      } else if (devAnonId && localOnly) {
        // v2.0.5: 个人本地引擎兜底——无 token 时始终允许连接（与 jwt-auth 中间件一致）
        clientId = devAnonId;
        console.log('[WS] 本地引擎免登录连接:', clientId);
      } else {
        console.warn('[WS] 拒绝未认证连接 - 缺少客户端 ID 或来源不受信任');
        ws.close(4001, '认证失败：请提供有效的 JWT token');
        return;
      }
    }
    console.log('[WS] connect:', clientId, authenticated ? '(认证)' : '(开发模式匿名)');
    // ── 2026-12-31 P0：把连接身份注入 ws-handler 的会话访问裁决点 ──
    // canAccessChat() 只认这里注入的 ctx；不注入 = 裁决函数恒返回「放行」，等于没修。
    // numericId 优先取 JWT；票据连接 / 免登录连接回查本地 users 表。
    try {
      if (!wsNumericId) {
        const u: any = (db && typeof (db as any).getUser === 'function') ? (db as any).getUser(clientId) : null;
        const nid = u?.numeric_id ?? u?.numericId;
        if (nid !== undefined && nid !== null && String(nid).trim() !== '') wsNumericId = String(nid);
      }
    } catch { /* 查不到就只带 clientId，不影响连接建立 */ }
    setWsAuthContext(ws as any, {
      clientId: clientId || undefined,
      authenticated,
      numericId: wsNumericId || undefined,
      roles: wsRoles,
      localAuto: !authenticated,
    });
    if (!clients.has(clientId)) clients.set(clientId, new Set());
    clients.get(clientId)!.add(ws);
    broadcast({ type: 'user.online', userId: clientId, message: `${clientId} 上线了` })

;
    // 自动为访客创建用户 + 聊天 + Agent（如果还没有）
    ensureUserSetup(clientId, db, manager, toolRegistry);
    ws.on('message', (raw) => {
      // 安全：任何畸形帧都不允许击穿到 uncaughtException（会导致整进程退出）
      try {
        handleWSMessage(raw, clientId, router, broadcast, ws);
      } catch (err: any) {
        console.error('[WS] 消息处理异常(已隔离):', clientId, err?.message);
        try { ws.send(JSON.stringify({ type: 'error', message: `消息格式错误: ${err?.message || err}` })); } catch { /* ignore */ }
      }
    });
    ws.on('close', () => {
      const set = clients.get(clientId);
      let remaining = 0;
      if (set) {
        set.delete(ws);
        remaining = set.size;
        if (set.size === 0) clients.delete(clientId);
      }
      // 2026-12-12 FIX：同一用户还有其他活着的 socket（多标签页 / 刷新重连竞态）时不能标 offline。
      // 原来 close 无条件写 offline + 广播 user.offline —— 新连接刚置 online，旧连接的 close 随后触发，
      // 用户明明在线却被标成「离线」（个人中心显示离线的直接原因之一）。
      console.log('[WS] close:', clientId, remaining > 0 ? `(仍有 ${remaining} 条连接，保持在线)` : '');
      if (remaining > 0) return;
      broadcast({ type: 'user.offline', userId: clientId });
      try { getDB().run('UPDATE users SET status = ?, last_active_at = ? WHERE id = ?', ['offline', Date.now(), clientId]); } catch {}
    });
    ws.on('error', (err) => {
      console.error('[WS] error:', clientId, err.message);
    });
  });

  setupDemoData(db, manager, toolRegistry);
  registerV17Routes(app, { aiHub });

  // ── A2A 协议（Agent2Agent）──
  // 2026-12-08 修复：src/routes/a2a.ts 有 375 行完整实现 + 测试覆盖，但主入口从未注册，
  // 生产环境 /.well-known/agent.json 与 /a2a 全部 404（与 v2.0.25「改名端点 404」同类事故）。
  // 开关：A2A_ENABLED=false 整体关闭；A2A_API_KEY 可选（未配置时只接受 JWT，无凭证一律 401）。
  try {
    registerA2ARoutes(app, { router, manager });
  } catch (e: any) {
    console.error('[A2A] 注册失败，A2A 端点不可用:', e?.message || e);
  }

  // ────────────────────────────────────────
  // 实例网格 (Instance Mesh) — 局域网/跨机多灵犀协作
  // [FEATURE_PLATFORM] 平台下线时整块跳过：既不组网，也不注册到 mesh，
  // 也不注册 /api/mesh/* 路由（前面的 404 中间件已兜底）。
  // ────────────────────────────────────────
  if (!FEATURE_PLATFORM) {
    console.log('[Mesh] 云平台社交功能已关闭，跳过实例组网');
  } else {
  {
    const meshPlatformUrl = process.env.MESH_PLATFORM_URL || process.env.PLATFORM_URL || '';
    const meshToken = process.env.MESH_TOKEN || process.env.PLATFORM_TOKEN || '';
    let pkgVersion = '0.0.0';
    try { pkgVersion = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')).version || '0.0.0'; } catch {}

    // 收到 peer 实例转来的消息 → 走与本地用户消息完全相同的六模式编排
    setPeerMessageHandler((msg: PeerMessage) => {
      try {
        if (!msg.content) return;
        // 跨平台好友聊天 peer.message
        if (msg.chatId && String(msg.chatId).startsWith('chat-') && (msg as any).fromUserId !== undefined) {
          const chatId = msg.chatId;
          const fromUserId = String((msg as any).fromUserId);
          const toUserId = String((msg as any).toUserId || '');
          const existing = db.listChats().find((c: any) => c.id === chatId);
          if (!existing) {
            db.createChat(chatId, 'private');
            // 参与者：发送方和当前用户（接收方）
            db.addParticipant(`p-${chatId}-from`, chatId, fromUserId, undefined, 'member');
            db.addParticipant(`p-${chatId}-to`, chatId, toUserId, undefined, 'member');
          }
          db.addMessage({
            id: `msg-mesh-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            chatId,
            senderType: 'user',
            senderId: fromUserId,
            content: msg.content,
            type: 'text',
            timestamp: Date.now(),
          });
          broadcast({ type: 'message.new', chatId, from: fromUserId, senderId: fromUserId, senderType: 'user', content: msg.content, timestamp: Date.now() });
          console.log(`[Mesh] 好友消息注入聊天 ${chatId}: ${msg.content.slice(0, 40)}`);
          return;
        }
        const chatId = resolveMeshChat(msg.chatId);
        const senderId = `peer:${msg.fromInstance || 'unknown'}`;
        console.log(`[Mesh] peer 消息注入聊天 ${chatId}: ${msg.content.slice(0, 40)}`);
        processUserMessage(chatId, senderId, msg.content, undefined, router, broadcast);
      } catch (err: any) {
        console.error('[Mesh] 处理 peer 消息失败:', err.message);
      }
    });

    // 收到 peer 实例派发的任务 → 让本地 Agent 自主完成，结果经 mesh 回传
    setPeerTaskHandler((msg: PeerMessage) => {
      void (async () => {
        try {
          const agents = manager.list();
          const agent = agents.find((a: any) => a.id === msg.fromAgent) || agents[0];
          if (!agent) {
            sendPeerMessage({ type: 'peer.response', fromInstance: getInstanceId(), toInstance: msg.fromInstance, content: '本实例没有可用的 AI Agent', taskId: msg.taskId, timestamp: Date.now() });
            return;
          }
          const chatId = resolveMeshChat(msg.chatId);
          const goal = msg.goal || msg.content || '';
          console.log(`[Mesh] 执行 peer 任务 (agent=${agent.id}): ${goal.slice(0, 40)}`);
          const reply = await router.generateReply(chatId, agent.id, `mesh-task-${Date.now()}`, undefined, undefined, goal);
          sendPeerMessage({ type: 'peer.response', fromInstance: getInstanceId(), toInstance: msg.fromInstance, content: reply, taskId: msg.taskId, timestamp: Date.now() });
        } catch (err: any) {
          console.error('[Mesh] peer 任务执行失败:', err.message);
          sendPeerMessage({ type: 'peer.response', fromInstance: getInstanceId(), toInstance: msg.fromInstance, content: `任务执行失败: ${err.message}`, taskId: msg.taskId, timestamp: Date.now() });
        }
      })();
    });

    // 解析/创建一个用于承接 mesh 消息的聊天
    function resolveMeshChat(preferred?: string): string {
      if (preferred) {
        const existing = db.listChats().find((c: any) => c.id === preferred);
        if (existing) return preferred;
      }
      const chats = db.listChats();
      if (chats.length > 0) return chats[0].id;
      // 没有任何聊天 → 建一个
      const chatId = `mesh-${Date.now().toString(36)}`;
      db.createChat(chatId, 'group');
      const firstAgent = manager.list()[0];
      if (firstAgent) db.addParticipant(`p-mesh-${firstAgent.id}`, chatId, undefined, firstAgent.id, 'agent');
      return chatId;
    }

    if (meshPlatformUrl && meshToken) {
      const agentIds = manager.list().map((a: any) => a.id);
      // 2026-11-30 修复：此处与 src/routes/misc.ts 都会调 startInstanceMesh，后者先执行、
      // 此处后执行并覆盖心跳定时器。而 misc.ts 注入的 usersProvider 是模块级单例，
      // 覆盖本身不影响 provider——但历史上两处重复初始化极易导致「被覆盖的那次没有 provider」，
      // 使心跳 users 恒为空 → 平台 instance_users 表为空 → 跨实例好友/群聊「未找到在线邻居」。
      // 这里同样注入，保证无论哪次生效都能带上用户目录。
      setUsersProvider(() => {
        try {
          return (db.listUsers() as any[])
            .filter((u: any) => u.numeric_id)
            .map((u: any) => ({ numericId: u.numeric_id, displayName: u.display_name || u.username || '', email: u.email || '', userId: u.id }));
        } catch { return []; }
      });
      startInstanceMesh(meshPlatformUrl, meshToken, port, agentIds, pkgVersion);
      console.log(`[Mesh] 已启用，平台: ${meshPlatformUrl}`);
      // v2.0.50 #3 去掉 P2P：跨机通讯一律走官网/中继（不再尝试 WebRTC DataChannel 直连）。
      // 保留 initP2P 调用点以外的东西不动，只把开关钉死为关闭：即便 .env 写了 MESH_P2P=1 也不启用。
      console.log('[Mesh] P2P 直连已停用（v2.0.50 统一走官网/中继），保持 relay 模式');
      // 自动把本机所有带 numeric_id 的用户注册到平台，供其他实例搜索加好友/聊天。
      // 尽力而为、不阻塞启动，但日志要说真话：按实际响应统计成功/失败，而不是请求刚派出去就宣布"已注册"。
      try {
        const regUrl = `${meshPlatformUrl.replace(/\/$/, '')}/api/users/register`;
        const toReg = (db.listUsers() as any[]).filter((u: any) => u.numeric_id);
        void Promise.allSettled(toReg.map(async (u: any) => {
          const r = await fetchPlatform(regUrl, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${meshToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ instanceId: getInstanceId(), numericId: u.numeric_id, displayName: u.display_name, email: u.email || '', userId: u.id }),
          });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
        })).then((rs) => {
          const ok = rs.filter((r) => r.status === 'fulfilled').length;
          if (ok === rs.length) { console.log(`[Mesh] 已注册 ${ok} 个本地用户到平台`); return; }
          const reasons: Record<string, number> = {};
          for (const r of rs) if (r.status === 'rejected') { const k = r.reason?.message || String(r.reason); reasons[k] = (reasons[k] || 0) + 1; }
          console.warn(`[Mesh] 用户注册：成功 ${ok}、失败 ${rs.length - ok}（${Object.entries(reasons).map(([k, n]) => `${k} ×${n}`).join('，')}）`);
        });
      } catch (e: any) { console.warn('[Mesh] 用户注册失败:', e.message); }
    } else {
      console.log('[Mesh] 未配置 MESH_PLATFORM_URL/MESH_TOKEN，实例组网未启用');
    }


    // P2P 直连：v2.0.50 已停用（统一走官网/中继）。保留路由形状返回 410，让老客户端明白原因而不是 404。
    app.post('/api/mesh/p2p-connect', requireAuth, async (_req, res) => {
      res.status(410).json({ ok: false, error: 'P2P 直连已停用（v2.0.50 统一走官网/中继）', p2p: { ready: false, peers: {} } });
    });
  }
  }  // end of [FEATURE_PLATFORM] mesh block

  // ────────────────────────────────────────
  // 局域网社交 (LAN Social) — 同网段引擎自动发现 + ID 加好友 + 群组双聊天 + 多智能体
  // ────────────────────────────────────────
  // P3: LAN-RPC over Mesh 分发器 — 跨公网好友/群组同步（relay 已用 MESH_TOKEN 鉴权实例身份）
  setLanRpcHandler(async (rpcPath: string, rpcBody: any, fromMeshInstance: string) => {
    // 剥离可伪造字段，注入可信来源
    const body = { ...(rpcBody || {}) };
    delete body._requestIp;
    delete body._meshFromInstance;
    body._meshFromInstance = fromMeshInstance;
    // 注册对端 LAN↔Mesh 身份映射，供回执/群同步路由
    const fromLanId = body?.from?.instanceId || body?.group?.ownerInstance || body?.fromInstance || '';
    if (fromLanId && fromMeshInstance) {
      // [安全 2026-12-27 P1] 映射固定：已登记的 LAN↔Mesh 绑定拒绝冲突注册，
      // 防恶意实例伪造 from.instanceId 劫持他人 LAN 身份（trustOf 反查的锚点）。
      const prevByLan = getMeshPeer(fromLanId);
      const prevByMesh = resolveMeshRouteToLanId(fromMeshInstance);
      if ((prevByLan && prevByLan.meshRoute && prevByLan.meshRoute !== fromMeshInstance) || (prevByMesh && prevByMesh !== fromLanId)) {
        console.warn('[LAN-RPC][Security] 拒绝冲突的 Mesh 身份映射:', fromLanId, '↔', fromMeshInstance);
        return { error: '实例身份映射冲突，已拒绝' };
      }
      registerMeshPeer({ lanInstanceId: fromLanId, meshInstanceId: fromMeshInstance });
    }
    // [安全 2026-12-27 P1] 消息/密钥类 RPC 的 fromInstance 绑定到鉴权映射，不信请求体自报
    if (rpcPath === '/api/lan/peer/group-message' || rpcPath === '/api/lan/peer/private-message' || rpcPath === '/api/lan/peer/key-exchange') {
      const boundLanId = resolveMeshRouteToLanId(fromMeshInstance);
      if (!boundLanId) return { error: '无法解析发送方实例身份' };
      body.fromInstance = boundLanId;
    }
    // P3 安全门禁：relay 只鉴权了实例身份，不鉴权业务关系。
    // 群组类 RPC 必须由该群的远程成员实例发起，否则拒绝（防跨公网越权改群/注消息）。
    const gatedPaths = new Set([
      '/api/lan/peer/group-message',
      '/api/lan/peer/group-mode',
      '/api/lan/peer/group-member-added',
      '/api/lan/peer/group-invite-accepted',
      '/api/lan/peer/agent-invoke',
      '/api/lan/peer/group-deleted',
      '/api/lan/peer/group-member-left',
    ]);
    if (gatedPaths.has(rpcPath)) {
      const gid = String(body?.groupId || '');
      if (!lanSocial.isMeshPeerAllowed(rpcPath, gid, fromMeshInstance)) {
        console.warn('[LAN-RPC][Security] 拒绝非群成员实例的 relay 调用:', rpcPath, 'groupId=', gid, 'from=', fromMeshInstance);
        return { error: '调用方不是该群成员实例，已拒绝' };
      }
    }
    switch (rpcPath) {
      case '/api/lan/peer/friend-request':
        return lanSocial.handleIncomingFriendRequest(body);
      case '/api/lan/peer/friend-accept': return lanSocial.handleFriendAccept(body);
      case '/api/lan/peer/group-invite': return lanSocial.handleGroupInvite(body);
      case '/api/lan/peer/group-message': return lanSocial.handleGroupMessage(body);
      case '/api/lan/peer/private-message': return lanSocial.handlePrivateMessage(body);
      case '/api/lan/peer/key-exchange': return lanSocial.handleKeyExchange(body);
      case '/api/lan/peer/group-mode': return lanSocial.handleGroupMode(body);
      case '/api/lan/peer/user-lookup': return lanSocial.handleUserLookup(body);
      case '/api/lan/peer/group-member-added': return lanSocial.handleGroupMemberAdded(body);
      case '/api/lan/peer/group-invite-accepted': return lanSocial.handleGroupInviteAccepted(body);
      case '/api/lan/peer/agent-invoke': return await lanSocial.handleAgentInvoke(body);
      case '/api/lan/peer/agent-grant-request': return createRemoteGrantRequest(body);
      case '/api/lan/peer/agent-grant-status': return readRemoteGrantStatus(body);
      case '/api/lan/peer/friend-remove': {
        const { userId, friendId } = body || {};
        if (!userId || !friendId) return { error: 'userId/friendId 必填' };
        // [安全 2026-12-27 P1] 只允许删除已存在的好友关系；friendId 是发送方 raw ID，按鉴权来源命名空间化；
        // notifyPeer=false 防 A↔B 回声循环
        const frFrom = String(resolveMeshRouteToLanId(fromMeshInstance) || body.fromInstance || '');
        const frAlias = frFrom ? xlanAlias(frFrom, String(friendId)) : String(friendId);
        if (!getFriendshipByPair(String(userId), frAlias)) return { error: '好友关系不存在，已拒绝' };
        const fn = (lanSocial as any).removeFriend;
        return fn ? await fn.call(lanSocial, String(userId), frAlias, false) : { error: 'removeFriend 不可用' };
      }
      case '/api/lan/peer/group-deleted': {
        const { groupId } = body || {};
        if (!groupId) return { error: 'groupId 必填' };
        // [安全 2026-12-27 P1] 仅群主实例可通知删群；notifyPeer=false 防回声
        const gdFrom = String(resolveMeshRouteToLanId(fromMeshInstance) || '');
        const gdGroup = getLanGroup(String(groupId));
        if (!gdGroup) return { error: '群组不存在' };
        if (gdFrom && String(gdGroup.owner_instance || '') !== gdFrom) return { error: '只有群主实例可通知删除群组' };
        const fn = (lanSocial as any).deleteGroup;
        return fn ? await fn.call(lanSocial, '', groupId, false) : { error: 'deleteGroup 不可用' };
      }
      case '/api/lan/peer/group-member-left': {
        const { groupId, userId } = body || {};
        if (!groupId || !userId) return { error: 'groupId/userId 必填' };
        // [安全 2026-12-27 P1] 退群者必须是已登记成员（raw/别名双匹配）；notifyPeer=false 防回声
        const glFrom = String(resolveMeshRouteToLanId(fromMeshInstance) || '');
        const glMembers = getLanGroupMembers(String(groupId)) as any[];
        const glAlias = glFrom ? xlanAlias(glFrom, String(userId)) : String(userId);
        const glRow = glMembers.find((m) => String(m.user_id) === String(userId) || String(m.user_id) === glAlias);
        if (!glRow) return { error: '该用户不是群成员，已拒绝' };
        const fn = (lanSocial as any).leaveGroup;
        return fn ? await fn.call(lanSocial, String(glRow.user_id), groupId, false) : { error: 'leaveGroup 不可用' };
      }
      default: return { error: `未知 LAN-RPC 路径: ${rpcPath}` };
    }
  });


  // 启动 UDP 发现（可用 LAN_DISCOVERY=off 关闭）
  if ((process.env.LAN_DISCOVERY || 'on').toLowerCase() !== 'off') {
    startLanDiscovery({
      port,
      version: (() => { try { return JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')).version || '0.0.0'; } catch { return '0.0.0'; } })(),
      dataDir,
      getUsers: getLocalLanUsers,
      discoveryPort: process.env.LAN_DISCOVERY_PORT ? Number(process.env.LAN_DISCOVERY_PORT) : undefined,
    });
  }

  // v5 修复: LAN 写操作身份绑定 — 本地免登录模式信任 body.userId；真实 JWT 强制使用登录身份，防伪造他人身份
  const lanUserId = (req: any, bodyUserId?: string): string | null => {
    const u = (req as any).user;
    if (!u) return null;
    const sid = String(u.sid || '');
    const isBootstrap = sid === 'admin-auto' || sid === 'platform-admin' || sid === 'admin-token' || u.sub === 'admin';
    if (isBootstrap) return bodyUserId || String(u.sub);
    return String(u.sub || u.numeric_id || '');
  };
  // [安全 2026-12-28 P1] 本机操作者通道（免登录/ADMIN_TOKEN/平台管理员）：本机 DB 的所有者，可管理本机全部群组；
  // 普通登录用户（JWT sub）一律不是 operator，必须按群成员/群主身份鉴权。
  const lanIsOperator = (req: any): boolean => {
    const u = (req as any).user;
    if (!u) return false;
    const sid = String(u.sid || '');
    return sid === 'admin-auto' || sid === 'platform-admin' || sid === 'admin-token' || u.sub === 'admin';
  };

  // v2.0.50 #2 官网社交中心：从请求里取官网 token（body 里的 hubToken 优先，其次 Authorization 头）缺省回落 .env 绑定值
  const hubUserTokenFromReq = (req: any): string => {
    const bt = req?.body?.hubToken || req?.query?.hubToken || '';
    if (bt) return String(bt);
    const auth = String(req?.headers?.authorization || '').replace(/^Bearer\s+/i, '').trim();
    if (auth && auth.length > 20) return auth;
    return hubUserToken();
  };

  // ── 前端用：状态 / 邻居 / 搜索 ──
  app.get('/api/lan/status', requireAuth, (_req, res) => {
    res.json({ ok: true, ...getLanSelfInfo(), socialChannel: LAN_SOCIAL_CHANNEL });
  });

  app.get('/api/lan/peers', requireAuth, (_req, res) => {
    const peers = getLanPeers().map((p) => ({
      instanceId: p.instanceId, lanIp: p.lanIp, port: p.port, version: p.version, lastSeen: p.lastSeen,
      users: p.users.map((u) => ({ numericId: u.numericId, displayName: u.displayName, userId: u.id, agentId: u.agentId })),
    }));
    res.json({ ok: true, peers, count: peers.length });
  });

  // ── 2026-12-22 统一 ID：按数字 ID / 邮箱精确定位唯一账号 ──
  // 设计：ID 必须只有一个 —— 每个账号全站只有一个 numeric_id，这两个端点只返回「唯一」的那一条。
  // 供加好友/搜索：用户可输入 ID、邮箱、用户名，但最终都解析成 numeric_id 再建立关系。
  app.get('/api/lan/user-by-id', requireAuth, (req, res) => {
    try {
      const nid = Number(req.query.numericId || req.query.numeric_id || 0);
      if (!Number.isFinite(nid) || nid <= 0) return res.status(400).json({ ok: false, error: '无效的数字 ID' });
      const row: any = getDB().prepare('SELECT id, numeric_id, display_name FROM users WHERE numeric_id = ?').get(nid);
      if (!row) return res.status(404).json({ ok: false, error: '用户不存在' });
      const me: any = (req as any).user || {};
      res.json({
        ok: true,
        user: {
          numericId: Number(row.numeric_id),
          displayName: row.display_name || `用户${row.numeric_id}`,
          userId: String(row.id),
          isSelf: String(row.id) === String(me.sub || me.id || '') || String(row.numeric_id) === String(me.numeric_id ?? ''),
        },
      });
    } catch (err: any) { res.status(500).json({ ok: false, error: err.message }); }
  });

  app.get('/api/lan/user-by-email', requireAuth, (req, res) => {
    try {
      const em = String((req.query.email as string) || '').trim().toLowerCase();
      if (!em || !em.includes('@')) return res.status(400).json({ ok: false, error: '无效的邮箱' });
      const row: any = getDB().prepare('SELECT id, numeric_id, display_name FROM users WHERE lower(email) = ?').get(em);
      if (!row) return res.status(404).json({ ok: false, error: '用户不存在' });
      const me: any = (req as any).user || {};
      res.json({
        ok: true,
        user: {
          numericId: Number(row.numeric_id),
          displayName: row.display_name || `用户${row.numeric_id}`,
          userId: String(row.id),
          isSelf: String(row.id) === String(me.sub || me.id || '') || String(row.numeric_id) === String(me.numeric_id ?? ''),
        },
      });
    } catch (err: any) { res.status(500).json({ ok: false, error: err.message }); }
  });

  // 全站用户搜索：公开部署下（单实例几千~几万用户）所有注册用户都必须能互相搜到。
  // 旧实现只搜「本机 LAN 用户 + 在线邻居」，同一台服务器上的其他注册用户根本搜不到
  // → 表现为「加不了好友」。现在以本实例用户表为主，LAN/Mesh 邻居作为补充。
  // 隐私：只返回 numericId/displayName/userId/isSelf，不返回 email/status。
  app.get('/api/lan/search', requireAuth, async (req, res) => {
    try {
      const q = String((req.query.q as string) || '').trim().slice(0, 64);
      const me: any = (req as any).user || {};
      const myId = String(me.sub || me.id || '');
      const myNid = String(me.numeric_id || '');
      if (!q) return res.json({ ok: true, results: [] });

      // ── v2.0.50 #2 官网社交中心：搜人先问官网（全网唯一账号，不会出现「同号三条」）──
      // 2026-12-22 统一 ID：官网模式下发号唯一（numeric_id），搜人先按「数字 ID 精确」或「邮箱精确」定位唯一账号；
      // 只有按数字 ID/邮箱 定不到时才按昵称模糊搜（结果仍按 numeric_id 去重）。
      if (accountHubEnabled()) {
        try {
          const tok = hubUserTokenFromReq(req);
          const toResult = (u: any) => ({
            numericId: Number(u.numericId ?? u.numeric_id ?? 0),
            displayName: u.displayName || u.display_name || u.username || '',
            userId: String(u.userId || u.id || ''),
            instanceId: '',
            local: false,
            source: 'hub',
            isSelf: String(u.userId || '') === myId || String(u.numericId ?? u.numeric_id ?? '') === myNid,
          });
          // (1) 纯数字 → 按唯一 numeric_id 精确查
          if (/^\d+$/.test(q)) {
            const exact = await hubUserByNumericId(Number(q), { token: tok });
            if (exact.ok && exact.user) return res.json({ ok: true, results: [toResult(exact.user)], total: 1, source: 'hub' });
            return res.json({ ok: true, results: [], total: 0, source: 'hub' });
          }
          // (2) 邮箱形态 → 按邮箱精确查唯一账号
          if (q.includes('@')) {
            const exact = await hubUserByEmail(q, { token: tok });
            if (exact.ok && exact.user) return res.json({ ok: true, results: [toResult(exact.user)], total: 1, source: 'hub' });
            return res.json({ ok: true, results: [], total: 0, source: 'hub' });
          }
          // (3) 昵称模糊搜：按 numeric_id 去重，一个号只返回一条
          const hub = await hubSearchUsers(q, { token: tok });
          if (hub.ok && Array.isArray(hub.results)) {
            const seenNid = new Set<string>();
            const results = hub.results.map(toResult).filter((r: any) => {
              const k = String(r.numericId || r.userId);
              if (!k || seenNid.has(k)) return false;
              seenNid.add(k);
              return true;
            });
            return res.json({ ok: true, results, total: results.length, source: 'hub' });
          }
        } catch (he: any) { console.warn('[AccountHub] 官网搜索失败，回退本机搜索:', he?.message || he); }
      }

      const results: any[] = [];
      const seen = new Set<string>();
      const push = (r: any) => {
        // 2026-12-22 统一 ID：同一 numeric_id 只保留第一条（一个账号只能出现一次）
        // 2026-12-25 修复：去重键必须带「来源实例」。本机用户与 LAN/Mesh 邻居的数字号
        // 各自从 10000 起，跨实例撞号是常态；旧键在没有 instanceId 时（本机用户）都退化成
        // `:10007`，会把邻居那一份整条丢掉 → 用户搜「另一台机器上同号的人」只看到自己。
        const k = `${String(r.instanceId || (r.local ? '@local' : '@remote'))}:${String(r.numericId ?? r.userId)}`;
        if (seen.has(k)) return;
        seen.add(k);
        results.push(r);
      };

      // 1) 本实例用户（主力）：按数字 ID / 邮箱 / 昵称搜，最多 50 条
      // 2026-12-22：邮箱输入改走 getUserByEmail 精确定位（searchUsers 只匹配昵称/ID）
      let rows: any[] = [];
      if (q.includes('@')) {
        try { const u = (db as any).getUserByEmail?.(q); if (u) rows = [u]; } catch { rows = []; }
      } else {
        try { rows = db.searchUsers(q, 50) as any[]; } catch { rows = []; }
      }
      for (const u of rows) {
        if (!u || u.numeric_id == null) continue;
        const isSelf = String(u.id) === myId || String(u.numeric_id) === myNid;
        push({
          numericId: Number(u.numeric_id),
          displayName: u.display_name || (`用户${u.numeric_id}`),
          userId: String(u.id),
          isSelf,
          local: true,
          source: 'server',
          instanceId: '',
        });
      }

      // 2) LAN 邻居 / Mesh 目录补充（跨引擎互通时仍然可用）
      try {
        for (const r of (lanSocial.search(q) || []) as any[]) {
          // 2026-12-25 修复：邻居条目不能用「数字号等于我」来判自己——跨实例撞号是常态，
          // 旧写法 `r.local && String(r.numericId) === myNid` 对 local 为 false 的邻居虽然不会命中，
          // 但仍补一层：非本机条目一律不算自己（除非 userId 同为我的 id，这几乎不会发生）。
          const isSelf = r.local ? (String(r.userId) === myId || String(r.numericId) === myNid) : false;
          push({ ...r, isSelf, source: r.local ? 'server' : 'lan' });
        }
      } catch { /* LAN 未启用时忽略 */ }

      // 3) Mesh 目录（跨公网/跨网段）：LAN 发现被关掉或不同网段时，仍能按数字 ID 搜到对端用户。
      //    2026-12-25 修复：用户能搜到人却加不上 → 根因之一就是「搜索只找 LAN 邻居」，
      //    跨公网时列表为空；而加好友走的是 Mesh 目录。两者口径必须一致。
      if (/^\d+$/.test(q)) {
        try {
          const mu = await findMeshUserByNumericId(Number(q));
          if (mu && String(mu.instanceId) !== String(getLanInstanceId())) {
            // 2026-12-25 修复：Mesh 目录里的对端用户同样不能用「数字号等于我」判自己——
            // 跨实例撞号时会把邻居显示成「我自己」，按钮变成不可点。远端一律不算自己。
            const isSelf = false;
            push({
              numericId: Number(mu.numericId), displayName: mu.displayName || `用户${mu.numericId}`,
              userId: String(mu.userId), instanceId: String(mu.instanceId),
              local: false, isSelf, source: 'mesh',
            });
          }
        } catch { /* Mesh 未启用时忽略 */ }
      }

      res.json({ ok: true, results, total: results.length });
    } catch (err: any) { res.status(500).json({ ok: false, error: err.message }); }
  });

  // ── 全局用户搜索：按数字 ID 或用户名搜索 ──
  app.get('/api/users/search', requireAuth, async (req, res) => {
    try {
      const q = (req.query.q as string || '').trim();
      if (!q) return res.json({ ok: true, results: [] });
      const platformApiUrl = (globalThis as any).__platformApiUrl || '';
      const platformAdminToken = (globalThis as any).__platformAdminToken || '';
      let platformResults: any[] = [];
      // 优先从平台搜索用户
      if (platformApiUrl && platformAdminToken) {
        try {
          const resp = await fetchPlatform(`${platformApiUrl}/api/admin/search?q=${encodeURIComponent(q)}&token=${platformAdminToken}`);
          const d = await resp.json() as any;
          if (d.ok && d.results) {
            // S8 修复(活路由)：不再向任意登录用户返回 email/status/points/created_at（防邮箱枚举/隐私泄露）
            platformResults = d.results.map((u: any) => ({
              numericId: u.id,
              displayName: u.username,
              userId: String(u.id),
              online: (u.status || 'active') !== 'offline' && (u.status || 'active') !== 'inactive',
              source: 'platform',
            }));
          }
        } catch (e: any) {
          console.warn('[Platform] 用户搜索失败，回退本地:', e.message);
        }
      }
      // 本地数据库搜索（补充平台未覆盖的本地用户）
      const raw = getDB();
      const localResults: any[] = [];
      const nid = parseInt(q);
      if (!isNaN(nid)) {
        const s1 = raw.prepare('SELECT id, numeric_id, display_name, email, status, created_at FROM users WHERE numeric_id = ?');
        s1.bind([nid]);
        if (s1.step()) { localResults.push(s1.getAsObject()); }
        s1.free();
      }
      const s2 = raw.prepare('SELECT id, numeric_id, display_name, email, status, created_at FROM users WHERE display_name LIKE ? OR id LIKE ? OR email LIKE ? LIMIT 20');
      s2.bind([`%${q}%`, `%${q}%`, `%${q}%`]);
      while (s2.step()) {
        const row = s2.getAsObject();
        if (!localResults.find(r => r.id === row.id)) localResults.push(row);
      }
      s2.free();
      // 局域网邻居中的用户搜索
      const lanResults: any[] = [];
      for (const peer of getLanPeers()) {
        for (const u of peer.users) {
          if (String(u.numericId) === q || (u.displayName || '').includes(q)) {
            lanResults.push({
              numericId: u.numericId,
              displayName: u.displayName,
              userId: u.id,
              lanIp: peer.lanIp,
              port: peer.port,
              source: 'lan',
            });
          }
        }
      }
      // 合并结果，去重（平台优先）
      const platformIds = new Set(platformResults.map((r: any) => String(r.numericId)));
      const localFiltered = localResults
        .filter((r: any) => !platformIds.has(String(r.numeric_id)))
        .map((r: any) => ({
          // S8 修复(活路由)：不再返回 email/status/created_at（防邮箱枚举/隐私泄露）
          numericId: r.numeric_id, displayName: r.display_name,
          userId: r.id, online: r.status === 'online', source: 'local',
        }));
      const results = [...platformResults, ...localFiltered, ...lanResults];
      res.json({ ok: true, results });
    } catch (err: any) { res.status(500).json({ ok: false, error: err.message }); }
  });

  // ── 前端用：好友 ──
  // ===== FIX-20261228-social-consent: 社交隐私设置（好友验证 / 入群邀请同意）=====
  // 身份只认登录态 lanUserId(req)，不接受 body/query 自报 userId，防止改他人设置。
  app.get('/api/lan/privacy-settings', requireAuth, (req, res) => {
    const userId = lanUserId(req);
    if (!userId) return res.status(401).json({ error: '未登录' });
    const s = getUserPrivacySettings(String(userId));
    res.json({ ok: true, settings: { allowStrangerFriend: s.allowStrangerFriend, allowGroupPull: s.allowGroupPull } });
  });

  app.post('/api/lan/privacy-settings', requireAuth, (req, res) => {
    const userId = lanUserId(req);
    if (!userId) return res.status(401).json({ error: '未登录' });
    const { allowStrangerFriend, allowGroupPull } = req.body || {};
    const patch: { allowStrangerFriend?: boolean; allowGroupPull?: boolean } = {};
    if (typeof allowStrangerFriend === 'boolean') patch.allowStrangerFriend = allowStrangerFriend;
    if (typeof allowGroupPull === 'boolean') patch.allowGroupPull = allowGroupPull;
    const s = setUserPrivacySettings(String(userId), patch);
    res.json({ ok: true, settings: { allowStrangerFriend: s.allowStrangerFriend, allowGroupPull: s.allowGroupPull } });
  });

  app.post('/api/lan/friend-request', requireAuth, async (req, res) => {
    try {
      // v2.0.11: 优先使用 body 中的 fromUserId（前端传的是本地用户ID），
      // 仅在 body 没有时才从 JWT 中取。之前优先取 JWT sub 导致 auto-admin
      // 模式下 fromUserId 恒为 'admin'，好友申请记错发送者，接收方看不到申请。
      const { fromUserId: bodyFromUserId, toNumericId, message, instanceId: bodyInstanceId } = req.body || {};
      // 如果 JWT 是 auto-admin 回退模式（sid=admin-auto/admin-token），不用 admin 作为 fromUserId
      
      const selfId = lanUserId(req, bodyFromUserId) || '';
      const _bs = (() => { const u: any = (req as any).user || {}; const sid = String(u.sid || ''); return sid === 'admin-auto' || sid === 'platform-admin' || sid === 'admin-token' || u.sub === 'admin'; })();
      if (bodyFromUserId && !_bs && String(bodyFromUserId) !== String(selfId)) {
        return res.status(403).json({ error: '\u4e0d\u80fd\u4ee5\u4ed6\u4eba\u8eab\u4efd\u53d1\u8d77\u597d\u53cb\u7533\u8bf7' });
      }
      const fromUserId = selfId;
      if (!fromUserId || !toNumericId) return res.status(400).json({ error: 'fromUserId 和 toNumericId 必填' });

      // ── 2026-12-22 统一 ID：加好友入口支持「数字 ID / 邮箱 / 用户名」三种输入，
      //    但无论是哪种，最终都解析成唯一的 numeric_id 再走好友申请（ID 必须只有一个）。
      let resolvedToNumericId = Number(toNumericId);
      const _rawTo = String(toNumericId).trim();
      if (!/^\d+$/.test(_rawTo)) {
        // 非纯数字：当作邮箱或用户名，先在官网/本机查唯一账号
        let resolvedUser: any = null;
        if (accountHubEnabled()) {
          try {
            const tok = hubUserTokenFromReq(req);
            if (_rawTo.includes('@')) {
              const r = await hubUserByEmail(_rawTo, { token: tok });
              if (r.ok && r.user) resolvedUser = r.user;
            } else {
              const r = await hubSearchUsers(_rawTo, { token: tok });
              if (r.ok && Array.isArray(r.results)) {
                // 先精确匹配昵称，再取第一条（结果按 numeric_id 唯一）
                const exact = r.results.find((u: any) => String(u.displayName || u.display_name || '') === _rawTo);
                resolvedUser = exact || r.results[0] || null;
              }
            }
          } catch (he: any) { console.warn('[AccountHub] 加好友解析目标账号失败:', he?.message || he); }
        }
        if (!resolvedUser) {
          try {
            const byEmail = _rawTo.includes('@') ? (db as any).getUserByEmail?.(_rawTo) : null;
            const localUser = byEmail || ((db as any).getUserByDisplayName?.(_rawTo)) || null;
            if (localUser) resolvedUser = { numericId: localUser.numeric_id, numeric_id: localUser.numeric_id, displayName: localUser.display_name, userId: localUser.id };
          } catch { /* ignore */ }
        }
        if (!resolvedUser || !Number(resolvedUser.numericId ?? resolvedUser.numeric_id)) {
          return res.status(404).json({ error: '未找到该用户（请用数字 ID、邮箱或用户名）', code: 'user_not_found' });
        }
        resolvedToNumericId = Number(resolvedUser.numericId ?? resolvedUser.numeric_id);
        if (!Number.isFinite(resolvedToNumericId) || resolvedToNumericId <= 0) {
          return res.status(404).json({ error: '未找到该用户（请用数字 ID、邮箱或用户名）', code: 'user_not_found' });
        }
      }
      const _toNid = resolvedToNumericId;

      // ── v2.0.50 #2 官网社交中心：好友关系以官网为权威源（全网唯一账号，不会同号误判）──
      if (accountHubEnabled()) {
        try {
          const hub = await hubFriendRequest(fromUserId, _toNid, message || '', { token: hubUserTokenFromReq(req) });
          if (hub && hub.ok) {
            return res.json({ ...hub, toNumericId: _toNid, source: 'hub' });
          }
          console.warn('[AccountHub] 官网好友申请失败，回退本机/LAN:', hub?.error || hub);
        } catch (he: any) { console.warn('[AccountHub] 官网好友申请异常，回退本机:', he?.message || he); }
      }

      // ── 同实例优先（公开部署最常见）：对方就是本服务器的注册用户 ──
      // 旧实现直接走 lanSocial.sendFriendRequest()，它只认「LAN 邻居在线」，
      // 同一台服务器上的其他注册用户永远找不到 → 几万用户的公开站根本加不了好友。
      try {
        const me = db.getUser(fromUserId);
        // 公开部署几万用户：不能 listUsers() 全表拉取，按数字 ID 定点查（走 idx_users_numeric_id）
        const target = (() => {
          try {
            const hit = (db.searchUsers(String(_toNid), 5) as UserListRow[]).find((u) => Number(u.numeric_id) === Number(_toNid));
            return hit ? db.getUser(hit.id) : undefined;
          } catch { return undefined; }
        })();
        const resolved = target
          ? { sameInstance: String(target.id) !== String(me?.id || ''), isSelf: String(target.id) === String(me?.id || ''), target }
          : { sameInstance: false, isSelf: false, target: undefined };
        // 2026-12-20 修复：跨实例时数字 ID 会撞号（两台实例首个用户都从 10001 起），
        // 此时按 numericId 在本地查到的"自己"并不是申请目标 → isSelf 必须让位于 remote-instance 判断。
        const _targetRemoteInstance = !!bodyInstanceId && bodyInstanceId !== getLanInstanceId();
        if (resolved.isSelf && !_targetRemoteInstance) return res.status(400).json({ error: '不能添加自己为好友' });
        if (resolved.sameInstance && resolved.target && me && !_targetRemoteInstance) {
          const r = pairAndCreateRoom({
            sendFriendRequest: (f, t, m) => db.sendFriendRequest(f, t, m),
            respondFriendRequest: (rid, act) => db.respondFriendRequest(rid, act),
            getUser: (u) => db.getUser(u) as any,
            createChat: (id, type, ws, nm) => db.createChat(id, type, ws, nm),
            addParticipant: (id, chatId, userId, agentId, role) => db.addParticipant(id, chatId, userId, agentId, role),
            getFriendshipByPair: (a, b) => db.getFriendshipByPair(a, b),
          }, me as any, resolved.target, message || '', {
            // FIX-20261228-social-consent: 不再默认自动接受 —— 仅当接收方显式开启「允许陌生好友申请」才自动通过；
            // 否则保持 pending，由接收方在「新朋友」里手动验证（防骚扰/冒充强加好友）。
            autoAccept: getUserPrivacySettings(String(resolved.target.id)).allowStrangerFriend,
          });
          if (!r.ok) return res.status(400).json({ error: r.error });
          // 通知被加的一方（在线时立刻在「新朋友」里看到）
          try {
            broadcast({
              type: 'lan.friend.request', chatId: LAN_SOCIAL_CHANNEL,
              from: { userId: String(me.id), numericId: me.numeric_id, displayName: me.display_name },
              toUserId: String(resolved.target.id), message: message || '', requestId: r.requestId,
              status: r.status, timestamp: Date.now(),
            });
          } catch { /* ignore */ }
          return res.json({ ok: true, local: true, sameInstance: true, status: r.status, requestId: r.requestId, chatId: r.chatId });
        }
      } catch (e: any) {
        console.warn('[friends] 同实例好友处理失败，回退 LAN:', e?.message || e);
      }

      let r: any;
      try {
        r = await lanSocial.sendFriendRequest(fromUserId, _toNid, message || '', bodyInstanceId || undefined);
      } catch (e: any) {
        console.warn('[friends] 跨实例好友申请失败:', e?.message || e);
        return res.status(400).json({ ok: false, error: e?.message || '好友申请发送失败' });
      }
      // 2026-12-18 修复：跨实例申请成功时，除对端引擎落库外，本机也记一条 outgoing pending，
      // 否则前端只看到「已发送」但本机 friend-requests 的 outgoing 为空 → 状态显示「等待验证」却查不到记录。
      try {
        // 2026-12-25 修复：跨实例撞号（对方在本机有同号用户，甚至就是自己）时，
        // db.sendFriendRequest 的两个参数会被解析成同一个 id → 返回「不能添加自己为好友」，
        // 本机 outgoing 记录直接丢失（日志刷 `[friends] 本机 outgoing 记录失败: 不能添加自己为好友`），
        // 前端搜到的人一直显示「添加」而不是「等待验证」。
        // 正确做法：给对方写一条 **跨实例别名**（xlan:<instanceId>:<userId>）的 remote 占位记录，
        // 别名全局唯一，既不会撞到本机的同号用户，也方便接受回执精确匹配（见 lan-social 的 S7）。
        const _inst = bodyInstanceId || (r && r.instanceId) || '';
        const _me = db.getUser(fromUserId);
        if (_inst && _inst !== getLanInstanceId()) {
          const _alias = `xlan:${_inst}:${_toNid}`;
          // 先登记远端身份，sendFriendRequest 才认「对方存在」（否则会被判成「对方用户不存在」）
          try {
            const _mu = await findMeshUserByNumericId(Number(_toNid));
            upsertLanRemoteIdentity({
              userId: _alias, instanceId: _inst,
              numericId: Number(_toNid),
              displayName: (_mu && _mu.displayName) || `用户${_toNid}`,
              agentId: _mu && 'agentId' in _mu ? String((_mu as { agentId?: string }).agentId || '') || undefined : undefined,
            });
          } catch { /* ignore */ }
          const _lr = db.sendFriendRequest(fromUserId, _alias, message || '');
          if (_lr && _lr.error && !/已发送|已经是好友/.test(String(_lr.error))) console.warn('[friends] 本机 outgoing(跨实例) 记录失败:', _lr.error);
        } else if (_me) {
          const _t = (db.searchUsers(String(_toNid), 5) as UserListRow[]).find((u) => Number(u.numeric_id) === Number(_toNid));
          if (_t && String(_t.id) !== String(fromUserId)) {
            const _lr = db.sendFriendRequest(fromUserId, _t.id, message || '');
            if (_lr && _lr.error && !/已发送|已经是好友/.test(String(_lr.error))) console.warn('[friends] 本机 outgoing 记录失败:', _lr.error);
          }
        }
      } catch (e: any) { console.warn('[friends] 本机 outgoing 记录异常:', e?.message || e); }
      // 2026-12-18 诊断：把跨实例申请的结果打出来，便于定位「显示等待验证但对方收不到」。
      console.log('[friends] cross-instance friend-request result:', JSON.stringify({ toNumericId: _toNid, instanceId: bodyInstanceId || null, ok: r && r.ok, error: r && r.error, requestId: r && r.requestId }));
      res.json(r);
    } catch (err: any) { res.status(400).json({ error: err.message }); }
  });

  app.get('/api/lan/friend-requests', requireAuth, async (req, res) => {
    const userId = lanUserId(req, req.query.userId as string) || '';
    // v2.0.50 #2 官网社交中心：好友请求以官网为准
    if (accountHubEnabled()) {
      try {
        const hub = await hubFriendRequests(userId, { token: hubUserTokenFromReq(req) });
        if (hub.ok) return res.json({ ...hub, source: 'hub' });
        console.warn('[AccountHub] 官网好友请求拉取失败，回退本机:', hub.error);
      } catch (he: any) { console.warn('[AccountHub] 官网好友请求异常，回退本机:', he?.message || he); }
    }
    res.json({ ok: true, ...lanSocial.friendRequests(userId) });
  });

  app.post('/api/lan/friend-respond', requireAuth, async (req, res) => {
    try {
      const { requestId, action } = req.body || {};
      if (!requestId || !action) return res.status(400).json({ error: 'requestId 和 action 必填' });
      const _selfId = lanUserId(req, (req.body || {}).userId) || '';
      // v2.0.50 #2 官网社交中心：同意/拒绝以官网为准
      if (accountHubEnabled()) {
        try {
          const hub = await hubFriendRespond(String(requestId), action === 'accept' ? 'accept' : 'reject', _selfId, { token: hubUserTokenFromReq(req) });
          if (hub.ok) return res.json({ ...hub, source: 'hub' });
          console.warn('[AccountHub] 官网处理好友申请失败，回退本机:', hub.error);
        } catch (he: any) { console.warn('[AccountHub] 官网处理好友申请异常，回退本机:', he?.message || he); }
      }
      const _u: any = (req as any).user || {};
      const _sid = String(_u.sid || '');
      const _bs2 = _sid === 'admin-auto' || _sid === 'platform-admin' || _sid === 'admin-token' || _u.sub === 'admin';
      if (!_bs2) {
        const _box: any = (lanSocial.friendRequests as any)(_selfId) || {};
        const _all: any[] = [...(_box.incoming || []), ...(_box.pendingIncoming || [])];
        const _mine = _all.some((x: any) => String(x.id || x.requestId) === String(requestId));
        if (!_mine) return res.status(403).json({ error: '\u65e0\u6743\u5904\u7406\u8be5\u597d\u53cb\u7533\u8bf7' });
      }
      const r = await lanSocial.respondFriendRequest(requestId, action);
      res.json(r);
    } catch (err: any) { res.status(400).json({ error: err.message }); }
  });

  app.get('/api/lan/friends', requireAuth, async (req, res) => {
    const userId = lanUserId(req, req.query.userId as string) || '';
    // v2.0.50 #2 官网社交中心：好友列表以官网为准
    if (accountHubEnabled()) {
      try {
        const hub = await hubFriendList(userId, { token: hubUserTokenFromReq(req) });
        if (hub.ok) return res.json({ ...hub, source: 'hub' });
        console.warn('[AccountHub] 官网好友列表拉取失败，回退本机:', hub.error);
      } catch (he: any) { console.warn('[AccountHub] 官网好友列表异常，回退本机:', he?.message || he); }
    }
    res.json({ ok: true, friends: lanSocial.friends(userId) });
  });

  // ── 前端用：群组 ──
  app.post('/api/lan/group-create', requireAuth, async (req, res) => {
    try {
      const { name, memberNumericIds, memberIds, chatMode } = req.body || {};
      const ownerUserId = lanUserId(req, req.body?.ownerUserId);
      if (!ownerUserId || !name) return res.status(401).json({ error: '未登录或身份无效' });
      const owner = db.getUser(ownerUserId);
      if (!owner) return res.status(401).json({ error: '未登录或身份无效' });
      // FIX-20261220-group-member-alias: 跨实例数字号必然撞号（各实例数字号/用户号都自 10000 起自增），
      // 新增 memberIds 支持传跨实例别名 xlan:<instanceId>:<userId>；memberNumericIds 保留做老前端兼容。
      const aliasRefs: string[] = Array.isArray(memberIds)
        ? memberIds.filter((x: any) => x !== null && x !== undefined && String(x) !== '').map((x: any) => String(x))
        : [];
      const nidList: number[] = Array.isArray(memberNumericIds) ? memberNumericIds.map(Number) : [];
      const refs: Array<string | number> = [...aliasRefs, ...nidList];
      const hasAlias = aliasRefs.some((r) => r.startsWith('xlan:'));

      // 公开部署（单实例几千~几万用户）：所有成员都是本服务器用户时，
      // 直接服务端建群，不依赖 LAN 邻居在线 —— 旧实现会抛「未找到在线邻居」。
      // 成员用数字 ID 定点查（idx_users_numeric_id），不做 listUsers() 全表扫描。
      try {
        const nids = Array.from(new Set([Number(owner.numeric_id), ...nidList.filter((n) => Number.isFinite(n))]));
        const found = nids.map((n) => (db.searchUsers(String(n), 5) as any[]).find((u) => Number(u.numeric_id) === n))
          .filter(Boolean)
          .map((u) => db.getUser(u.id) || u);
        if (!hasAlias && found.length === nids.length && found.length > 0) {
          // FIX-20261228-social-consent: 只有显式开启「允许被拉群」的用户才直接入群；
          // 其余成员落「待接受」邀请，本人接受后才进群（防未经同意被拉群）。
          const directAddNids = found
            .filter((m) => String(m.id) !== String(owner.id) && getUserPrivacySettings(String(m.id)).allowGroupPull)
            .map((m) => Number(m.numeric_id));
          const g = createSameInstanceGroup(
            {
              createChat: (id, type, ws, nm) => db.createChat(id, type, ws, nm),
              addParticipant: (id, chatId, userId, agentId, role) => db.addParticipant(id, chatId, userId, agentId, role),
              getUser: (u) => db.getUser(u) as any,
            },
            owner as any,
            String(name),
            nidList,
            found as any[],
            { directAddNids },
          );
          if (g) {
            // 2026-12-22 FIX：同实例建群只写了 chats/participants，没写 lan_groups/lan_group_members →
            // 前端「群组」页（/api/lan/groups）看不到刚建的群、/api/lan/group?groupId=team-xxx 404、
            // 邀请/退出/删除（lanSocial.deleteGroup/leaveGroup/inviteToGroup）全部报「群组不存在」。
            // 这里把群落回 lan_groups 表，并补上本实例成员行。该群不是 LAN 群，不会触发跨实例同步。
            try {
              createLanGroup(String(g.chatId), String(g.name), getLanInstanceId(), chatMode || 'free');
              // FIX-20261228-social-consent: 成员表只写群主 + 允许直拉的用户；受邀者接受邀请后才入群
              const directRows = found.filter((m) => String(m.id) === String(owner.id) || directAddNids.includes(Number(m.numeric_id)));
              for (const m of directRows) {
                addLanGroupMember(
                  String(g.chatId),
                  String(m.id),
                  Number(m.numeric_id) || 0,
                  String(m.display_name || m.id),
                  getLanInstanceId(),
                  Number(m.numeric_id) === Number(owner.numeric_id) ? 'owner' : 'member',
                  m.agent_id || undefined,
                );
              }
            } catch (le: any) { console.warn('[group-create] 同实例群写入 lan_groups 失败:', le?.message || le); }
            // FIX-20261228-social-consent: 为未允许直拉的成员落「待接受」邀请（与跨实例群邀请同一套流程）
            const pendingInvites: any[] = [];
            for (const m of g.invitedMembers) {
              try {
                const existing = getLanGroupInviteByGroup(String(g.chatId), String(m.id));
                if (existing && existing.status === 'pending') {
                  pendingInvites.push({ userId: String(m.id), numericId: Number(m.numeric_id), displayName: String(m.display_name || m.id), inviteId: existing.id });
                  continue;
                }
                const inviteId = `invite-${g.chatId}-${m.id}-${Date.now()}`;
                saveLanGroupInvite({
                  id: inviteId,
                  groupId: String(g.chatId),
                  groupName: String(g.name),
                  ownerInstance: getLanInstanceId(),
                  ownerUserId: String(owner.id),
                  invitedUserId: String(m.id),
                  invitedUserNumericId: Number(m.numeric_id) || 0,
                  inviterName: String(owner.display_name || owner.id),
                  groupDef: {
                    group: { id: g.chatId, name: g.name, ownerInstance: getLanInstanceId(), chatMode: chatMode || 'free' },
                    members: [{ instanceId: getLanInstanceId(), userId: String(owner.id), numericId: Number(owner.numeric_id), displayName: String(owner.display_name || owner.id), role: 'owner' }],
                  },
                });
                pendingInvites.push({ userId: String(m.id), numericId: Number(m.numeric_id), displayName: String(m.display_name || m.id), inviteId });
                broadcast({ type: 'lan.group.invite.pending', chatId: LAN_SOCIAL_CHANNEL, inviteId, groupId: g.chatId, groupName: g.name, inviterName: String(owner.display_name || owner.id), invitedUserId: String(m.id), timestamp: Date.now() });
              } catch (ie) { console.warn('[group-create] 落群邀请失败:', (ie as Error)?.message || ie); }
            }
            try { broadcast({ type: 'lan.group.created', chatId: LAN_SOCIAL_CHANNEL, groupId: g.chatId, name: g.name, timestamp: Date.now() }); } catch { /* ignore */ }
            // 注意：不回传 invitedMembers 原始用户行（含邮箱等敏感列），只回安全摘要
            const { invitedMembers: _invitedRows, ...gPub } = g;
            return res.json({ ...gPub, chatMode: chatMode || 'free', invitedCount: pendingInvites.length, pendingInvites });
          }
        }
      } catch (e: any) {
        console.warn('[group-create] 同实例建群失败，回退 LAN:', e?.message || e);
      }

      const r = await lanSocial.createGroup(ownerUserId, name, refs.length ? refs : nidList, chatMode || 'free');
      res.json(r);
    } catch (err: any) { res.status(400).json({ error: err.message }); }
  });

  // P1: 邀请好友加入已有群组
  app.post('/api/lan/group-invite-member', requireAuth, async (req, res) => {
    try {
      const { groupId, memberNumericIds, memberIds } = req.body || {};
      const byUserId = lanUserId(req, req.body?.userId);
      if (!byUserId || !groupId) return res.status(401).json({ error: '未登录或身份无效' });
      // [安全 2026-12-28 P1] 邀请人必须是群成员（防任一登录用户把任意人拉进任意群 / 落待接受邀请）；本机 operator 例外
      if (!lanIsOperator(req) && !lanSocial.isGroupMember(String(groupId), byUserId)) return res.status(403).json({ error: '你不是该群成员，无法邀请' });
      const allRefs: Array<string | number> = [...(Array.isArray(memberIds) ? memberIds.map((x) => String(x)) : []), ...(Array.isArray(memberNumericIds) ? memberNumericIds.map(Number) : [])];
      // FIX-20261228-social-consent: 本实例用户未开启「允许被拉群」→ 不直接入群，改落「待接受」邀请；
      // 跨实例别名/远程数字 ID 仍走 lanSocial.inviteToGroup（对端引擎自有邀请确认流程）。
      const directRefs: Array<string | number> = [];
      const localInvitees: any[] = [];
      const grp = getLanGroup(String(groupId));
      const existingMembers = (getLanGroupMembers(String(groupId)) as any[]) || [];
      const memberKeys = new Set(existingMembers.map((m) => `${String(m.instance_id || '')}|${String(m.user_id || '')}`));
      for (const raw of allRefs) {
        const nid = Number(raw);
        const lu = Number.isFinite(nid) && nid > 0 ? (db.searchUsers(String(nid), 5) as any[]).find((u) => Number(u.numeric_id) === nid) : undefined;
        if (lu && grp && !memberKeys.has(`${getLanInstanceId()}|${String(lu.id)}`) && !getUserPrivacySettings(String(lu.id)).allowGroupPull) {
          localInvitees.push(lu);
        } else {
          directRefs.push(raw);
        }
      }
      let r: any = { ok: true, added: 0 };
      if (directRefs.length) r = await lanSocial.inviteToGroup(groupId, byUserId, directRefs);
      const pendingInvites: any[] = [];
      if (grp) {
        const inviter = db.getUser(byUserId);
        for (const lu of localInvitees) {
          try {
            const existing = getLanGroupInviteByGroup(String(groupId), String(lu.id));
            if (existing && existing.status === 'pending') { pendingInvites.push({ userId: String(lu.id), inviteId: existing.id }); continue; }
            const inviteId = `invite-${groupId}-${lu.id}-${Date.now()}`;
            saveLanGroupInvite({
              id: inviteId, groupId: String(groupId), groupName: String(grp.name || groupId),
              ownerInstance: String(grp.owner_instance || getLanInstanceId()),
              // [安全 2026-12-28 P1] 不得把「邀请人」当成群主写进邀请：存量群 owner_user_id 可能为空，
              // 兜底只认成员表里群主实例上 role='owner' 的那一行，认不出就留空（信任锚点用 ownerInstance）。
              ownerUserId: String(grp.owner_user_id || existingMembers.find((m) => String(m.role || '') === 'owner' && String(m.instance_id || '') === String(grp.owner_instance || ''))?.user_id || ''),
              invitedUserId: String(lu.id), invitedUserNumericId: Number(lu.numeric_id) || 0,
              inviterName: String(inviter?.display_name || byUserId),
              groupDef: { group: { id: groupId, name: grp.name, ownerInstance: grp.owner_instance, chatMode: grp.chat_mode }, members: [] },
            });
            pendingInvites.push({ userId: String(lu.id), inviteId });
            broadcast({ type: 'lan.group.invite.pending', chatId: LAN_SOCIAL_CHANNEL, inviteId, groupId, groupName: String(grp.name || groupId), inviterName: String(inviter?.display_name || byUserId), invitedUserId: String(lu.id), timestamp: Date.now() });
          } catch (ie) { console.warn('[group-invite-member] 落本地群邀请失败:', (ie as Error)?.message || ie); }
        }
      }
      res.json({ ...r, pendingInvites, invitedCount: pendingInvites.length });
    } catch (err) { const e = err as { status?: number; message?: string }; res.status(e.status || 400).json({ error: e.message }); }
  });

  // P1: 邻居引擎群成员新增同步回调
  app.post('/api/lan/peer/group-member-added', (req, res) => {
    if (!lanAuthed(req, res)) return;
    const r = lanSocial.handleGroupMemberAdded(req.body);
    if (r && r.error) res.status(400).json(r); else res.json(r);
  });

  // [安全 2026-12-28 P1] 群列表/详情/模式 全部按调用者身份鉴权：operator 看全部；普通用户仅限自己所在的群，模式仅群主可改
  app.get('/api/lan/groups', requireAuth, (req, res) => {
    const uid = lanUserId(req, String(req.query.userId || ''));
    if (!uid) return res.status(401).json({ error: '未登录或身份无效' });
    res.json({ ok: true, groups: lanSocial.listGroups(uid, lanIsOperator(req)) });
  });

  app.get('/api/lan/group', requireAuth, (req, res) => {
    const groupId = (req.query.groupId as string) || '';
    const uid = lanUserId(req, String(req.query.userId || ''));
    if (!uid) return res.status(401).json({ error: '未登录或身份无效' });
    const g = lanSocial.getGroup(groupId, uid, lanIsOperator(req));
    if (!g) return res.status(404).json({ error: '群组不存在' });
    res.json({ ok: true, group: g });
  });

  app.post('/api/lan/group-mode', requireAuth, async (req, res) => {
    try {
      const { groupId, mode } = req.body || {};
      const uid = lanUserId(req, req.body?.userId);
      if (!uid) return res.status(401).json({ error: '未登录或身份无效' });
      const r = await lanSocial.setGroupMode(groupId, mode, uid, lanIsOperator(req));
      res.json(r);
    } catch (err) { const e = err as { status?: number; message?: string }; res.status(e.status || 400).json({ error: e.message }); }
  });

  // 群人类聊天发消息
  app.post('/api/lan/group-message', requireAuth, async (req, res) => {
    try {
      const { groupId, content } = req.body || {};
      const senderUserId = lanUserId(req, req.body?.senderUserId);
      if (!senderUserId || !groupId || !content) return res.status(401).json({ error: '未登录或身份无效' });
      const r = await lanSocial.sendHumanMessage(senderUserId, groupId, content);
      res.json(r);
    } catch (err: any) { res.status(400).json({ error: err.message }); }
  });

  // 群智能体聊天发话题（触发多智能体编排）
  app.post('/api/lan/group-agent-topic', requireAuth, async (req, res) => {
    try {
      const { groupId, topic } = req.body || {};
      const senderUserId = lanUserId(req, req.body?.senderUserId);
      if (!senderUserId || !groupId || !topic) return res.status(401).json({ error: '未登录或身份无效' });
      const r = await lanSocial.postAgentTopic(senderUserId, groupId, topic);
      res.json(r);
    } catch (err: any) { res.status(400).json({ error: err.message }); }
  });

  // ── 邻居引擎互调接收端（X-LingXi-LAN-Proto 鉴权）──
  // 处理结果若含 error，则返回非 2xx（默认 400），让发送方 sendToPeer 能通过 !resp.ok 感知失败，
  // 而不是把逻辑错误伪装成 HTTP 200。
  const sendPeerResult = (res: any, result: any) => {
    if (result && result.error) res.status(result.status || 400).json(result);
    else res.json(result);
  };
  app.post('/api/lan/peer/friend-request', (req, res) => {
    if (!lanAuthed(req, res)) return;
    sendPeerResult(res, lanSocial.handleIncomingFriendRequest(req.body));
  });
  app.post('/api/lan/peer/friend-accept', (req, res) => {
    if (!lanAuthed(req, res)) return;
    sendPeerResult(res, lanSocial.handleFriendAccept(req.body));
  });
  app.post('/api/lan/peer/group-invite', (req, res) => {
    if (!lanAuthed(req, res)) return;
    sendPeerResult(res, lanSocial.handleGroupInvite(req.body));
  });
  app.post('/api/lan/peer/group-message', (req, res) => {
    if (!lanAuthed(req, res)) return;
    sendPeerResult(res, lanSocial.handleGroupMessage(req.body));
  });
  app.post('/api/lan/peer/private-message', (req, res) => {
    if (!lanAuthed(req, res)) return;
    sendPeerResult(res, lanSocial.handlePrivateMessage(req.body));
  });
  app.post('/api/lan/peer/key-exchange', (req, res) => {
    if (!lanAuthed(req, res)) return;
    sendPeerResult(res, lanSocial.handleKeyExchange(req.body));
  });
  app.post('/api/lan/peer/group-mode', (req, res) => {
    if (!lanAuthed(req, res)) return;
    sendPeerResult(res, lanSocial.handleGroupMode(req.body));
  });
  // FIX-20261220-group-agentid: 邻居查询本机用户身份（含 agentId）—— 信标为隐私不带 agentId，
  // 跨实例建群/拉人靠这个入口把群成员 agent_id 落全，否则群里 @ 不到对方智能体。
  app.post('/api/lan/peer/user-lookup', (req, res) => {
    if (!lanAuthed(req, res)) return;
    sendPeerResult(res, lanSocial.handleUserLookup(req.body));
  });
  // 跨实例授权申请 / 状态查询（对方电脑来的，走 LAN 鉴权）
  app.post('/api/lan/peer/agent-grant-request', (req, res) => {
    if (!lanAuthed(req, res)) return;
    try { res.json(createRemoteGrantRequest(req.body || {})); }
    catch (err: any) { res.json({ error: err.message }); }
  });
  app.post('/api/lan/peer/agent-grant-status', (req, res) => {
    if (!lanAuthed(req, res)) return;
    try { res.json(readRemoteGrantStatus(req.body || {})); }
    catch (err: any) { res.json({ error: err.message }); }
  });
  app.post('/api/lan/peer/agent-invoke', async (req, res) => {
    if (!lanAuthed(req, res)) return;
    try {
      // [安全 2026-12-27 P1] _requestIp / _fromInstance 已由 lanAuthed() 以 TCP 观测地址注入
      sendPeerResult(res, await lanSocial.handleAgentInvoke(req.body));
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // ── 新增：删除好友/群组 API ──
  app.delete('/api/lan/friends/:friendId', requireAuth, async (req, res) => {
    try {
      const userId = lanUserId(req, ((req.body || {}).userId || (req.query.userId as string))) || '';
      const friendId = String(req.params.friendId || '');
      if (!userId || !friendId) return res.status(401).json({ error: '\u672a\u767b\u5f55\u6216\u8eab\u4efd\u65e0\u6548' });
      // v2.0.50 #2 官网社交中心：删好友以官网为准
      if (accountHubEnabled()) {
        try {
          const hub = await hubFriendDelete(friendId, userId, { token: hubUserTokenFromReq(req) });
          if (hub.ok) return res.json({ ...hub, source: 'hub' });
          console.warn('[AccountHub] 官网删好友失败，回退本机:', hub.error);
        } catch (he: any) { console.warn('[AccountHub] 官网删好友异常，回退本机:', he?.message || he); }
      }
      const r = await lanSocial.removeFriend!(userId, friendId);
      res.json(r);
    } catch (err: any) { res.status(400).json({ error: err.message }); }
  });

  app.post('/api/lan/remove-friend', requireAuth, async (req, res) => {
    try {
      const { friendId } = req.body || {};
      const userId = lanUserId(req, req.body?.userId);
      if (!userId || !friendId) return res.status(401).json({ error: '未登录或身份无效' });
      // v2.0.50 #2 官网社交中心：删好友以官网为准
      if (accountHubEnabled()) {
        try {
          const hub = await hubFriendDelete(String(friendId), userId, { token: hubUserTokenFromReq(req) });
          if (hub.ok) return res.json({ ...hub, source: 'hub' });
          console.warn('[AccountHub] 官网删好友失败，回退本机:', hub.error);
        } catch (he: any) { console.warn('[AccountHub] 官网删好友异常，回退本机:', he?.message || he); }
      }
      const r = await lanSocial.removeFriend!(userId, friendId);
      res.json(r);
    } catch (err: any) { res.status(400).json({ error: err.message }); }
  });

  app.post('/api/lan/delete-group', requireAuth, async (req, res) => {
    try {
      const { groupId } = req.body || {};
      const userId = lanUserId(req, req.body?.userId);
      if (!userId || !groupId) return res.status(401).json({ error: '未登录或身份无效' });
      const r = await lanSocial.deleteGroup!(userId, groupId);
      res.json(r);
    } catch (err: any) { res.status(400).json({ error: err.message }); }
  });

  app.post('/api/lan/leave-group', requireAuth, async (req, res) => {
    try {
      const { groupId } = req.body || {};
      const userId = lanUserId(req, req.body?.userId);
      if (!userId || !groupId) return res.status(401).json({ error: '未登录或身份无效' });
      const r = await lanSocial.leaveGroup!(userId, groupId);
      res.json(r);
    } catch (err: any) { res.status(400).json({ error: err.message }); }
  });

  // ── 新增 peer 路由：跨实例通知 ──
  app.post('/api/lan/peer/friend-remove', async (req, res) => {
    if (!lanAuthed(req, res)) return;
    const { userId, friendId } = req.body || {};
    if (!userId || !friendId) return res.status(400).json({ error: 'userId/friendId 必填' });
    // [安全 2026-12-27 P1] 只允许删除已存在的好友关系；friendId 是发送方 raw ID，按鉴权来源命名空间化；
    // notifyPeer=false 防 A↔B 回声循环
    const frFrom = String(req.body._fromInstance || '');
    const frAlias = frFrom && !frFrom.startsWith('ip:') ? xlanAlias(frFrom, String(friendId)) : String(friendId);
    if (!getFriendshipByPair(String(userId), frAlias)) return res.status(403).json({ error: '好友关系不存在，已拒绝' });
    try {
      const r = await lanSocial.removeFriend!(String(userId), frAlias, false);
      res.json(r);
    } catch (err: any) { res.status(400).json({ error: err.message }); }
  });

  app.post('/api/lan/peer/group-deleted', async (req, res) => {
    if (!lanAuthed(req, res)) return;
    const { groupId } = req.body || {};
    if (!groupId) return res.status(400).json({ error: 'groupId 必填' });
    // [安全 2026-12-27 P1] 仅群主实例可通知删群；notifyPeer=false 防回声
    const gdFrom = String(req.body._fromInstance || '');
    const gdGroup = getLanGroup(String(groupId));
    if (!gdGroup) return res.status(404).json({ error: '群组不存在' });
    if (gdFrom && !gdFrom.startsWith('ip:') && String(gdGroup.owner_instance || '') !== gdFrom) {
      return res.status(403).json({ error: '只有群主实例可通知删除群组' });
    }
    try {
      const r = await lanSocial.deleteGroup!('', groupId, false);
      res.json(r);
    } catch (err: any) { res.status(400).json({ error: err.message }); }
  });

  app.post('/api/lan/peer/group-member-left', async (req, res) => {
    if (!lanAuthed(req, res)) return;
    const { groupId, userId } = req.body || {};
    if (!groupId || !userId) return res.status(400).json({ error: 'groupId/userId 必填' });
    // [安全 2026-12-27 P1] 退群者必须是已登记成员（raw/别名双匹配）；notifyPeer=false 防回声
    const glFrom = String(req.body._fromInstance || '');
    const glMembers = getLanGroupMembers(String(groupId)) as any[];
    const glAlias = glFrom && !glFrom.startsWith('ip:') ? xlanAlias(glFrom, String(userId)) : String(userId);
    const glRow = glMembers.find((m) => String(m.user_id) === String(userId) || String(m.user_id) === glAlias);
    if (!glRow) return res.status(403).json({ error: '该用户不是群成员，已拒绝' });
    try {
      const r = await lanSocial.leaveGroup!(String(glRow.user_id), groupId, false);
      res.json(r);
    } catch (err: any) { res.status(400).json({ error: err.message }); }
  });

  // ── 个人中心 + 积分 + 评价 ──
  // ── 方案C：群邀请确认 API ──

  /** 查看待确认的群邀请 */
  app.get('/api/lan/group-invites', requireAuth, (req, res) => {
    try {
      const userId = lanUserId(req, String(req.query.userId || ''));
      if (!userId) return res.status(401).json({ error: '未登录或身份无效' });
      const invites = lanSocial.listPendingInvites(userId);
      res.json({ ok: true, invites });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  /** 接受群邀请（A手动确认） */
  app.post('/api/lan/group-invite/accept', requireAuth, async (req, res) => {
    try {
      const { inviteId } = req.body || {};
      const userId = lanUserId(req, req.body?.userId);
      if (!inviteId || !userId) return res.status(401).json({ error: '未登录或身份无效' });
      const result = await lanSocial.acceptGroupInvite(inviteId, userId);
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  /** 拒绝群邀请 */
  app.post('/api/lan/group-invite/reject', requireAuth, (req, res) => {
    try {
      const { inviteId } = req.body || {};
      const userId = lanUserId(req, req.body?.userId);
      if (!inviteId || !userId) return res.status(401).json({ error: '未登录或身份无效' });
      const result = lanSocial.rejectGroupInvite(inviteId, userId);
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  /** 接收远程接受回调（创建者引擎接收到被邀请者已接受的通知） */
  app.post('/api/lan/peer/group-invite-accepted', (req, res) => {
    if (!lanAuthed(req, res)) return;
    try {
      const result = lanSocial.handleGroupInviteAccepted(req.body);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });


  app.get('/api/profile', requireAuth, async (req, res) => {
    try {
      const userId = (req.query.userId as string) || '';
      // P1-2 修复: 查看他人资料需校验关系（本人/好友/同群成员/管理员）
      const jwtUser = (req as any).user;
      const jwtSub = String(jwtUser?.sub || '');
      const jwtNumericId = String(jwtUser?.numeric_id || '');
      const isAdmin = (jwtUser?.roles || []).includes('admin');
      if (userId && !isAdmin) {
        const isSelf = userId === jwtSub || userId === jwtNumericId;
        if (!isSelf) {
          let isFriend = false, isSameChat = false;
          try {
            const friends = db.listFriends ? db.listFriends(jwtSub || jwtNumericId) : [];
            isFriend = friends.some((f: any) => String(f.user_id || f.id) === userId);
          } catch {}
          if (!isFriend) {
            try {
              const chats = db.listChats ? db.listChats() : [];
              for (const c of chats) {
                const parts = db.getChatParticipants(c.id) || [];
                const meIn = parts.some((p: any) => String(p.user_id) === jwtSub || String(p.user_id) === jwtNumericId);
                const targetIn = parts.some((p: any) => String(p.user_id) === userId);
                if (meIn && targetIn) { isSameChat = true; break; }
              }
            } catch {}
          }
          if (!isFriend && !isSameChat) {
            return res.status(403).json({ error: '无权查看此用户资料' });
          }
        }
      }
      const platformApiUrl = (globalThis as any).__platformApiUrl || '';
      const platformAdminToken = (globalThis as any).__platformAdminToken || '';

      // 优先从平台获取用户资料
      if (platformApiUrl && platformAdminToken) {
        try {
          // 先用 admin token 获取用户详情
          const resp = await fetchPlatform(`${platformApiUrl}/api/admin/users/${userId.replace(/^\D+/, '')}?token=${platformAdminToken}`);
          const d = await resp.json() as any;
          if (d.ok && d.user) {
            const pu = d.user;
            const usage = UsageTracker.getStats();
            // 获取评价数（引擎本地）
            const ratingStmt = getDB().prepare('SELECT COUNT(*) as count, AVG(rating) as avg FROM message_ratings WHERE user_id = ?');
            ratingStmt.bind([String(pu.id)]);
            const ratingRow = ratingStmt.step() ? ratingStmt.getAsObject() : { count: 0, avg: 0 };
            ratingStmt.free();
            return res.json({
              ok: true,
              profile: {
                id: String(pu.id),
                numeric_id: pu.id,
                display_name: pu.username,
                email: pu.email || '',
                status: pu.status || 'active',
                created_at: pu.created_at,
              },

              totalEarned: 0,
              totalSpent: 0,
              usage: usage.total,
              usageScope: 'global', // 20261222: UsageTracker 记录不含 user_id → 这是全局统计，不是该用户个人用量
              ratings: { count: ratingRow.count || 0, avgRating: ratingRow.avg || 0 },
            });
          }
        } catch {
          // 平台不可达，回退到本地
        }
      }

      // 回退：本地 main.db 获取用户资料
      const user = db.getUserByEmail(userId) || db.getUser(userId);
      if (!user) {
        return res.status(404).json({ ok: false, error: '用户不存在' });
      }

      const usage = UsageTracker.getStats();
      const ratingStmt = getDB().prepare('SELECT COUNT(*) as count, AVG(rating) as avg FROM message_ratings WHERE user_id = ?');
      ratingStmt.bind([user.id]);
      const ratingRow = ratingStmt.step() ? ratingStmt.getAsObject() : { count: 0, avg: 0 };
      ratingStmt.free();
      res.json({
        ok: true,
        profile: {
          id: user.id,
          numeric_id: user.numeric_id,
          display_name: user.display_name,
          email: user.email,
          status: user.status,
          created_at: user.created_at,
        },

        usage: usage.total,
        usageScope: 'global', // 20261222: 同平台分支，全局统计非个人用量
        ratings: { count: ratingRow.count || 0, avgRating: ratingRow.avg || 0 },
      });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post('/api/ratings', requireAuth, (req, res) => {
    try {
      const { messageId, userId, rating, comment } = req.body || {};
      if (!messageId || !userId || !rating) return res.status(400).json({ error: 'messageId/userId/rating 必填' });
      if (rating < 1 || rating > 5) return res.status(400).json({ error: '评分 1-5' });
      const id = `rating-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      getDB().run('INSERT INTO message_ratings (id, message_id, user_id, rating, comment, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        [id, messageId, userId, rating, comment || null, Date.now()]);
      res.json({ ok: true, id });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.get('/api/ratings', requireAuth, (req, res) => {
    try {
      const userId = req.query.userId as string;
      const stmt = getDB().prepare('SELECT * FROM message_ratings WHERE user_id = ? ORDER BY created_at DESC LIMIT 50');
      stmt.bind([userId]);
      const rows: any[] = [];
      while (stmt.step()) rows.push(stmt.getAsObject());
      stmt.free();
      res.json({ ok: true, ratings: rows });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });


  // ── 多实例联邦通信 ──
  // 其他灵犀实例可以注册自己，消息可以跨实例转发
  // ── 联邦通信鉴权 ──
  // 安全：不再提供默认密钥，未配置 FEDERATION_SECRET 时联邦功能整体禁用












  // ── 系统升级 API（git 仓库走 git pull；tar 安装版从发布地址下载整包覆盖）──
  // v2.0.37: 修复 tar 安装版一键升级不可用（旧实现要求 .git，且报错文案硬编码已失效的 IP:8080）
  // 安全策略：admin 角色 / 单用户自建实例（users<=1）/ 本机访问（可用 UPDATE_ALLOW_LOCAL=0 关闭）
  app.post('/api/update', requireAuth, async (req, res) => {
    try {
      const jwtUser = (req as any).user;
      const roles: string[] = (jwtUser && jwtUser.roles) || [];
      const isAdmin = roles.includes('admin');
      const ra = String(req.ip || (req.socket && req.socket.remoteAddress) || '').replace('::ffff:', '');
      const isLocal = !req.headers['x-forwarded-for'] && (ra === '127.0.0.1' || ra === '::1' || ra === '');
      const allowLocal = String(process.env.UPDATE_ALLOW_LOCAL || '1') !== '0';
      let userCount = 0;
      try { const r0 = getDB().exec('SELECT COUNT(*) AS c FROM users'); userCount = Number(r0[0].values[0][0]) || 0; } catch {}
      const singleUser = userCount <= 1;
      if (!isAdmin && !(allowLocal && isLocal) && !singleUser) {
        return res.status(403).json({ ok: false, code: 'forbidden', error: '仅管理员可执行升级（自建单用户实例或本机访问可直接升级）' });
      }

      const { execSync } = await import('child_process');
      const nfs = await import('fs');
      const { join: pjoin } = await import('path');
      const cwd = process.cwd();
      const readVer = (p: string) => { try { return JSON.parse(nfs.readFileSync(p, 'utf8')).version || '0.0.0'; } catch { return '0.0.0'; } };
      const cmpVer = (a: string, b: string) => {
        const pa = String(a).replace(/[^0-9.].*$/, '').split('.').map(Number);
        const pb = String(b).replace(/[^0-9.].*$/, '').split('.').map(Number);
        for (let i = 0; i < 3; i++) { const x = pa[i] || 0, y = pb[i] || 0; if (x !== y) return x - y; }
        return 0;
      };
      const currentVersion = readVer(pjoin(cwd, 'package.json'));
      const hasGit = nfs.existsSync(pjoin(cwd, '.git'));

      const scheduleRestart = () => {
        setTimeout(() => { void (async () => {
          try {
            const { exec, spawn } = await import('child_process');
            const custom = process.env.LINGXI_RESTART_CMD;
            if (custom) { exec(custom, { cwd }); return; }
            if (process.platform === 'win32') {
              const ps1 = pjoin(cwd, 'scripts', 'restart-engine.ps1');
              const child = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1], { cwd, detached: true, windowsHide: true, stdio: 'ignore' });
              child.unref();
            } else {
              exec('(npx pm2 restart lingxi 2>/dev/null || true)', { cwd });
            }
          } catch (e: any) { console.error('[Update] 重启失败:', (e && e.message) || e); }
        })(); }, 1200);
      };

      if (hasGit) {
        const out = execSync('git pull --ff-only', { cwd, timeout: 120000, encoding: 'utf8' });
        let npmOut = '';
        try { npmOut = String(execSync('npm install --no-audit --no-fund', { cwd, timeout: 300000, encoding: 'utf8' })); }
        catch (e: any) { return res.status(500).json({ ok: false, code: 'npm_failed', error: `git 已更新，但 npm install 失败：${(e && e.message) || e}` }); }
        const newVersion = readVer(pjoin(cwd, 'package.json'));
        res.json({ ok: true, mode: 'git', fromVersion: currentVersion, version: newVersion, output: (`${String(out)}\n${npmOut}`).slice(0, 1200), restarting: process.platform === 'win32' ? 'restart-engine.ps1' : 'pm2 restart lingxi' });
        scheduleRestart();
        return;
      }

      // tar 安装版：下载整包 -> 解压 -> 版本比较 -> 备份 -> 覆盖代码 -> npm install -> 重启
      const updateUrl = process.env.UPDATE_URL || 'https://www.lingxi-engine.com/public/lingxi-engine.tar.gz';
      const tmpDir = pjoin(cwd, '_update_tmp');
      nfs.rmSync(tmpDir, { recursive: true, force: true });
      nfs.mkdirSync(tmpDir, { recursive: true });
      const tarPath = pjoin(tmpDir, 'update.tar.gz');
      console.log('[Update] 下载更新包:', updateUrl);
      const resp = await fetch(updateUrl, { redirect: 'follow' });
      if (!resp.ok) throw new Error(`下载失败 HTTP ${resp.status}：${updateUrl}`);
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length < 1024 || buf[0] !== 0x1f || buf[1] !== 0x8b) throw new Error(`下载内容不是有效的 tar.gz（${buf.length} 字节）`);
      nfs.writeFileSync(tarPath, buf);

      const gitTar = 'C:\\Program Files\\Git\\usr\\bin\\tar.exe';
      let tarCmd: string;
      if (process.platform === 'win32') {
        const tarExe = nfs.existsSync(gitTar) ? gitTar : 'tar';
        tarCmd = `"${tarExe}" -xzf "${tarPath}" -C "${tmpDir}"`;
      } else {
        tarCmd = `tar -xzf "${tarPath}" -C "${tmpDir}"`;
      }
      execSync(tarCmd, { cwd: tmpDir, timeout: 180000, stdio: 'pipe' });

      const entries = nfs.readdirSync(tmpDir).filter((n: string) => n !== 'update.tar.gz' && !n.startsWith('.'));
      let srcRoot = tmpDir;
      if (entries.length === 1) {
        const cand = pjoin(tmpDir, entries[0]);
        if (nfs.statSync(cand).isDirectory()) srcRoot = cand;
      }
      if (!nfs.existsSync(pjoin(srcRoot, 'package.json'))) throw new Error('更新包结构异常：找不到 package.json');
      const newVersion = readVer(pjoin(srcRoot, 'package.json'));

      if (cmpVer(newVersion, currentVersion) <= 0) {
        nfs.rmSync(tmpDir, { recursive: true, force: true });
        return res.json({ ok: true, upToDate: true, mode: 'tar', version: currentVersion, message: `已是最新版本 v${currentVersion}` });
      }

      const backupDir = pjoin(cwd, `_backup_preupdate_${Date.now()}`);
      nfs.mkdirSync(backupDir, { recursive: true });
      for (const b of ['index.ts', 'package.json', 'package-lock.json', 'version.txt', 'src', 'web', 'skills', 'scripts', 'mobile-app']) {
        const s = pjoin(cwd, b);
        if (nfs.existsSync(s)) { try { nfs.cpSync(s, pjoin(backupDir, b), { recursive: true, force: true }); } catch {} }
      }

      // 只覆盖代码，绝不触碰 data/、.env、node_modules
      const copyList = ['src', 'web', 'skills', 'scripts', 'mobile-app', 'docs', 'deploy', 'tests', 'package.json', 'package-lock.json', 'index.ts', 'version.txt', 'tsconfig.json', 'README.md', 'LICENSE', 'BUILD-INFO.json', 'MOBILE-RELAY-SELFHOST.md'];
      const copied: string[] = [];
      for (const item of copyList) {
        const s = pjoin(srcRoot, item);
        if (nfs.existsSync(s)) { nfs.cpSync(s, pjoin(cwd, item), { recursive: true, force: true }); copied.push(item); }
      }
      nfs.rmSync(tmpDir, { recursive: true, force: true });

      let npmOut = '';
      try { npmOut = String(execSync('npm install --no-audit --no-fund', { cwd, timeout: 300000, encoding: 'utf8' })); }
      catch (e: any) { return res.status(500).json({ ok: false, code: 'npm_failed', error: `代码已更新到 v${newVersion}，但 npm install 失败：${(e && e.message) || e}；备份在 ${backupDir}` }); }

      res.json({ ok: true, mode: 'tar', fromVersion: currentVersion, version: newVersion, copied, backup: backupDir, output: npmOut.slice(0, 800), restarting: process.platform === 'win32' ? 'restart-engine.ps1' : 'pm2 restart lingxi' });
      scheduleRestart();
    } catch (err: any) {
      res.status(500).json({ ok: false, code: 'update_failed', error: `升级失败: ${(err && err.message) || err}` });
    }
  });


  server.on('error', (err: any) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[FATAL] 端口 ${port} 在启动时被占用。请用 --port 指定其他端口，或加 --auto-port 自动顺延。`);
      process.exit(1);
    }
    throw err;
  });

  // P1-6: 请求 ID 中间件 — 为每个请求分配唯一 ID，便于链路追踪
  app.use((req: any, _res: any, next: any) => {
    req.requestId = `req_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    next();
  });

  // P1-4: 挂载 404 fallback + 全局错误 handler
  app.use(notFoundHandler);
  app.use(errorHandler({
    logger: (err: unknown, ctx: any) => {
      logger.error('Express', `Unhandled error: ${(err as Error)?.message || String(err)} | ctx=${JSON.stringify(ctx)}`);
    },
  }));

  server.listen(port, bindAddr, () => {
    console.log('');
    console.log('=== 灵犀引擎 V5 已就绪 ===');
    console.log(` HTTP: http://localhost:${port}  [bind ${bindAddr}]`);
    console.log(` WS: ws://localhost:${port}/ws`);
    console.log(` 数据目录: ${dataDir}${getInstanceId() ? ` | 实例: ${getInstanceId()}` : ''}`);
    console.log(' Demo: user-shen | user-wang');
    console.log('');
    console.log(` [V4] AI: ${aiHub.listModels().length} 模型 | Cron: ${cronScheduler.listJobs().length} | Sessions | SubAgent | Telegram:${telegramAdapter ? '✅' : '❌'}`);
    console.log(` [V4] Providers: ${providerRegistry.list().length} | MCP: ${mcpManager.listServers().length} | Browser: ${browserAvailable ? '✅' : '❌'} | Plugins: ${pluginManager.size}`);
    console.log(` [V5] Approval: ${approvalManager.getPending().length} 待审批 | Hooks: ${hookManager.list().length} | Inbox: ${inboxManager.unreadCount()} 未读`);
    console.log(` [V5] Skills: ${skillManager.list().length} 已安装 | Channels: ${channelManager.list().length} 已配置`);
    console.log('');
    console.log(' API: /api/inbox | /api/approval | /api/hooks | /api/skills | /api/channels | /api/cron | /api/sessions | /api/subagents | /api/providers | /api/mcp');
    console.log('========================');
    console.log('');
  });

  // ═══ 优雅退出（统一 SIGINT/SIGTERM，防止 PM2 重启丢上下文）═══
  let _shuttingDown = false;
  const gracefulExit = async (sig: string) => {
    if (_shuttingDown) return;
    _shuttingDown = true;
    console.log(`\n[Shutdown] 收到 ${sig}，开始优雅退出...`);
    try { cronScheduler.stop(); } catch {}
    try { webhookScheduler.stop(); } catch {}
    try { sessionManager.close(); console.log('[Shutdown] 会话已保存'); } catch {}
    try { telegramAdapter?.stop(); } catch {}
    try { await channelManager.closeAll(); } catch {}
    try { await browserManager.close(); } catch {}
    try { await mcpManager.closeAll(); } catch {}
    try { await saveToDisk(); console.log('[Shutdown] 数据库已保存'); } catch (e: any) { console.error('[Shutdown] DB保存失败:', e.message); }
    try { await closeDB(); console.log('[Shutdown] 数据库已关闭'); } catch {}
    try { server.close(); } catch {}
    console.log('[Shutdown] 退出完成');
    process.exit(0);
  };
  process.on('SIGINT', () => { void gracefulExit('SIGINT').catch((e: any) => { console.error('[Shutdown] 退出异常:', e?.message || e); process.exit(1); }); });
  process.on('SIGTERM', () => { void gracefulExit('SIGTERM').catch((e: any) => { console.error('[Shutdown] 退出异常:', e?.message || e); process.exit(1); }); });
}


main().catch((err: any) => {
  console.error('启动失败:', err);
  process.exit(1);
});

