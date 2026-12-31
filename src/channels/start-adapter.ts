/**
 * 渠道适配器启动接线（从 index.ts 抽出，纯结构性拆分）。
 * 启用渠道时按类型实例化对应适配器并挂载到 ChannelManager。
 * 依赖通过 deps 注入，行为与原 index.ts 内联实现完全一致。
 */
import type { AgentManager } from '../agents/manager.js';
import type { MessageRouter } from '../core/router.js';
import type { DB } from '../storage/db.js';
import { DiscordAdapter } from './discord.js';
import { FeishuAdapter } from './feishu.js';
import { IMessageAdapter } from './imessage.js';
import type { ChannelManager } from './manager.js';
import { QQBotAdapter } from './qqbot.js';
import { SignalAdapter } from './signal.js';
import { SlackAdapter } from './slack.js';
import { TelegramAdapter } from './telegram.js';
import { WeChatAdapter } from './wechat.js';
import { WhatsAppAdapter } from './whatsapp.js';

export interface ChannelAdapterDeps {
  channelManager: ChannelManager;
  router: MessageRouter;
  manager: AgentManager;
  db: DB;
  telegramAdapter: TelegramAdapter | null;
}

export async function startChannelAdapter(ch: any, deps: ChannelAdapterDeps): Promise<void> {
  const { channelManager, router, manager, db, telegramAdapter } = deps;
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
