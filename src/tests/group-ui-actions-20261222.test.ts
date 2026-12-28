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
 *
 * 2026-12-28 更新（FIX-20261228-social-consent）：同实例建群改为「需被拉者同意」——
 *   · 只有 allowGroupPull=true 的成员才直拉（directAddNids），其余落 pending 邀请；
 *   · 响应不再回传 invitedMembers 原始用户行（含邮箱等敏感列），改回 gPub 安全摘要。
 *   本文件同步收紧断言：既保留「必须写 lan_groups/成员行」，也锁死上述两条新不变式。
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const root = process.cwd();
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

// 同实例建群分支：从隐私判定（directAddNids）起锚，到安全响应为止
const BRANCH_RE = /const directAddNids[\s\S]{0,7000}?return res\.json\(\{ \.\.\.gPub, chatMode/;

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
    const m = s.match(BRANCH_RE);
    expect(m, '未找到同实例建群分支').toBeTruthy();
    expect(m![0]).toContain('createLanGroup(');
    expect(m![0]).toContain('addLanGroupMember(');
  });

  it('同实例建群遵守「需被拉者同意」：传 directAddNids + 未同意者落 pending 邀请', () => {
    const s = index();
    const m = s.match(BRANCH_RE);
    expect(m, '未找到同实例建群分支').toBeTruthy();
    const body = m![0];
    // 直拉名单必须来自隐私开关，不能无条件把所有人塞进群
    expect(body).toContain('getUserPrivacySettings');
    expect(body).toContain('allowGroupPull');
    expect(body).toContain('{ directAddNids }');
    // 成员表只写群主 + 允许直拉者
    expect(body).toContain('const directRows');
    // 未同意者落邀请并广播待接受
    expect(body).toContain('saveLanGroupInvite(');
    expect(body).toContain("'lan.group.invite.pending'");
  });

  it('建群响应不回传 invitedMembers 原始用户行（防邮箱等敏感列泄漏）', () => {
    const s = index();
    const m = s.match(BRANCH_RE);
    expect(m, '未找到同实例建群分支').toBeTruthy();
    const body = m![0];
    expect(body).toContain('invitedMembers: _invitedRows');
    expect(body).not.toMatch(/res\.json\(\{ \.\.\.g, /);
  });
});
