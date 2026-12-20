/**
 * 启动期辅助函数 · 2026-12-20 从根 index.ts 抽出（Monolith line ratchet）
 *
 * 抽出的三块与 HTTP 路由无关、只依赖 db + AgentManager，属于「进程启动/客户端连接」
 * 的一次性初始化逻辑，放进 index.ts 只会让这个 4800 行的根文件继续膨胀。
 *
 * 抽出的同时保持行为逐字不变（含 2026-12-05 那批静默 catch 修复的注释）。
 * index.ts 的 line ratchet 因此可以降档：4807 -> 见 .github/workflows/ci.yml。
 */
import { getDB, nextNumericId } from '../storage/db.js';

/**
 * 探测端口是否可用；autoPort 为 true 时被占用则自动 +1 顺延（最多 20 次）。
 * 用于单机多实例共存，避免 EADDRINUSE 直接崩溃。
 */
export async function resolveAvailablePort(startPort: number, autoPort: boolean): Promise<number> {
  const { createServer } = await import('net');
  const probe = (p: number) => new Promise<boolean>((resolve) => {
    const srv = createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(p, '0.0.0.0');
  });

  let p = startPort;
  for (let i = 0; i < (autoPort ? 20 : 1); i++) {
    if (await probe(p)) {
      if (p !== startPort) console.log(`[Port] ${startPort} 被占用，自动改用 ${p}`);
      return p;
    }
    if (!autoPort) break;
    p++;
  }
  console.error(`[FATAL] 端口 ${startPort} 已被占用。`);
  console.error(`  - 换端口: node index.ts --port ${startPort + 1}`);
  console.error(`  - 或自动顺延: node index.ts --auto-port`);
  console.error(`  - 多实例还需隔离数据: --data-dir data2`);
  process.exit(1);
}

export function setupDemoData(db: any, manager: any, toolRegistry?: any) {
  // 重启后重新绑定技能（ToolRegistry 是内存的，重启后空了）
  if (toolRegistry) {
    const agents = db.listAgents();
    for (const agent of agents) {
      toolRegistry.bindSkills(agent.id || agent.agent_id, ['general-assistant']);
    }
    if (agents.length > 0) console.log(`[Tools] ${agents.length} 个 Agent 已重新绑定通用助手技能`);
  }
}

// 访客连接时自动创建专属用户 + 聊天 + Agent
export function ensureUserSetup(clientId: string, db: any, manager: any, toolRegistry?: any) {
  try {
    const existing = db.getUser(clientId);
    if (existing) {
      // 用户已存在：更新状态为在线 + 补 numeric_id
            try {
              const raw = getDB();
              if (!existing.numeric_id) {
                const nextId = nextNumericId();
                raw.run(`UPDATE users SET numeric_id = ?, display_name = CASE WHEN display_name = '访客' OR display_name IS NULL THEN ? ELSE display_name END WHERE id = ?`, [nextId, `用户${nextId}`, clientId]);
              }
              raw.run('UPDATE users SET status = ?, last_active_at = ? WHERE id = ?', ['online', Date.now(), clientId]);
            } catch (e: any) {
              // 2026-12-05 FIX：原来写 catch {} 完全静默。上面那条 UPDATE 曾因 SQL 双引号字面量
              // （display_name = "访客"）在 better-sqlite3 下必抛 no such column，
              // 导致 numeric_id 补分配与 status=online 一起被跳过，且每次连接白耗一个 nextNumericId() 序号。
              // 现在 SQL 已改单引号；这里保留告警，避免再出现「静默失败 + 无人知晓」。
              console.warn(`[UserSetup] 访客 ${clientId} 状态/numeric_id 更新失败: ${e.message}`);
            }
      const chats = db.listChats();
      const userChats = chats.filter((c: any) => {
        const ps = db.getChatParticipants(c.id);
        return ps.some((p: any) => p.user_id === clientId);
      });
      if (userChats.length > 0) return;
      // 用户存在但没有聊天，创建一个
      const agent = manager.register(clientId, 'AI助手', '你是一个友好实用的AI助手，可帮用户查信息、回答问题、搜索资料。文件操作在安全沙箱内进行。shell_exec仅在沙箱开启且命令在白名单内时才可用。', 'semi');
      const chatId = `chat-${clientId}`;
      db.createChat(chatId, 'private');
      db.addParticipant(`p-${clientId}-user`, chatId, clientId, undefined, 'owner');
      db.addParticipant(`p-${clientId}-agent`, chatId, undefined, agent.id, 'agent');
      if (toolRegistry) toolRegistry.bindSkills(agent.id, ['general-assistant']);
      console.log('[Auto] 为已有用户创建聊天:', clientId);
      return;
    }
    // 全新用户
        const nextId = nextNumericId();
        db.createUser(clientId, `用户${nextId}`);
        const raw = getDB();
        raw.run('UPDATE users SET numeric_id = ?, status = ?, display_name = ? WHERE id = ?', [nextId, 'online', `用户${nextId}`, clientId]);
    const agent = manager.register(clientId, 'AI助手', '你是一个友好实用的AI助手，可帮用户查信息、回答问题、搜索资料。文件操作在安全沙箱内进行。shell_exec仅在沙箱开启且命令在白名单内时才可用。', 'semi');
    const chatId = `chat-${clientId}`;
    db.createChat(chatId, 'private');
    db.addParticipant(`p-${clientId}-user`, chatId, clientId, undefined, 'owner');
    db.addParticipant(`p-${clientId}-agent`, chatId, undefined, agent.id, 'agent');
    if (toolRegistry) toolRegistry.bindSkills(agent.id, ['general-assistant']);
    console.log('[Auto] 新用户就绪:', clientId, '数字ID:', nextId);
  } catch (err: any) {
    console.error('[Auto] 用户设置失败:', clientId, err.message || err);
  }
}
