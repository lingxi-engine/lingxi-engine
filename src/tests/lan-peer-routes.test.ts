import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('LAN peer route wiring', () => {
  const indexSource = fs.readFileSync(path.resolve(process.cwd(), 'index.ts'), 'utf8');

  it('LAN Social 实例在好友路由注册前完成初始化', () => {
    const initAt = indexSource.indexOf('const lanSocial = new LanSocialHub');
    const registerAt = indexSource.indexOf('registerFriendsChatsRoutes(app');
    expect(initAt).toBeGreaterThan(-1);
    expect(registerAt).toBeGreaterThan(-1);
    expect(initAt).toBeLessThan(registerAt);
  });

  it('私聊和密钥交换同时接入 HTTP 与 Mesh 分发', () => {
    for (const rpcPath of ['/api/lan/peer/private-message', '/api/lan/peer/key-exchange']) {
      expect(indexSource).toContain(`app.post('${rpcPath}'`);
      expect(indexSource).toContain(`case '${rpcPath}'`);
    }
  });
});
