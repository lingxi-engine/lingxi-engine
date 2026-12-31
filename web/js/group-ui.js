/**
 * 局域网社交 (LAN Social) 前端 —— 从 web/js/app.js 按职责拆分。
 * 含：邻居/好友/群组列表渲染、搜索、好友申请/响应、群邀请接受/拒绝、邀请入群。
 * 纯结构性迁移：函数与状态变量逐字保留。本文件须在 app.js 之前加载（经典脚本，
 * 共享全局词法作用域）；群组建群/成员选择器等仍留在 app.js，运行时互相经全局符号调用。
 */
// ══════════════════════════════════════════════════════════。
// 局域网社交 (LAN Social) 前端
// ══════════════════════════════════════════════════════════。
let lanTab = 'peers';
let lanSelf = null;
let lanCurrentGroup = null;      // 当前打开的群组对。
let lanStreaming = {};           // msgId -> {el, content} 智能体打字气。
let lanSearchTimer = null;
let lanMeId = null;              // 真实登录用户 id（user-xxxx。

// 返回当前登录用户 id（优先用 /api/auth/me 解析出的真实 id。
function lanMyId() { return lanMeId || clientId; }

async function loadSocial() {
  if (typeof PLATFORM_SOCIAL_ON !== 'undefined' && !PLATFORM_SOCIAL_ON) return;
  // 解析真实登录用户 id（从云平台获取，引擎 JWT_SECRET 与平台不同，相对路径会验签失败）
  if (!lanMeId && authToken) {
    try {
      const d = await platformApi('/api/user/me', 'GET');
      if (d && d.ok && d.user) lanMeId = d.user.id || d.user.sub || null;
    } catch(_e) {}
  }
  api('/api/lan/status', 'GET').then(d => {
    if (d && d.ok) {
      lanSelf = d;
      const badge = document.getElementById('lanSelfBadge');
      if (badge) badge.textContent = t('social.selfBadge', {ip: d.lanIp || '?', n: d.peerCount || 0});
    }
  }).catch(() => {});
  lanRefresh();
}

function lanSwitchTab(tab) {
  lanTab = tab;
  ['peers', 'friends', 'groups'].forEach(k => {
    const b = document.getElementById('lanTab' + k.charAt(0).toUpperCase() + k.slice(1));
    if (b) { b.style.background = k === tab ? 'var(--accent)' : 'var(--bg3)'; b.style.color = k === tab ? '#fff' : 'var(--text2)'; }
  });
  document.getElementById('lanSearchInput').value = '';
  lanRefresh();
}

function lanRefresh() {
  const list = document.getElementById('lanList');
  if (lanTab === 'peers') {
    api('/api/lan/peers', 'GET').then(d => lanRenderPeers((d && d.peers) || []));
  } else if (lanTab === 'friends') {
    if (!authToken) { list.innerHTML = '<div class="empty">' + t('social.loginToView') + '</div>'; return; }
    Promise.all([
      platformApi('/api/lan/friend-requests?userId=' + encodeURIComponent(lanMeId || clientId), 'GET'),
      platformApi('/api/lan/friends?userId=' + encodeURIComponent(lanMeId || clientId), 'GET'),
    ]).then(([rq, fr]) => lanRenderFriends((rq && rq.incoming) || [], (fr && fr.friends) || []));
  } else {
    // 群组 tab：同时拉「待确认群邀请」（需登录；未登录或失败则按空列表处理）
    const invitesP = authToken
      ? api('/api/lan/group-invites?userId=' + encodeURIComponent(lanMyId()), 'GET').then(d => (d && d.invites) || []).catch(() => [])
      : Promise.resolve([]);
    Promise.all([api('/api/lan/groups', 'GET').then(d => (d && d.groups) || []), invitesP])
      .then(([groups, invites]) => lanRenderGroups(groups, invites));
  }
}

function lanSearch() {
  const q = document.getElementById('lanSearchInput').value.trim();
  if (lanSearchTimer) clearTimeout(lanSearchTimer);
  if (!q) { lanRefresh(); return; }
  lanSearchTimer = setTimeout(() => {
    const url = '/api/lan/search?q=' + encodeURIComponent(q);
    if (authToken) {
      platformApi(url, 'GET').then(d => {
        // v2.0.9: token 失效时清除旧 token 并回退本地免登录搜。
        if (!d || d.ok === false) { return api(url, 'GET'); }
        return d;
      }).then(d => lanRenderSearch((d && d.results) || []));
    } else {
      api(url, 'GET').then(d => lanRenderSearch((d && d.results) || []));
    }
  }, 250);
}

function lanRenderPeers(peers) {
  const list = document.getElementById('lanList');
  if (!peers.length) { list.innerHTML = '<div class="empty">' + t('social.noPeers') + '<br><span style="font-size:11px">' + t('social.noPeersHint') + '</span></div>'; return; }
  let html = '';
  for (const p of peers) {
    html += '<div style="background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:8px;margin-bottom:8px">';
    html += '<div style="font-size:12px;color:var(--accent);margin-bottom:4px">🖥️ ' + esc(p.lanIp) + ':' + p.port + ' <span style="color:var(--text3);font-size:10px">v' + esc(p.version) + '</span></div>';
    for (const u of (p.users || [])) {
      html += '<div style="display:flex;align-items:center;justify-content:space-between;padding:3px 0;font-size:12px">' +
        '<span>👤 ' + esc(u.displayName) + ' <span style="color:var(--text3)">#' + u.numericId + '</span></span>' +
        '<button class="btn-sm" onclick="lanAddFriend(' + u.numericId + ')">' + t('social.addFriend') + '</button></div>';
    }
    html += '</div>';
  }
  list.innerHTML = html;
}

function lanRenderSearch(results) {
  const list = document.getElementById('lanList');
  if (!results.length) { list.innerHTML = '<div class="empty">' + t('social.noUserMatch') + '</div>'; return; }
  let html = '<div style="font-size:11px;color:var(--text3);margin-bottom:6px">' + t('social.searchResults') + '</div>';
  for (const r of results) {
    const isMe = String(r.numericId) === String(lanMyId());
    html += '<div style="display:flex;align-items:center;justify-content:space-between;background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:8px;margin-bottom:6px;font-size:12px">' +
      '<span>' + (r.local ? '🏠' : '🌐') + ' ' + esc(r.displayName) + ' <span style="color:var(--text3)">#' + r.numericId + '</span></span>' +
      (isMe ? '<span style="color:var(--text3);font-size:10px">' + t('social.localMachine') + '</span>' :
        '<span style="display:flex;gap:4px"><button class="btn-sm" onclick="lanAddFriend(' + r.numericId + ')">' + t('social.addFriend') + '</button>' +
        '<button class="btn-sm" onclick="lanInviteToGroup(' + r.numericId + ')" title="邀请加入已有群组">拉入群</button></span>') +
      '</div>';
  }
  list.innerHTML = html;
}

function lanRenderFriends(incoming, friends) {
  const list = document.getElementById('lanList');
  let html = '';
  if (incoming.length) {
    html += '<div style="font-size:11px;color:var(--accent);margin:4px 0">' + t('social.friendRequests') + '</div>';
    for (const r of incoming) {
      html += '<div style="background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:8px;margin-bottom:6px;font-size:12px">' +
        '<div>👤 ' + esc(r.fromName || r.fromUserId) + (r.fromNumericId ? ' <span style="color:var(--text3)">#' + r.fromNumericId + '</span>' : '') + '</div>' +
        (r.message ? '<div style="color:var(--text3);font-size:11px;margin:2px 0">' + esc(r.message) + '</div>' : '') +
        '<div style="display:flex;gap:6px;margin-top:4px"><button class="btn-sm" style="background:#16a34a;color:#fff" onclick="lanRespondFriend(\'' + r.id + '\',\'accept\')">' + t('social.acceptBtn') + '</button>' +
        '<button class="btn-sm" onclick="lanRespondFriend(\'' + r.id + '\',\'reject\')">' + t('social.rejectBtn') + '</button></div></div>';
    }
  }
  html += '<div style="font-size:11px;color:var(--accent);margin:4px 0">' + t('social.myFriends') + '</div>';
  if (!friends.length) {
    html += '<div class="empty">' + t('social.noFriends') + '<br><span style="font-size:11px">' + t('social.noFriendsHint') + '</span></div>';
  } else {
    for (const f of friends) {
      html += '<div style="display:flex;align-items:center;justify-content:space-between;background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:8px;margin-bottom:6px;font-size:12px">' +
        '<span>👤 ' + esc(f.displayName) + (f.numericId ? ' <span style="color:var(--text3)">#' + f.numericId + '</span>' : '') + ' ' + (f.online ? '🟢' : '⚪') + '</span>' +
        (f.numericId ? '<button class="btn-sm" onclick="lanInviteToGroup(' + f.numericId + ')" title="邀请加入已有群组">拉入群</button>' : '') +
        '</div>';
    }
  }
  list.innerHTML = html;
}

function lanRenderGroups(groups, invites) {
  const list = document.getElementById('lanList');
  invites = invites || [];
  let html = '';
  // 顶部：待确认的群邀请（接收方确认，不再自动入群）
  if (invites.length) {
    html += '<div style="font-size:11px;color:var(--text3);margin:0 0 6px">' + t('social.pendingInvites') + ' (' + invites.length + ')</div>';
    for (const inv of invites) {
      html += '<div style="background:var(--bg);border:1px solid var(--accent);border-radius:8px;padding:10px;margin-bottom:6px">' +
        '<div style="font-size:12px">👥 ' + esc(t('social.groupInvitePending', { inviter: inv.inviterName || '?', group: inv.groupName || '' })) + '</div>' +
        '<div style="display:flex;gap:6px;margin-top:8px">' +
        '<button class="btn-sm" style="background:var(--accent);color:#fff" onclick="lanAcceptInvite(\'' + esc(inv.inviteId) + '\')">✅ ' + t('social.inviteAccept') + '</button>' +
        '<button class="btn-sm" onclick="lanRejectInvite(\'' + esc(inv.inviteId) + '\')">' + t('social.inviteReject') + '</button>' +
        '</div></div>';
    }
  }
  if (!groups.length && !invites.length) { list.innerHTML = '<div class="empty">' + t('social.noGroups') + '<br><span style="font-size:11px">' + t('social.noGroupsHint') + '</span></div>'; return; }
  for (const g of groups) {
    const active = lanCurrentGroup && lanCurrentGroup.id === g.id;
    html += '<div onclick="lanOpenGroup(\'' + g.id + '\')" style="cursor:pointer;background:' + (active ? 'var(--bg3)' : 'var(--bg)') + ';border:1px solid var(--border);border-radius:8px;padding:10px;margin-bottom:6px">' +
      '<div style="font-size:13px;font-weight:600">👥 ' + esc(g.name) + '</div>' +
      '<div style="font-size:11px;color:var(--text3);margin-top:2px">' + t('social.memberMode', {n: g.memberCount || 0, mode: esc(g.chatMode || 'free')}) + '</div></div>';
  }
  list.innerHTML = html;
}

// ── 20261227: 群邀请「接收方」确认（接受 / 拒绝）──
// 后端 /api/lan/group-invite/accept 会本地建群 + 回传创建者引擎；reject 仅更新状态。
async function lanAcceptInvite(inviteId) {
  if (!authToken) { toast(t('social.loginToView')); return; }
  try {
    const r = await api('/api/lan/group-invite/accept', 'POST', { inviteId: String(inviteId), userId: lanMyId() });
    if (r && r.ok) { toast(t('social.inviteAccepted', { name: r.name || '' })); if (r.groupId) lanOpenGroup(r.groupId); }
    else toast('⚠' + ((r && r.error) || t('err.operationFail')));
  } catch (e) { toast('⚠' + e.message); }
  lanRefresh();
}
async function lanRejectInvite(inviteId) {
  if (!authToken) { toast(t('social.loginToView')); return; }
  try {
    const r = await api('/api/lan/group-invite/reject', 'POST', { inviteId: String(inviteId), userId: lanMyId() });
    if (r && r.ok) toast(t('social.inviteRejected'));
    else toast('⚠' + ((r && r.error) || t('err.operationFail')));
  } catch (e) { toast('⚠' + e.message); }
  lanRefresh();
}

// ── P1: 拉好友入群（选择目标群组弹窗） ──
var _lanInviteNid = null;
async function lanInviteToGroup(numericId) {
  if (!authToken) { toast(t('social.loginToAdd')); return; }
  try {
    const d = await api('/api/lan/groups', 'GET');
    const groups = (d && d.groups) || [];
    if (!groups.length) { toast('还没有群组，请先创建群组'); lanShowCreateGroup(); return; }
    showLanGroupPicker(numericId, groups);
  } catch (e) { toast('⚠️ ' + e.message); }
}
function showLanGroupPicker(numericId, groups) {
  _lanInviteNid = Number(numericId);
  var old = document.getElementById('lanGroupPickerWrap');
  if (old) old.remove();
  var wrap = document.createElement('div');
  wrap.id = 'lanGroupPickerWrap';
  wrap.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.6);z-index:9999;display:flex;align-items:center;justify-content:center';
  wrap.innerHTML = '<div style="background:#1e1f26;border:1px solid #333;border-radius:10px;width:420px;max-width:92vw;max-height:80vh;display:flex;flex-direction:column">' +
    '<div style="padding:12px 16px;border-bottom:1px solid #333;font-size:14px;font-weight:600">👥 邀请 #' + numericId + ' 加入群组（可多选）</div>' +
    '<div style="flex:1;overflow-y:auto;padding:6px 0;min-height:100px">' +
    groups.map(function(g) {
      return '<label style="display:flex;align-items:center;gap:8px;padding:8px 16px;border-bottom:1px solid #222;cursor:pointer">' +
        '<input type="checkbox" class="lanGroupPickerCb" value="' + g.id + '">' +
        '<span style="font-size:13px;flex:1">👥 ' + esc(g.name) + ' <span style="color:#888;font-size:11px">(' + (g.memberCount || 0) + '人 · ' + esc(g.chatMode || 'free') + ')</span></span></label>';
    }).join('') +
    '</div>' +
    '<div style="padding:10px 16px;border-top:1px solid #333;display:flex;gap:8px;justify-content:flex-end">' +
    '<button class="btn-sm btn-accept" onclick="lanGroupPickerConfirm()">✓ 确认邀请</button>' +
    '<button class="btn-sm" onclick="hideLanGroupPicker()">' + t('common.cancel') + '</button>' +
    '</div></div>';
  wrap.addEventListener('click', function(e) { if (e.target === wrap) hideLanGroupPicker(); });
  document.body.appendChild(wrap);
}
function hideLanGroupPicker() { var w = document.getElementById('lanGroupPickerWrap'); if (w) w.remove(); _lanInviteNid = null; }
async function lanGroupPickerConfirm() {
  var gids = [];
  document.querySelectorAll('.lanGroupPickerCb:checked').forEach(function(cb) { gids.push(cb.value); });
  if (!gids.length) { toast('请至少选择一个群组'); return; }
  var okCount = 0, lastErr = '';
  for (var i = 0; i < gids.length; i++) {
    try {
      var r = await api('/api/lan/group-invite-member', 'POST', { groupId: gids[i], memberNumericIds: [_lanInviteNid], userId: lanMyId() });
      if (r && r.ok) okCount++; else lastErr = (r && r.error) || '邀请失败';
    } catch (e) { lastErr = e.message; }
  }
  hideLanGroupPicker();
  if (okCount) toast('✅ 已邀请加入 ' + okCount + ' 个群组' + (lastErr ? '（部分失败: ' + lastErr + '）' : ''));
  else toast('⚠️ ' + (lastErr || '邀请失败'));
  if (lanTab === 'groups') lanRefresh();
}

async function lanAddFriend(numericId) {
  if (!authToken) { toast(t('social.loginToAdd')); return; }
  askAddFriend(numericId); return; // v2.2.0: QQ/微信式验证弹窗替代原生 prompt
  try {
    const r = await platformApi('/api/lan/friend-request', 'POST', { fromUserId: lanMyId(), toNumericId: numericId, message });
    if (r && r.ok !== false && !r.error) toast(t('social.friendReqSent'));
    else toast('⚠' + (r.error || t('err.sendFail')));
  } catch (e) { toast('⚠' + e.message); }
}

async function lanRespondFriend(requestId, action) {
  try {
    const r = await platformApi('/api/lan/friend-respond', 'POST', { requestId, action, userId: lanMeId || clientId });
    if (r && !r.error) toast(action === 'accept' ? t('social.friendAdded') : t('friends.rejected'));
    else toast('⚠' + (r.error || t('err.operationFail')));
    lanRefresh();
  } catch (e) { toast('⚠' + e.message); }
}
