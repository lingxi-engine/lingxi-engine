import fs from 'node:fs';

const F = 'index.ts';
let src = fs.readFileSync(F, 'utf8');
const CRLF = src.includes('\r\n');
const applied = [];

function norm(s) { return CRLF ? s.replace(/\n/g, '\r\n') : s; }

function rep(name, from, to) {
  const f = norm(from);
  if (!src.includes(f)) { console.log('SKIP (not found):', name); return; }
  src = src.replace(f, norm(to));
  applied.push(name);
}

rep('chats-messages-uid',
`      const jwtUser = (req as any).user;
      const uid = String(jwtUser?.sub || jwtUser?.numeric_id || '');
      const isAdmin = (jwtUser?.roles || []).includes('admin');
      const aliasIds: string[] = [chatId];`,
`      const jwtUser = (req as any).user;
      // 2026-12-31 FIX（好友聊天 P0）：原来 uid 取「sub || numeric_id」—— sub 有值时
      // 永远拿不到数字 ID，而好友私聊的参与者写的是数字 ID（前端 openChatFriend /
      // same-instance-social.safeChatId），刚加上的好友点进去看消息恒定 403。
      // 统一走 identityCandidates()：「我是谁」= 内部 ID + 数字 ID 全集。
      const uidList = identityCandidates(jwtUser, req.query.clientId);
      const uid = uidList[0] || '';
      const isAdmin = (jwtUser?.roles || []).includes('admin');
      const aliasIds: string[] = [chatId];`);

rep('chats-messages-ismine',
`      const isMine = (id: string) => (db.getChatParticipants(id) || []).some(
        (p: any) => String(p.user_id) === uid || String(p.agent_id) === uid
      );
      const mineIds = aliasIds.filter(isMine);`,
`      const isMine = (id: string) => isMemberOf(
        (db.getChatParticipants(id) || []).flatMap((p: any) => [p.user_id, p.agent_id]),
        uidList,
      );
      const mineIds = aliasIds.filter(isMine);`);

rep('search-messages-chatid',
`        if (!canSearchAll) {
          const participants = db.getChatParticipants(chatId) || [];
          const isParticipant = participants.some((p: any) => String(p.user_id) === uid || String(p.agent_id) === uid);
          if (!isParticipant) return res.status(403).json({ error: '无权搜索此会话消息' });`,
`        if (!canSearchAll) {
          // 2026-12-31 FIX：与 /api/chats/:id/messages 同一把尺子（候选集交集），
          // 否则好友私聊（参与者=数字 ID）在有 sub 的账号下搜不到自己的消息。
          const participants = db.getChatParticipants(chatId) || [];
          const isParticipant = isMemberOf(
            participants.flatMap((p: any) => [p.user_id, p.agent_id]),
            identityCandidates(jwtUser, req.query.clientId),
          );
          if (!isParticipant) return res.status(403).json({ error: '无权搜索此会话消息' });`);

fs.writeFileSync(F, src, 'utf8');
console.log('applied:', applied.join(', ') || '(none)');
