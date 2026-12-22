/**
 * 群组管理入口（邀请成员 / 退出群组 / 删除群组）+ 同实例建群写入 lan_groups —— 回归测试（2026-12-22）
 *
 * 锁死不变式：
 *   1. 两份 HTML 的群组标题栏都有 邀请/退出/删除 三个按钮（调用 lanShowGroupInvite/lanLeaveCurrentGroup/lanDeleteCurrentGroup）
 *   2. app.js 有这三个函数，且分别调用后端 /api/lan/group-invite-member、/api/lan/leave-group、/api/lan/delete-group
 *   3. i18n.js 7 种语言都有 social.groupInvite/groupLeave/groupDelete/groupConfirmAct
 *   4. index.ts 的 /api/lan/group-create 同实例分支（createSameInstanceGroup 成功）会写 lan_groups + lan_group_members，
 *      否则前端群组页 (/api/lan/groups) 看不到群、邀请/退出/删除全报「群组不存在」
 *   5. 群组管理复用成员多选面板：_lanPickerMode=invite 时提交走 lanPickerInvite（不是重新建群）
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const root = process.cwd();
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

describe('群组管理按钮（两份 HTML）', () => {
  for (const p of ['web/index.html', 'web/chat/index.html']) {
    it(`${p} 群组标题栏有 邀请/退出/删除 三个按钮`, () => {
      const html = read(p);
      expect(html).toContain('id="lanGroupInviteBtn"');
      expect(html).toContain('id="lanGroupLeaveBtn"');
      expect(html).toContain('id="lanGroupDeleteBtn"');
      expect(html).toMatch(/onclick="lanShowGroupInvite\(\)"/);
      expect(html).toMatch(/onclick="lanLeaveCurrentGroup\(\)"/);
      expect(html).toMatch(/onclick="lanDeleteCurrentGroup\(\)"/);
    });
  }
});

describe('app.js 群组管理实现', () => {
  const js = () => read('web/js/app.js');

  it('定义了 邀请/退出/删除 三个函数', () => {
    const s = js();
    expect(s).toMatch(/async function lanShowGroupInvite\(\)/);
    expect(s).toMatch(/async function lanLeaveCurrentGroup\(\)/);
    expect(s).toMatch(/async function lanDeleteCurrentGroup\(\)/);
  });

  it('分别调用后端对应接口', () => {
    const s = js();
    expect(s).toContain("api('/api/lan/group-invite-member', 'POST'");
    expect(s).toContain("api('/api/lan/leave-group', 'POST'");
    expect(s).toContain("api('/api/lan/delete-group', 'POST'");
  });

  it('邀请复用成员多选面板（_lanPickerMode=invite → lanPickerInvite）', () => {
    const s = js();
    expect(s).toContain("_lanPickerMode = 'invite'");
    expect(s).toContain('async function lanPickerInvite()');
    expect(s).toContain('function lanPickerSubmit()');
    expect(s).toContain("_lanPickerMode === 'invite' ? lanPickerInvite() : lanPickerCreate()");
    // 关闭面板/新建入口都要重置模式，避免上一次邀请模式残留
    expect(s).toMatch(/function hideLanPicker\(\) \{[^}]*_lanPickerMode = 'create'/);
    expect(s).toMatch(/async function lanShowCreateGroup\(\) \{[^}]*lanResetPickerMode\(\)/);
  });
});

describe('i18n 7 种语言都补齐群组管理键', () => {
  it('每语言各含 4 个新 key（共 7 × 4）', () => {
    const s = read('web/js/i18n.js');
    const count = (k: string) => (s.match(new RegExp(`'${k}':`, 'g')) || []).length;
    for (const k of ['social.groupInvite', 'social.groupLeave', 'social.groupDelete', 'social.groupConfirmAct']) {
      expect(count(k), k).toBe(7);
    }
  });
});

describe('同实例建群写入 lan_groups（否则群组页看不到 / 三个按钮全失效）', () => {
  const index = () => read('index.ts');

  it('index.ts 引入 createLanGroup/addLanGroupMember 并用于 group-create', () => {
    const s = index();
    expect(s).toContain('createLanGroup');
    expect(s).toContain('addLanGroupMember');
    // 同实例分支里，createSameInstanceGroup 成功后要落 lan_groups 与成员行
    const m = s.match(/const g = createSameInstanceGroup\([\s\S]{0,2500}?return res\.json\(\{ \.\.\.g, chatMode/);
    expect(m, '未找到同实例建群分支').toBeTruthy();
    expect(m![0]).toContain('createLanGroup(');
    expect(m![0]).toContain('addLanGroupMember(');
  });
});
