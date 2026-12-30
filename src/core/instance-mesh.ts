/**
 * 实例网格 (Instance Mesh) - 多灵犀实例互通
 *
 * 功能：
 *   - 生成唯一 instanceId
 *   - 向平台注册/发送心跳
 *   - 连接到平台 WebSocket mesh
 *   - 发送/接收 peer 消息
 *   - 与本地的 ws-handler 集成
 *   - WebRTC P2P 直连（src/net/p2p-link.ts）：信令走平台 relay，
 *     DataChannel 打通后 peer.message/peer.task/peer.response 直走 P2P，
 *     断开自动回退 relay。开关 MESH_P2P=0 关闭。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { hostname, networkInterfaces } from 'os';
import { join } from 'path';
import WebSocket from 'ws';
import { setMeshInstanceIdProvider } from '../net/lan-discovery.js';
import type { P2PManager, P2PSignal } from '../net/p2p-link.js';
import { getDataDir } from '../storage/db.js';
import { signMeshMessage } from './mesh-security.js';

let wsSocket: WebSocket | null = null;
let instanceId: string = '';
let heartbeatTimer: NodeJS.Timeout | null = null;
// 2026-12-30 FIX-WS-SINGLETON: 跟踪退避重连定时器，新建连接/停止时取消，杜绝孤儿重连
let reconnectTimer: NodeJS.Timeout | null = null;
let onPeerMessage: ((msg: PeerMessage) => void) | null = null;
let onPeerTask: ((msg: PeerMessage) => void) | null = null;
let onPeerKey: ((instanceId: string, publicKey: string) => void) | null = null;
let meshVersion: string = '0.0.0';
let meshPlatformUrl: string = '';
let meshToken: string = '';
let reconnectAttempt: number = 0;
const MAX_RECONNECT_DELAY = 60_000;

// ── P2P（WebRTC DataChannel）状态 ──
let p2p: P2PManager | null = null;
const p2pKeyProvider: (() => string) | null = null;
let p2pBootstrapped = false;

export interface PeerMessage {
  type: 'peer.message' | 'peer.task' | 'peer.response' | 'peer.broadcast' | 'peer.key' | 'peer.signal' | 'peer.lanrpc' | 'peer.lanrpc.response';
  fromInstance: string;
  toInstance?: string;
  chatId?: string;
  content?: string;
  fromAgent?: string;
  goal?: string;        // for task
  context?: string;     // for task
  replyTo?: string;     // for response
  taskId?: string;      // for task
  publicKey?: string;   // for peer.key (E2EE X25519 public key exchange)
  signal?: P2PSignal;   // for peer.signal (WebRTC offer/answer/candidate)
  rpcId?: string;      // P3: LAN-RPC correlation id
  path?: string;       // P3: LAN-RPC target path
  body?: any;          // P3: LAN-RPC request body
  result?: any;        // P3: LAN-RPC response result
  timestamp: number;
}

function generateInstanceId(): string {
  // 2026-11-30 修复：原实现每次启动随机生成 4 位后缀 → 实例 ID 不稳定。
  // 后果极严重：好友/群组/远端身份表里存的是 xlan:<实例ID>:<用户> 别名，
  // 引擎一重启实例 ID 就变，所有已有的跨实例好友关系和 Mesh peer 映射全部失效
  // （表现为「好友不在线或未注册到 Mesh」、私聊发不出去，且会不断堆积僵尸别名）。
  // 现在优先从 data 目录持久化读取，只在首次生成后落盘。
  try {
    const dir = getDataDir();
    const file = join(dir, 'mesh-identity.json');
    if (existsSync(file)) {
      const d = JSON.parse(readFileSync(file, 'utf8'));
      if (d && typeof d.instanceId === 'string' && d.instanceId) return d.instanceId;
    }
    const h = hostname().replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase();
    const r = Math.random().toString(36).slice(2, 6);
    const id = `lingxi-${h}-${r}`;
    try {
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      writeFileSync(file, JSON.stringify({ instanceId: id, createdAt: Date.now() }, null, 2));
    } catch { /* 落盘失败则退化为进程内随机，不阻塞启动 */ }
    return id;
  } catch {
    const h = hostname().replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase();
    const r = Math.random().toString(36).slice(2, 6);
    return `lingxi-${h}-${r}`;
  }
}

function getLanIp(): string {
  const interfaces = networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    const iface = interfaces[name];
    if (!iface) continue;
    for (const addr of iface) {
      // 跳过内部回环和 IPv6
      if (addr.family === 'IPv4' && !addr.internal) {
        return addr.address;
      }
    }
  }
  return '127.0.0.1';
}

async function sendHeartbeat(
  platformUrl: string,
  token: string,
  port: number,
  agents: string[],
  users?: { numericId: number; displayName: string; email?: string; userId: string }[]
): Promise<boolean> {
  try {
    const res = await fetch(`${platformUrl}/api/instances/heartbeat`, {
      method: 'POST',
      // 2026-12-30 FIX-HEARTBEAT-TIMEOUT: 无超时的 fetch 在平台挂起时会拖死心跳链
      signal: AbortSignal.timeout(10_000),
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
      },
      body: JSON.stringify({
        instanceId,
        hostname: hostname(),
        lanIp: getLanIp(),
        port,
        agents,
        version: meshVersion,
        // 2026-11-30 修复：P2-2 曾把 users 改成空数组「只发 userCount」，
        // 但平台端 /api/instances/find-user 与 /api/users/find 都只查 instance_users 表，
        // 该表唯一写入源就是本心跳的 users 字段 → 发空 = 跨实例好友/群聊永远「未找到在线邻居」。
        // 用户量很小（每人一条），完整发送不会造成压力。
        userCount: (users || []).length,
        users: users || [],
      }),
    });
    // 2026-12-30 FIX-HEARTBEAT-GUARD: 平台 502 时 nginx 返回 HTML 错误页，
    // 直接 res.json() 抛 "Unexpected token '<'" 刷屏且掩盖真实 HTTP 状态。
    const ctype = res.headers.get('content-type') || '';
    if (!res.ok || !ctype.includes('application/json')) {
      console.error(`[Mesh] 心跳失败: HTTP ${res.status}（平台不可用或返回非 JSON: ${ctype || '无 content-type'}）`);
      return false;
    }
    const data = await res.json() as any;
    if (data.ok) {
      console.log(`[Mesh] 心跳 OK (${data.online} 在线实例)`);
      return true;
    }
    console.error('[Mesh] 心跳失败:', JSON.stringify(data));
    return false;
  } catch (err: any) {
    // 2026-12-30：平台重启期间心跳必然失败几次，降级 warn + 人话提示
    console.warn('[Mesh] 心跳网络错误（平台可能正在重启，稍后会自动恢复）:', err?.name === 'TimeoutError' ? '心跳请求超时（10s）' : err.message);
    return false;
  }
}

// ── P2P 管理 ──────────────────────────────────────────────

/**
 * 初始化 WebRTC P2P 层（node-datachannel 缺失时整体降级为纯 relay）
 * 必须在 startInstanceMesh 之后调用；getPublicKey 用于 peer.key 广播（E2EE 公钥交换）
 */
export async function initP2P(opts: {
  getPublicKey?: () => string;
  getPrivateKey?: () => Buffer | null;
  enabled?: boolean;
  stunServers?: string[];
}): Promise<boolean> {
  // v2.0.50 #3：P2P 直连整体停用。跨机通讯一律走官网/中继（不建 DataChannel）。
  // 这里硬关，确保老 .env 里写的 MESH_P2P=1 也开不了 P2P。
  p2p = null;
  p2pBootstrapped = false;
  console.log('[Mesh] P2P 直连已停用（v2.0.50 统一走官网/中继），保持 relay 模式');
  return false;
}

/** 向所有在线实例广播自己的 E2EE 公钥，并对每个在线 peer 发起 DataChannel 连接 */
export function bootstrapP2P(): void {
  if (!p2p || !p2p.isReady() || p2pBootstrapped) return;
  p2pBootstrapped = true;
  // 1) 广播公钥（peer.key 走 relay 广播，index.ts 收到后会回复并落库）
  try {
    const pub = p2pKeyProvider ? p2pKeyProvider() : '';
    if (pub) {
      sendPeerMessage({ type: 'peer.key', fromInstance: instanceId, publicKey: pub, timestamp: Date.now() });
    }
  } catch { /* ignore */ }
  // 2) 拉取在线实例列表，逐个尝试打通 DataChannel（glare 规则在 P2PManager 内处理）
  if (!meshPlatformUrl || !meshToken) return;
  fetch(`${meshPlatformUrl.replace(/\/$/, '')}/api/instances/list`, {
    headers: { 'Authorization': `Bearer ${meshToken}` },
  })
    .then((r) => r.json() as any)
    .then((d) => {
      for (const inst of d.instances || []) {
        if (inst.instanceId && inst.instanceId !== instanceId) {
          p2p!.connectTo(inst.instanceId).catch(() => {});
        }
      }
    })
    .catch(() => { /* 平台暂时不可达，等下次心跳/手动触发 */ });
}

/** 主动向某个 peer 建立 DataChannel */
export function connectP2PTo(toInstance: string): Promise<boolean> {
  if (!p2p || !p2p.isReady()) return Promise.resolve(false);
  return p2p.connectTo(toInstance);
}

/** P2P 状态摘要（给 /api/mesh/status） */
export function getP2PStats(): { ready: boolean; peers: Record<string, { state: string; initiator: boolean; lastActivity: number }> } {
  return { ready: !!p2p?.isReady(), peers: p2p?.stats() || {} };
}

/**
 * 连接到平台的 WebSocket mesh
 */
function connectMesh(platformWsUrl: string, token: string, port: number, agents: string[]) {
  if (wsSocket && wsSocket.readyState === WebSocket.OPEN) {
    console.log('[Mesh] 已经连接，跳过');
    return;
  }

  // 2026-12-30 FIX-WS-SINGLETON: 双入口（index.ts + routes/misc.ts）启动时毫秒级各建一条 WS，
  // 旧守卫只挡 OPEN 状态，CONNECTING 中的 socket 被孤儿化 → 多连接并存、平台重复计数，
  // 孤儿 socket 的 close 还会触发额外重连。现在：建新连接前必拆旧连接与待执行重连定时器，
  // 保证任意时刻至多一条活连接。
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (wsSocket) {
    const old = wsSocket;
    wsSocket = null;
    try { old.removeAllListeners(); old.terminate(); } catch { /* ignore */ }
  }

  // 2026-12-30：平台重启期间这里会每 60 秒刷一行，改成首次 + 每 10 次重连才打印
  if (reconnectAttempt === 0 || reconnectAttempt % 10 === 0) {
    console.log(`[Mesh] 连接到平台: ${platformWsUrl}${reconnectAttempt ? `（第${reconnectAttempt}次重连）` : ''}`);
  }
  wsSocket = new WebSocket(platformWsUrl);

  // 2026-12-30 FIX-WS-CONNECT-TIMEOUT: 无连接超时时 WS 可永久卡在 CONNECTING
  // （12-28 全天 0 条 WS 事件的根因）。20s 未 open 即 terminate → 走 close 退避重连。
  const sock = wsSocket;
  const connectTimer = setTimeout(() => {
    if (wsSocket === sock && sock.readyState === WebSocket.CONNECTING) {
      console.warn('[Mesh] WebSocket 连接超时（20s 仍 CONNECTING），强制终止');
      try { sock.terminate(); } catch { /* ignore */ }
    }
  }, 20_000);

  wsSocket.on('open', () => {
    clearTimeout(connectTimer);
    console.log('[Mesh] WebSocket 连接成功');
    // 发送握手
    wsSocket!.send(JSON.stringify({
      type: 'mesh.handshake',
      instanceId,
      token,
    }));
  });

  wsSocket.on('message', (raw) => {
    let msg: any;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    if (msg.type === 'mesh.handshake_ack') {
      reconnectAttempt = 0;
      console.log('[Mesh] 握手完成 ✅');
      // 握手成功后立即发一次心跳
      const platformUrl = platformWsUrl.replace(/\/mesh$/, '').replace('ws://', 'http://').replace('wss://', 'https://');
      void sendHeartbeat(platformUrl, token, port, agents);
      // P2P：握手完成后尝试广播公钥 + 向在线 peers 建 DataChannel
      if (p2p?.isReady()) bootstrapP2P();
    }
    else if (msg.type === 'peer.signal') {
      // WebRTC 信令（offer/answer/candidate）→ 交给 P2PManager
      if (p2p?.isReady() && msg.fromInstance && msg.signal) {
        p2p.handleSignal(String(msg.fromInstance), msg.signal as P2PSignal);
      }
    }
    else if (msg.type === 'peer.key') {
      // 对端广播公钥（E2EE X25519 public key exchange）
      if (msg.fromInstance && msg.publicKey) {
        console.log(`[Mesh] 收到 peer.key: ${msg.fromInstance}`);
        // 存储对端公钥，用于 P2P 消息签名验证
        if (onPeerKey) onPeerKey(msg.fromInstance, msg.publicKey);
      }
    }
    else if (msg.type === 'peer.lanrpc') {
      // P3: 远端 LAN peer 调用 → 本地分发器 → 回传响应
      const rpcId = String((msg as any).rpcId || '');
      const rpcPath = String((msg as any).path || '');
      const from = String(msg.fromInstance || '');
      void (async () => {
        let result: any;
        try {
          if (!onLanRpc) result = { error: '本引擎未启用 LAN-RPC' };
          else result = await onLanRpc(rpcPath, (msg as any).body || {}, from);
        } catch (e: any) {
          result = { error: e.message || String(e) };
        }
        sendPeerMessage({
          type: 'peer.lanrpc.response',
          fromInstance: instanceId,
          toInstance: from,
          rpcId,
          result,
          timestamp: Date.now(),
        } as PeerMessage);
      })();
    }
    else if (msg.type === 'peer.lanrpc.response') {
      const rpcId = String((msg as any).rpcId || '');
      const pending = pendingLanRpc.get(rpcId);
      if (pending) {
        clearTimeout(pending.timer);
        pendingLanRpc.delete(rpcId);
        const res = (msg as any).result;
        if (res && res.error) pending.reject(new Error(String(res.error)));
        else pending.resolve(res);
      }
    }
    else if (msg.type === 'peer.message') {
      console.log(`[Mesh] 收到 peer 消息: ${msg.fromInstance} -> ${msg.toInstance}`, msg.content?.slice(0, 50));
      if (onPeerMessage) onPeerMessage(msg as PeerMessage);
    }
    else if (msg.type === 'peer.task') {
      console.log(`[Mesh] 收到 peer 任务: ${msg.fromInstance} -> ${msg.toInstance}`, msg.goal);
      if (onPeerTask) onPeerTask(msg as PeerMessage);
    }
    else if (msg.type === 'peer.response') {
      console.log(`[Mesh] 收到 peer 响应: ${msg.fromInstance} -> ${msg.toInstance}`);
      if (onPeerMessage) onPeerMessage(msg as PeerMessage);
    }
    else if (msg.type === 'peer.message.error' || msg.type === 'peer.task.error') {
      console.warn(`[Mesh] 发送失败（${msg.type}）: ${msg.error || '未知'} -> ${msg.toInstance}`);
    }
  });

  wsSocket.on('close', (code, _reason) => {
    clearTimeout(connectTimer);
    // FIX-WS-SINGLETON: 已被新连接取代/主动停止的旧连接不得触发重连，也不得清掉当前 socket 引用
    if (wsSocket !== sock) return;
    reconnectAttempt++;
    const delay = Math.min(5000 * Math.pow(2, reconnectAttempt - 1), MAX_RECONNECT_DELAY);
    // 2026-12-30：前 3 次全打，之后每 10 次一条（避免 56 连刷）
    if (reconnectAttempt <= 3 || reconnectAttempt % 10 === 0) {
      console.log(`[Mesh] WebSocket 断开 (${code}), ${delay / 1000}秒后重连 (第${reconnectAttempt}次)...`);
    }
    wsSocket = null;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectMesh(platformWsUrl, token, port, agents);
    }, delay);
  });

  wsSocket.on('error', (err) => {
    // 2026-12-30：平台重启时同一错误会反复触发，前 3 次报 error，之后降级 warn
    if (reconnectAttempt <= 3) console.error('[Mesh] WebSocket 错误:', err.message);
    else console.warn(`[Mesh] WebSocket 错误（持续重连中，第${reconnectAttempt}次）:`, err.message);
  });
}

/**
 * 发送 peer 消息。
 * peer.message / peer.task / peer.response 且与对端已有 DataChannel 时优先直走 P2P，
 * 否则回退到平台 relay（业务无感知）。
 */
// ════════════════════════════════════════════════
// P3: LAN-RPC over Mesh — 跨公网引擎互调 /api/lan/peer/* （请求/响应关联）
// ════════════════════════════════════════════════

type LanRpcHandler = (path: string, body: any, fromMeshInstance: string) => Promise<any> | any;
let onLanRpc: LanRpcHandler | null = null;
const pendingLanRpc = new Map<string, { resolve: (v: any) => void; reject: (e: any) => void; timer: NodeJS.Timeout }>();

/** 注册 LAN-RPC 分发器（index.ts 接线到 lanSocial 各 handle* 方法） */
export function setLanRpcHandler(handler: LanRpcHandler): void {
  onLanRpc = handler;
}

/** 经 Mesh relay 向远端引擎发起 LAN peer 调用；直连 HTTP 不可达时的兜底通道 */
export function sendLanRpc(toMeshInstance: string, path: string, body: any, timeoutMs = 25000): Promise<any> {
  return new Promise((resolve, reject) => {
    if (!wsSocket || wsSocket.readyState !== WebSocket.OPEN) {
      reject(new Error('Mesh 未连接，无法跨公网调用'));
      return;
    }
    const rpcId = `rpc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const timer = setTimeout(() => {
      pendingLanRpc.delete(rpcId);
      reject(new Error(`Mesh RPC 超时 (${timeoutMs}ms): ${path}`));
    }, timeoutMs);
    pendingLanRpc.set(rpcId, { resolve, reject, timer });
    const ok = sendPeerMessage({
      type: 'peer.lanrpc',
      fromInstance: instanceId,
      toInstance: toMeshInstance,
      rpcId,
      path,
      body,
      timestamp: Date.now(),
    } as PeerMessage);
    if (!ok) {
      clearTimeout(timer);
      pendingLanRpc.delete(rpcId);
      reject(new Error('Mesh RPC 发送失败'));
    }
  });
}

/** P3: 经平台目录按数字 ID 查找跨公网用户（instance_users 心跳注册表） */
export async function findMeshUserByNumericId(numericId: number): Promise<{ instanceId: string; userId: string; numericId: number; displayName: string; lanIp?: string; port?: number } | null> {
  if (!meshPlatformUrl || !meshToken) return null;
  try {
    const r = await fetch(`${meshPlatformUrl.replace(/\/$/, '')}/api/instances/find-user?numericId=${encodeURIComponent(String(numericId))}`, {
      headers: { 'Authorization': `Bearer ${meshToken}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return null;
    const d = await r.json() as any;
    if (d && d.ok && d.found && d.found.instanceId !== instanceId) return d.found;
    return null;
  } catch {
    return null;
  }
}

export function sendPeerMessage(msg: PeerMessage): boolean {
  // P2P 直连优先（仅点对点业务消息；peer.key/peer.signal 必须走 relay）
  if (
    p2p?.isReady() &&
    msg.toInstance &&
    (msg.type === 'peer.message' || msg.type === 'peer.task' || msg.type === 'peer.response') &&
    p2p.isConnected(msg.toInstance)
  ) {
    if (p2p.send(msg.toInstance, msg)) {
      console.log(`[Mesh] P2P 直发 ${msg.type}: ${instanceId} -> ${msg.toInstance}`);
      return true;
    }
    // send 失败（如超大消息）→ 落回 relay
  }
  if (!wsSocket || wsSocket.readyState !== WebSocket.OPEN) {
    console.error('[Mesh] 未连接，无法发送消息');
    return false;
  }
  wsSocket.send(JSON.stringify({
    ...msg,
    fromInstance: instanceId,
    timestamp: Date.now(),
  }));
  console.log(`[Mesh] relay 发送 ${msg.type}: ${msg.fromInstance} -> ${msg.toInstance || 'broadcast'}`);
  return true;
}

/**
 * 设置 peer 消息处理器（通常在 ws-handler.ts 调用）
 */
export function setPeerMessageHandler(handler: (msg: PeerMessage) => void) {
  onPeerMessage = handler;
}

export function setPeerTaskHandler(handler: (msg: PeerMessage) => void) {
  onPeerTask = handler;
}

export function setPeerKeyHandler(handler: (instanceId: string, publicKey: string) => void) {
  onPeerKey = handler;
}

/**
 * 获取本实例 ID
 */
export function getInstanceId(): string {
  return instanceId;
}

/**
 * 启动实例网格
 * @param platformUrl 平台 API URL (http://your-platform-server:3001) 
 * @param token 平台认证 token
 * @param port 本实例端口
 * @param agents 本实例的 AI agent ID 列表
 */
// 用户列表获取回调（由 misc.ts 注入）
let _getUsersForHeartbeat: (() => { numericId: number; displayName: string; email?: string; userId: string }[]) | null = null;

export function setUsersProvider(fn: () => { numericId: number; displayName: string; email?: string; userId: string }[]) {
  _getUsersForHeartbeat = fn;
}

export function startInstanceMesh(
  platformUrl: string,
  token: string,
  port: number,
  agents: string[],
  version?: string
) {
  instanceId = generateInstanceId();
  // 2026-11-30: 把 Mesh 实例 ID 注入 lan-discovery，供 LAN_DISCOVERY=off 时
  // getLanInstanceId() 兜底（否则跨实例好友/私聊/群组的实例命名空间全为空串）
  try { setMeshInstanceIdProvider(() => instanceId); } catch {}
  meshVersion = version || '0.0.0';
  meshPlatformUrl = platformUrl;
  meshToken = token;
  console.log(`[Mesh] 实例 ID: ${instanceId}`);
  console.log(`[Mesh] 局域网 IP: ${getLanIp()}`);
  console.log(`[Mesh] AI agents: ${agents.join(', ') || '无'}`);

  // 平台 WebSocket mesh URL: http://... -> ws://... 的 /mesh 路径
  const platformWsUrl = `${platformUrl
    .replace(/^https:\/\//i, 'wss://')
    .replace(/^http:\/\//i, 'ws://')
    .replace(/\/$/, '')}/mesh`;

  connectMesh(platformWsUrl, token, port, agents);

  // 每30秒发送心跳（带用户列表，解决 Mesh 重启后 userRegistry 清空问题）
  // 2026-12-30 FIX-HEARTBEAT-LEAK: 双入口（index.ts + routes/misc.ts）重复初始化时
  // 旧定时器不清除 → 心跳定时器泄漏、多倍心跳。先清旧再建。
  if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  heartbeatTimer = setInterval(() => {
    const users = _getUsersForHeartbeat ? _getUsersForHeartbeat() : [];
    void sendHeartbeat(platformUrl, token, port, agents, users);
  }, 30000);
}

/** mesh 是否已连上平台 */
export function isMeshConnected(): boolean {
  return !!wsSocket && wsSocket.readyState === WebSocket.OPEN;
}

/** mesh 状态摘要（给 /api/mesh/status 用） */
export function getMeshInfo() {
  return {
    enabled: !!instanceId,
    connected: isMeshConnected(),
    instanceId,
    platformUrl: meshPlatformUrl,
    lanIp: getLanIp(),
    hostname: hostname(),
    version: meshVersion,
    p2p: getP2PStats(),
  };
}

/**
 * 停止实例网格
 */
export function stopInstanceMesh() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  try { p2p?.shutdown(); } catch { /* ignore */ }
  p2p = null;
  p2pBootstrapped = false;
  // FIX-WS-SINGLETON: 取消待执行的退避重连，防止 stop 之后「复活」重连
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (wsSocket) {
    const old = wsSocket;
    wsSocket = null;
    try { old.removeAllListeners(); old.close(1000, 'shutdown'); } catch { /* ignore */ }
  }
  console.log('[Mesh] 已停止');
}

// ── 别名（兼容 index.ts 旧接线名）──
export const p2pConnect = connectP2PTo;
export const isP2PConnected = (peerId: string): boolean => !!p2p && p2p.isConnected(peerId);
