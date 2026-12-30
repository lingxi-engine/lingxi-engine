// ── Error Guard ──
// fix: onerror must not depend on t()/toast() (i18n.js may not be ready -> secondary throw floods console)
(function () {
  function _safeToast(msg) {
    try {
      var el = document.getElementById('toast');
      if (el) {
        el.textContent = msg;
        el.classList.add('show');
        clearTimeout(_safeToast._t);
        _safeToast._t = setTimeout(function () { el.classList.remove('show'); }, 3500);
        return;
      }
    } catch (e) {}
    try { console.error('[JS Error]', msg); } catch (e) {}
  }
  window.onerror = function (msg, url, line) {
    var text = String(msg || 'unknown error');
    var label;
    try {
      label = (typeof window.t === 'function')
        ? window.t('err.jsError', { msg: text.slice(0, 60) })
        : ('JS error: ' + text.slice(0, 60));
    } catch (e) { label = 'JS error: ' + text.slice(0, 60); }
    _safeToast(label);
    try { console.error('[GlobalError]', msg, 'at', (url || '') + ':' + line); } catch (e) {}
    return false;
  };
  window.addEventListener('unhandledrejection', function (e) {
    try { console.error('[Unhandled]', e && e.reason); } catch (err) {}
  });
})();
// ── 401 自动续期拦截器（web/js/auth-refresh.js 提供，2026-11-19）──
// access token 7 天过期后由 fetch 层单飞续期并重放原请求；续期失败清 token 弹登录框。
if (window.LxAuthRefresh) { try { window.LxAuthRefresh.install(); } catch (e) {} }
window.addEventListener('lx-auth-refreshed', function (e) {
  try { authToken = (e && e.detail && e.detail.accessToken) || localStorage.getItem('authToken') || null; } catch (err) {}
});
window.addEventListener('lx-auth-expired', function () {
  try { authToken = null; } catch (err) {}
  try { showLoginModal(); } catch (err) {}
});


// ── Hardened uncaught-error capture (2026-11-06): surface real JS errors in App WebView ──
// The /app/ console page has no onerror handler; any throw here is invisible on the phone.
// We log to console AND keep a ring buffer readable via window.__lastErrors for debugging.
(function () {
  try {
    window.__lastErrors = [];
    function _push(kind, msg, src, line) {
      try {
        window.__lastErrors.push({ kind: kind, msg: String(msg).slice(0, 300), src: String(src || '').slice(-120), line: line, t: Date.now() });
        if (window.__lastErrors.length > 30) window.__lastErrors.shift();
      } catch (e) {}
    }
    var _prevOnerror = window.onerror;
    window.onerror = function (msg, src, line, col, err) {
      _push('error', msg, src, line);
      try { if (typeof _prevOnerror === 'function') return _prevOnerror.apply(this, arguments); } catch (e) {}
      return false;
    };
    window.addEventListener('unhandledrejection', function (e) {
      _push('unhandledrejection', e && e.reason && (e.reason.stack || e.reason.message || e.reason), '', 0);
    });
  } catch (e) {}
})();

// ── State ──
let ws = null, clientId = null, currentChat = null;
let myChats = [], unreadCounts = {}, reconnectAttempts = 0, reconnectTimer = null;
let myFriends = [], incomingRequests = [], searchResults = [], currentFriendTab = 'friends';
let agentGrantRequests = [];
let agentGrantExpiring = { asOwner: [], asGrantee: [] };
let agentGrantSel = {};
let requestNotifyCount = 0, currentFile = null, isMentioning = false, mentionList = [], mentionIndex = -1;
// 乐观渲染去重：记录客户端已立即渲染的消息，服务端回传时跳过避免重。
const _optimisticSent = new Set();
let streamingMsgs = {};
// v2.8.x FIX-SUBAGENT-THINK: 子代理实时思考缓冲（id -> 文本）。后端 subagent.think 事件追加，
//   subagent.result 到达后释放（此时 task.reasoning 已持久化，由 /api/subagents 提供）
let subagentThink = {};
// 流式收尾后短暂保留 msgId → 已渲染的气泡段（segments），供随后的 message.new 按 msgId 校正而非重复追加
let recentStreamed = {};
let connectIntended = false;
let queueFlushAt = {};     // chatId -> 最近一次自动放行的时刻（1s 冷却，防复位风暴一次放出多条）
let sendQueue = [];        // 排队消息：Agent 回复中时先存这里，回复结束后按序自动发。
let generatingChats = {};  // chatId -> 当前进行中的回复数（start/end 成对，用于判断是。生成。。

// ── [STOP-RESET 20261231] 流式活动看门狗 ──
//   后端每 3s 广播 agent.streaming.heartbeat；只要流还活着就刷新 lastSeen。
//   end 事件一旦丢失（停止/异常路径），90s 无活动即自动复位，避免停止按钮常亮 + 输入永久排队。
let streamLastSeen = {};            // msgId -> { ts, chatId }
const STREAM_IDLE_MS = 90000;       // 90s 无活动判定 end 丢失
const STREAM_WATCH_INTERVAL = 15000;
let _streamWatchdogTimer = null;
function touchStream(msgId, chatId) {
  if (!msgId) return;
  var prev = streamLastSeen[msgId];
  streamLastSeen[msgId] = { ts: Date.now(), chatId: chatId || (prev && prev.chatId) || null };
  if (!_streamWatchdogTimer) {
    _streamWatchdogTimer = setInterval(function () {
      var now = Date.now();
      for (var mid in streamLastSeen) {
        var rec = streamLastSeen[mid];
        if (!rec || now - rec.ts <= STREAM_IDLE_MS) continue;
        delete streamLastSeen[mid];
        console.warn('[StreamWatchdog] ' + mid + ' 无活动 ' + Math.round((now - rec.ts) / 1000) + 's，判定 end 事件丢失，强制复位 chatId=' + rec.chatId);
        var s = streamingMsgs[mid];
        if (s) { try { streamFinish(s); } catch (e) {} delete streamingMsgs[mid]; }
        if (rec.chatId) forceResetGenerating(rec.chatId);
      }
    }, STREAM_WATCH_INTERVAL);
  }
}
let _currentAskGoalId = null;  // 当前反问的目标ID，供多选表单按钮回溯使。

// 持久化未读计数（v2.1.3: 。web/app.js 同步过来，F5 刷新后保留未读红点）
function saveUnreadCounts() {
  try { localStorage.setItem('lingxi-unread', JSON.stringify(unreadCounts)); } catch(e) {}
}
function restoreUnreadCounts() {
  try { unreadCounts = JSON.parse(localStorage.getItem('lingxi-unread') || '{}'); } catch(e) { unreadCounts = {}; }
}

// ══。Panel Switching ══。
function switchPanel(name) {
  document.querySelectorAll('.nav-tab').forEach(t => t.classList.toggle('active', t.dataset.panel === name));
  document.querySelectorAll('.content-panel').forEach(p => p.classList.toggle('active', p.id === 'panel-' + name));
  if (name === 'market') loadMarket();
  if (name === 'tools') loadTools();
  if (name === 'social') { if (typeof PLATFORM_SOCIAL_ON !== 'undefined' && !PLATFORM_SOCIAL_ON) return; loadSocial(); }
}

let marketTab = 'browse';
let currentDetailId = null;

function switchMarketTab(tab) {
  marketTab = tab;
  document.getElementById('marketTabBrowse').style.background = tab === 'browse' ? 'var(--accent)' : 'var(--bg3)';
  document.getElementById('marketTabBrowse').style.color = tab === 'browse' ? '#fff' : 'var(--text2)';
  document.getElementById('marketTabMine').style.background = tab === 'mine' ? 'var(--accent)' : 'var(--bg3)';
  document.getElementById('marketTabMine').style.color = tab === 'mine' ? '#fff' : 'var(--text2)';
  loadMarket();
}

function showPublishForm() {
  if (!featOn('market')) return; // v2.4.3: 市场关闭时别开发布表单
  document.getElementById('publishForm').style.display = 'block';
}

function featOn(key) { try { return !!(typeof FEATURES !== 'undefined' && FEATURES && FEATURES[key] === true); } catch (e) { return false; } }

async function loadMarket() {
  // v2.4.3: 市场总开关关闭、或 /api/features 还没返回时直接跳过，避免打已退役的 /api/market/*（后端 hard 404）
  if (!featOn('market')) return;
  const search = document.getElementById('marketSearch')?.value?.toLowerCase() || '';
  const cat = document.getElementById('marketCategory')?.value || '';
  const sort = document.getElementById('marketSort')?.value || 'hot';
  const grid = document.getElementById('listingGrid');
  try {
    const d = await api('/api/market/list', 'GET');
    let listings = d.listings || [];
    // 筛。
    if (cat) listings = listings.filter(l => l.category === cat);
    if (search) listings = listings.filter(l => (l.title||'').toLowerCase().includes(search) || (l.description||'').toLowerCase().includes(search) || (l.tags||'').includes(search));
    // 我的/浏览
    if (marketTab === 'mine') listings = listings.filter(l => String(l.publisher_id) === String(localStorage.getItem('userId') || clientId || ''));
    // 排序
    if (sort === 'new') listings.sort((a,b) => b.created_at - a.created_at);
    else if (sort === 'rating') listings.sort((a,b) => (b.rating||0) - (a.rating||0));
    else listings.sort((a,b) => (b.hire_count||0) - (a.hire_count||0));
    if (!listings.length) { grid.innerHTML = '<div class="empty">'+t('market.noAgents')+'</div>'; return; }
    grid.innerHTML = listings.map(l => `
      <div class="card" style="cursor:pointer" onclick="showDetail(event,'${l.id}')">
        <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--text3)">
          <span>${esc(l.category)}</span><span>${l.currency==='usd'?'$':l.currency==='cny'?'¥':'🪙'}${l.price||0} · ${l.hire_count||0}${t('market.hiresUnit')}</span>
        </div>
        <h3>${esc(l.title)}</h3>
        <p>${esc(l.description||'').substring(0,80)}</p>
        <div class="tags">${(function(){ try { return JSON.parse(l.tags||'[]'); } catch(e) { return []; } })().map(tg=>'<span class="tag">'+esc(tg)+'</span>').join('')}</div>
        <div class="card-footer"><span class="price">${l.currency==='usd'?'$':l.currency==='cny'?'¥':'🪙'}${l.price||0}${l.currency==='credits'?' '+t('market.points'):''}</span><button class="btn primary" onclick="event.stopPropagation();hireAgent('${l.id}')">🤝</button></div>
      </div>`).join('');
  } catch(e) { grid.innerHTML = '<div class="empty">'+t('err.loadFail')+'</div>'; }
}

function showDetail(e, id) {
  const d = JSON.parse(JSON.stringify(
    [...document.getElementById('listingGrid').querySelectorAll('.card')].map(c => ({
      title: c.querySelector('h3')?.textContent,
      desc: c.querySelector('p')?.textContent,
      cat: c.querySelector('span')?.textContent,
    }))
  ));
  currentDetailId = id;
  // 重新。server 取完整数。
  fetch('/api/market/list').then(r => r.json()).then(data => {
    const l = (data.listings||[]).find(x => x.id === id);
    if (!l) return;
    document.getElementById('detailTitle').textContent = l.title;
    document.getElementById('detailDesc').textContent = l.description || t('market.noDesc');
    document.getElementById('detailCat').textContent = l.category;
    document.getElementById('detailRating').textContent = '⭐' + (l.rating||0);
    document.getElementById('detailHires').textContent = l.hire_count||0;
    document.getElementById('detailTags').innerHTML = JSON.parse(l.tags||'[]').map(t=>'<span class="tag">'+esc(t)+'</span>').join('');
    document.getElementById('detailHireBtn').onclick = () => { hireAgent(id); closeDetail(); };
    document.getElementById('detailOverlay').style.display = 'block';
    document.getElementById('detailModal').style.display = 'block';
  });
}

function closeDetail() {
  document.getElementById('detailOverlay').style.display = 'none';
  document.getElementById('detailModal').style.display = 'none';
  currentDetailId = null;
}

function hireFromDetail() {
  if (currentDetailId) { hireAgent(currentDetailId); closeDetail(); }
}

async function publishAgent() {
  if (!featOn('market')) return toast(t('market.disabled')); // v2.4.3
  if (!clientId) return toast(t('toast.connectFirst'));
  const title = document.getElementById('pubTitle').value.trim();
  const desc = document.getElementById('pubDesc').value.trim();
  const category = document.getElementById('pubCategory').value;
  const itemType = (document.getElementById('pubItemType') || {}).value || 'agent';
  const currency = (document.getElementById('pubCurrency') || {}).value || 'credits';
  const price = parseFloat(document.getElementById('pubPrice').value) || 10;
  const tags = (document.getElementById('pubTags')?.value||'').split(',').map(s=>s.trim()).filter(Boolean);
  if (!title) return toast(t('toast.enterName'));
  try {
    const _uid = localStorage.getItem('userId') || clientId;
    const d = await api('/api/market/publish', 'POST', { agentId: clientId, publisherId: _uid, title, description: desc, category, price, currency, tags, itemType });
    if (d.ok) { toast(t('market.publishSuccess')); document.getElementById('publishForm').style.display='none'; loadMarket(); }
    else toast('⚠' + _errMsg(d, t('err.fail')));
  } catch(e) { toast(t('market.publishFail')); }
}

async function hireAgent(listingId) {
  if (!featOn('market')) return toast(t('market.disabled')); // v2.4.3
  if (!clientId) return toast(t('toast.connectFirst'));
  if (!confirm(t('market.confirmHire'))) return;
  try {
    const _buyer = localStorage.getItem('userId') || clientId; const d = await api('/api/market/hire', 'POST', { listingId, buyerId: _buyer });
    if (d.ok) { toast(t('market.hireSuccess')); loadMarket(); }
    else toast('⚠' + _errMsg(d, t('err.fail')));
  } catch(e) { toast(t('market.hireFail')); }
}

async function loadTools() {
  try {
    const d = await api('/api/tools', 'GET');
    const tools = d.tools || [];
    document.getElementById('toolsGrid').innerHTML = tools.map(tool => `
      <div class="card"><h3>🔧 ${esc(tool.name||'?')}</h3><p style="font-size:12px;color:var(--text2)">${esc(tool.description||'')}</p></div>
    `).join('') || '<div class="empty">'+t('tools.none')+'</div>';
  } catch(e) { document.getElementById('toolsGrid').innerHTML = '<div class="empty">'+t('err.loadFail')+'</div>'; }
  loadRagDocs();
  loadWorkspace();
}

// ══。知识。(v2.0.6) ══。
async function loadRagDocs() {
  const el = document.getElementById('ragDocsList');
  if (!el) return;
  el.textContent = t('common.loading');
  try {
    const d = await api('/api/rag/documents', 'GET');
    if (!d.ok) { el.textContent = '⚠' + _errMsg(d, t('err.loadFail')); return; }
    const docs = d.documents || [];
    if (!docs.length) { el.innerHTML = '<div style="color:var(--text3)">' + t('rag.noDocs') + '</div>'; return; }
    el.innerHTML = docs.map(doc => `<div style="display:flex;align-items:center;gap:8px;padding:6px;border-bottom:1px solid var(--border)">
      <span style="flex:1">📄 ${esc(doc.title)}${doc.chunkCount ? ' <span style="color:var(--text3);font-size:11px">(' + t('rag.chunks', {n: doc.chunkCount}) + ')</span>' : ''}</span>
      <button onclick="deleteRagDoc('${esc(doc.id)}')" style="background:none;border:none;color:var(--red);cursor:pointer">🗑</button>
    </div>`).join('');
  } catch(e) { el.textContent = '⚠' + (e.message || t('err.networkError')); }
}

async function addRagDoc() {
  const title = (document.getElementById('ragTitle')||{}).value?.trim();
  const source = (document.getElementById('ragSource')||{}).value?.trim();
  const content = (document.getElementById('ragContent')||{}).value?.trim();
  if (!title || !content) { toast(t('rag.fillTitleContent')); return; }
  try {
    const d = await api('/api/rag/documents', 'POST', { title, source, content, mimeType: 'text/plain' });
    if (d.ok) { toast(t('rag.added', {n: d.chunkCount||0})); loadRagDocs(); document.getElementById('ragContent').value=''; }
    else toast('⚠' + _errMsg(d, t('err.addFail')));
  } catch(e) { toast('⚠' + t('err.addFail') + ': ' + e.message); }
}

async function deleteRagDoc(id) {
  if (!confirm(t('rag.confirmDelete'))) return;
  try {
    const d = await api('/api/rag/documents/' + encodeURIComponent(id), 'DELETE');
    if (d.ok) { toast(t('toast.deleted')); loadRagDocs(); }
    else toast('⚠' + _errMsg(d, t('err.deleteFail')));
  } catch(e) { toast('⚠' + t('err.deleteFail')); }
}

async function searchRag() {
  const q = (document.getElementById('ragQuery')||{}).value?.trim();
  const out = document.getElementById('ragSearchOut');
  if (!q) { toast(t('rag.enterQuery')); return; }
  out.textContent = t('rag.searching');
  try {
    const d = await api('/api/rag/search?q=' + encodeURIComponent(q), 'GET');
    if (!d.ok) { out.textContent = '⚠' + _errMsg(d, t('rag.searchFail')); return; }
    const hits = d.hits || [];
    if (!hits.length) { out.innerHTML = '<div style="color:var(--text3)">' + t('search.noResult') + '</div>'; return; }
    out.innerHTML = hits.map((h,i) => `<div style="padding:6px;border-left:3px solid var(--accent);margin-bottom:6px;background:var(--bg2)">
      <div style="font-weight:600">[${i+1}] ${esc(h.docTitle||'')} <span style="color:var(--text3);font-size:11px">${t('rag.relevance', {score: h.score.toFixed ? h.score.toFixed(2) : h.score})}</span></div>
      <div style="color:var(--text2);font-size:11px">${esc((h.content||'').slice(0,200))}...</div>
    </div>`).join('');
  } catch(e) { out.textContent = '⚠' + t('rag.searchFail'); }
}

async function scanWorkspaceDocs() {
  if (!confirm(t('rag.confirmScan'))) return;
  try {
    const d = await api('/api/rag/scan-workspace', 'POST');
    if (d.ok) {
      toast(t('rag.scanDone', {imported: d.imported||0, skipped: d.skipped||0}));
      loadRagDocs();
    } else toast('⚠' + _errMsg(d, t('err.scanFail')));
  } catch(e) { toast('⚠' + t('err.scanFail') + ': ' + e.message); }
}

// ══。工作。(v2.0.6) ══。
async function loadWorkspace() {
  try {
    const d = await api('/api/workspace-mode', 'GET');
    if (!d) { return; }
    const modeSel = document.getElementById('wsModeSelect');
    if (modeSel) modeSel.value = d.mode || 'personal';
    const root = document.getElementById('wsRootInput');
    if (root) root.value = d.workspaceRoot || '';
    const info = document.getElementById('wsInfo');
    if (info) info.innerHTML = t('ws.currentPrefix') + '<b style="color:var(--accent)">' + esc(d.workspaceRoot||'') + '</b> ' + t('ws.modeInfo', {mode: d.mode==='collab'?t('ws.modeCollab'):t('ws.modePersonal')});
  } catch(e) {}
}

async function setWorkspaceMode() {
  const mode = document.getElementById('wsModeSelect').value;
  const root = (document.getElementById('wsRootInput').value || '').trim();
  try {
    const d = await api('/api/workspace-mode', 'POST', { mode, workspaceRoot: root || undefined });
    if (d && d.ok !== false) { toast(t('ws.switched', {mode})); loadWorkspace(); }
    else toast('⚠' + (d?.error || t('err.setFail')));
  } catch(e) { toast('⚠' + t('err.setFail') + ': ' + e.message); }
}

async function saveWorkspace() {
  setWorkspaceMode();
}

function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), 2500);
}

// ── 代码高亮 ──
// ── Markdown 渲染（v2.1.0 增强：块级 + 行内）──
// 说明：旧版只处理 ``` 代码块、表格、行内代码，正文里的换行会被 HTML 折叠，
// AI 的长回复在气泡里挤成一坨；也没有标题/粗体/列表，所以 `**加粗**`、`### 标题`
// 会以原文裸奔。现在补齐块级与行内规则，流式期间也能边流边成型。
function markdownToHtml(text) {
  if (text == null) return '';
  // 占位符仓库：先把代码块/行内代码抽走，避免被后续行内规则误伤
  const stash = [];
  const keep = (html) => { stash.push(html); return '\u0000' + (stash.length - 1) + '\u0000'; };

  // 1) 转义 HTML
  let html = esc(String(text));

  // 2) 转换 ``` 代码块（先抽成占位符）
  html = html.replace(/```(\w*)[ \t]*\r?\n([\s\S]*?)```/g, function(match, lang, code) {
    const safeLang = lang ? lang.replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;').replace(/>/g,'&gt;') : '';
    const langAttr = safeLang ? ' class="language-' + safeLang + '"' : '';
    return '\n' + keep('<pre><code' + langAttr + '>' + code.replace(/^\r?\n/, '').replace(/\s+$/, '') + '</code></pre>') + '\n';
  });

  // 3) 转换行内代码 `code`（同样抽成占位符）
  // v2.1.x: 反引号里的工作区文件路径（如 `docs/报告.md`、`src/index.ts`）→ 可点击链接，点击弹出预览
  html = html.replace(/`([^`\n]+)`/g, function(m, code) {
    const raw = code.replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&amp;/g,'&');
    if (isWorkspaceFilePath(raw)) {
      const attr = code.replace(/"/g,'&quot;');
      return keep('<a href="#" class="ws-file-link" data-path="' + attr + '" onclick="return openWorkspaceFile(this)" title="点击打开文件">📄 ' + code + '</a>');
    }
    return keep('<code>' + code + '</code>');
  });

  // 4) 转换 Markdown 表格
  html = parseMarkdownTable(html);

  // 5) 块级元素（标题 / 分隔线 / 引用 / 列表 / 段落）
  html = mdRenderBlocks(html);

  // 6) 行内元素（粗体 / 斜体 / 删除线 / 链接）
  html = mdRenderInline(html);

  // 7) 还原占位符
  html = html.replace(/\u0000(\d+)\u0000/g, function(m, i) { return stash[Number(i)] != null ? stash[Number(i)] : m; });
  return html;
}

// ── 工作区文件链接（v2.1.x）──
// 判断反引号里的内容是否像一个工作区文件路径：有目录分隔符 + 合法扩展名，不含空白/控制字符
function isWorkspaceFilePath(p) {
  if (!p || typeof p !== 'string') return false;
  if (p.length < 4 || p.length > 260) return false;
  if (/[\s\u0000-\u001f<>|*?]/.test(p)) return false;
  // 必须有扩展名（1~8 位字母数字）
  if (!/\.[A-Za-z0-9]{1,8}$/.test(p)) return false;
  // 必须含至少一个目录分隔符，且每一段非空（排除 v2.0.36 / 3.14 之类的纯数字点号串）
  // 剥离 Windows 盘符前缀（C:\ 或 C:/）后再做段检查；根目录单文件（无分隔符）不算链接
  const q = p.replace(/^[A-Za-z]:[\\/]/, '');
  if (!/[\\/]/.test(q)) return false;
  const segs = q.split(/[\\/]/).filter(Boolean);
  if (segs.length < 2) return false;
  for (const seg of segs) {
    if (!/^[\w\u4e00-\u9fa5.\- ()\[\]（）【】]+$/.test(seg)) return false;
  }
  return true;
}

// 点击文件链接：优先走后端 /api/workspace/file 预览；后端未就绪（404）则退化为复制路径
async function openWorkspaceFile(el) {
  const p = el && el.getAttribute ? el.getAttribute('data-path') : '';
  if (!p) return false;
  try {
    const r = await fetch('/api/workspace/file?path=' + encodeURIComponent(p), { credentials: 'same-origin' });
    if (r.ok) {
      const d = await r.json();
      if (d && d.ok) { showFilePreview(p, d.content || '', d.truncated); return false; }
      toast('打开失败：' + (d && d.error ? d.error : '未知错误'));
      return false;
    }
  } catch (e) { /* fallthrough */ }
  try { await navigator.clipboard.writeText(p); } catch (e) {}
  toast('已复制路径 ' + p + '（后端重启后可一键预览）');
  return false;
}

// 简易文件预览弹层（纯前端，不依赖后端模板）
function showFilePreview(path, content, truncated) {
  let wrap = document.getElementById('wsFilePreview');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.id = 'wsFilePreview';
    wrap.className = 'ws-file-preview';
    wrap.addEventListener('click', function(e) { if (e.target === wrap) wrap.style.display = 'none'; });
    document.body.appendChild(wrap);
  }
  const name = path.split(/[\\/]/).pop();
  wrap.innerHTML = '<div class="ws-file-box">' +
    '<div class="ws-file-head"><span class="ws-file-title">📄 ' + esc(name) + '</span>' +
    '<span class="ws-file-path">' + esc(path) + '</span>' +
    '<button class="ws-file-copy" onclick="navigator.clipboard.writeText(this.getAttribute(\'data-p\'));toast(\'已复制路径\')" data-p="' + esc(path).replace(/"/g, '&quot;') + '">复制路径</button>' +
    // ★ FIX-DOC-PREVIEW(2026-12-17): 报告（.docx/.xlsx/.pptx/.pdf）走 raw 直出，新标签页原生打开/另存
    '<button class="ws-file-open" onclick="window.open(\'/api/workspace/file?raw=1&path=\' + encodeURIComponent(this.getAttribute(\'data-p\')), \'_blank\')" data-p="' + esc(path).replace(/"/g, '&quot;') + '">新窗口打开</button>' +
    '<button class="ws-file-close" onclick="this.parentNode.parentNode.style.display=\'none\'">✕</button></div>' +
    '<pre class="ws-file-body">' + esc(content) + '</pre>' +
    (truncated ? '<div class="ws-file-foot">文件较大，仅显示前部分内容</div>' : '') +
    '</div>';
  wrap.style.display = 'flex';
}
// 块级渲染：逐行判定，列表/引用需要聚合连续行
function mdRenderBlocks(html) {
  const lines = String(html).split('\n');
  const out = [];
  let list = null; // { tag: ul|ol, items: [] }
  const flushList = () => {
    if (!list) return;
    out.push('<' + list.tag + '>' + list.items.map(function(it) { return '<li>' + it + '</li>'; }).join('') + '</' + list.tag + '>');
    list = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const s = line.trim();

    // 空行 → 断开列表
    if (!s) { flushList(); continue; }

    // 独占一行的占位符（代码块等）→ 原样输出，不包 <p>
    if (/^\u0000\d+\u0000$/.test(s)) { flushList(); out.push(s); continue; }

    // 已是块级 HTML（表格包装、嵌套结构）→ 原样输出
    if (/^<(div|table|pre|blockquote|ul|ol|h[1-6]|hr|p)\b/i.test(s)) { flushList(); out.push(s); continue; }

    // 标题 # ~ ######
    const h = s.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (h) { flushList(); out.push('<h' + h[1].length + ' class="md-h">' + h[2] + '</h' + h[1].length + '>'); continue; }

    // 分隔线
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(s)) { flushList(); out.push('<hr class="md-hr">'); continue; }

    // 引用（esc 之后 > 已变成 &gt;）
    if (/^&gt;\s?/.test(s)) {
      flushList();
      const q = [];
      while (i < lines.length && /^\s*&gt;\s?/.test(lines[i])) {
        q.push(lines[i].replace(/^\s*&gt;\s?/, ''));
        i++;
      }
      i--;
      out.push('<blockquote class="md-quote">' + q.join('<br>') + '</blockquote>');
      continue;
    }

    // 无序列表
    const ul = s.match(/^[-*+]\s+(\S.*)$/);
    if (ul) { if (!list || list.tag !== 'ul') { flushList(); list = { tag: 'ul', items: [] }; } list.items.push(ul[1]); continue; }

    // 有序列表
    const ol = s.match(/^\d+[.)]\s+(\S.*)$/);
    if (ol) { if (!list || list.tag !== 'ol') { flushList(); list = { tag: 'ol', items: [] }; } list.items.push(ol[1]); continue; }

    // 普通段落
    flushList();
    out.push('<p class="md-p">' + s + '</p>');
  }
  flushList();
  return out.join('\n');
}

// 行内渲染：粗体 / 斜体 / 删除线 / 链接
// 注意：不下划线斜体（_x_）—— 会在 snake_case 标识符上误伤，宁可少渲染也别渲染错。
function mdRenderInline(html) {
  let out = html;
  // 链接 [文本](url)—— 只放行 http/https/mailto，挡掉 javascript: 之类
  out = out.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, function(m, label, url) {
    if (!/^(https?:|mailto:|\/|#|\.)/i.test(url)) return m;
    return '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + label + '</a>';
  });
  // 删除线 ~~x~~
  out = out.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  // 粗体 **x**
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  // 斜体 *x*（要求紧跟非空白、结尾非空白，避免吃掉裸星号）
  out = out.replace(/(^|[^*\w])\*([^*\s][^*\n]*?)\*(?![*\w])/g, '$1<em>$2</em>');
  return out;
}

// 补齐未闭合的 ``` 围栏，让"半截代码块"在流式期间也能正常解析成 <pre><code>
function balanceCodeFences(text) {
  const n = (String(text).match(/```/g) || []).length;
  return (n % 2 === 1) ? String(text) + '\n```' : String(text);
}

function parseMarkdownTable(html) {
  // 匹配连续。| 的行块（兼容。无首尾管道符两种格式。
  const tableRegex = new RegExp('((?:^|\\n)((?:[^\\n]*\\|[^\\n]*(?:\\r?\\n|$))+))', 'g');
  return html.replace(tableRegex, function(block) {
    var lines = block.trim().split(/\r?\n/).filter(function(l) { return l.trim(); });
    if (lines.length < 2) return block;

    // 第一行必须含 |
    if (!lines[0].includes('|')) return block;

    // 第二行必须是分隔行：只含 | - : 和空。
    var sepLine = lines[1].trim();
    if (!sepLine.includes('|')) return block;
    var sepClean = sepLine.replace(/\|/g, '').replace(/-/g, '').replace(/:/g, '').replace(/ /g, '').trim();
    if (sepClean !== '') return block;

    // 解析对齐方式
    var aligns = sepLine.split('|').map(function(cell) {
      cell = cell.trim();
      if (cell.startsWith(':') && cell.endsWith(':')) return 'center';
      if (cell.endsWith(':')) return 'right';
      if (cell.startsWith(':')) return 'left';
      return 'left';
    });

    function parseRow(line) {
      var s = line.trim();
      if (s.startsWith('|')) s = s.slice(1);
      if (s.endsWith('|')) s = s.slice(0, -1);
      return s.split('|').map(function(c) { return c.trim(); });
    }

    var headerCells = parseRow(lines[0]);
    if (headerCells.length < 2) return block; // 不是真正的表。

    var bodyRows = [];
    for (var i = 2; i < lines.length; i++) {
      if (!lines[i].includes('|')) break; // 遇到不含 | 的行，表格结。
      bodyRows.push(parseRow(lines[i]));
    }

    var out = '<div class="md-table-wrap"><table class="md-table">';
    // thead
    out += '<thead><tr>';
    headerCells.forEach(function(cell, idx) {
      var align = aligns[idx] || 'left';
      out += '<th style="text-align:' + align + '">' + cell + '</th>';
    });
    out += '</tr></thead>';
    // tbody
    out += '<tbody>';
    bodyRows.forEach(function(row) {
      out += '<tr>';
      row.forEach(function(cell, idx) {
        var align = aligns[idx] || 'left';
        out += '<td style="text-align:' + align + '">' + cell + '</td>';
      });
      out += '</tr>';
    });
    out += '</tbody></table></div>';

    return '\n' + out + '\n';
  });
}

function highlightBlocks(container) {
  if (typeof hljs === 'undefined') return;
  container.querySelectorAll('pre code').forEach(block => {
    try {
      const result = hljs.highlightAuto(block.textContent);
      if (result.language) {
        block.classList.add('language-' + result.language);
      }
      block.innerHTML = result.value;
    } catch(e) {
      // 降级：不打断渲染
    }
  });
}

// ── Diff 渲染 ──
function renderDiff(text) {
  if (!text || typeof text !== 'string') return null;
  // Try parsing as JSON first (tool results are JSON strings)
  let obj = null;
  try { obj = JSON.parse(text); } catch(e) {}
  if (obj && obj.diff && typeof obj.diff === 'string') {
    text = obj.diff;
  }
  // 检。unified diff 格式: 。--- / +++ / @@ 开。
  if (!text.match(/^(---|\+{3}|@@)/m)) return null;

  const lines = text.split('\n');
  const htmlLines = [];
  for (const line of lines) {
    if (line.startsWith('---') || line.startsWith('+++')) {
      htmlLines.push('<span class="diff-header">' + esc(line) + '</span>');
    } else if (line.startsWith('@@')) {
      htmlLines.push('<span class="diff-hunk">' + esc(line) + '</span>');
    } else if (line.startsWith('+')) {
      htmlLines.push('<span class="diff-add">' + esc(line) + '</span>');
    } else if (line.startsWith('-')) {
      htmlLines.push('<span class="diff-remove">' + esc(line) + '</span>');
    } else {
      htmlLines.push('<span class="diff-context">' + esc(line) + '</span>');
    }
  }
  return '<div class="diff-view">' + htmlLines.join('\n') + '</div>';
}
// ── Connection ──
function getOrCreateUserId() {
  try {
    let id = localStorage.getItem('lingxi-user-id');
    if (!id) {
      id = 'u-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
      localStorage.setItem('lingxi-user-id', id);
    }
    return id;
  } catch(e) { return 'u-' + Date.now().toString(36); }
}

// 2026-12-09 P2-11: 用 Bearer token 换一次性 WS 票据（30s、单次消费），
// 这样 JWT 不会再出现在 WebSocket URL 里（网关 access log / 浏览器历史 / 崩溃上报都拿不到）。
// 失败（超时 / 旧服务端没有该接口）时返回 null，由 connect() 回退到 ?token= 兼容路径。
function fetchWsTicket() {
  return new Promise(function (resolve) {
    var settled = false;
    var finish = function (tk) { if (!settled) { settled = true; resolve(tk); } };
    try {
      var ctl = (typeof AbortController === 'function') ? new AbortController() : null;
      var timer = setTimeout(function () { try { if (ctl) ctl.abort(); } catch (e) {} finish(null); }, 5000);
      fetch('/api/ws-ticket', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + authToken },
        signal: ctl ? ctl.signal : undefined
      }).then(function (r) {
        clearTimeout(timer);
        return r && r.ok ? r.json() : null;
      }).then(function (d) {
        finish(d && d.ok && d.ticket ? d.ticket : null);
      }).catch(function () {
        clearTimeout(timer);
        finish(null);
      });
    } catch (e) { finish(null); }
  });
}

// 连接序号：换票是异步的，期间若又触发 connect()（重连定时器 / 登录成功），
// 旧的那次必须放弃，否则会出现两条并存连接互相顶掉的抖动。
var _connectSeq = 0;

async function connect() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  const id = getOrCreateUserId();
  connectIntended = true;
  const _mySeq = ++_connectSeq;
  try {
    if (ws) {
      // 。先剥离旧连接的全部事件句柄再关闭——否则旧 socket 。onclose 会再次触。
      // scheduleReconnect()，把刚建好的新连接又关掉，形。每秒闪一次重。的死循环
      try { ws.onopen = null; ws.onmessage = null; ws.onclose = null; ws.onerror = null; ws.close(); } catch(e){}
    }
    clientId = id;
    const wsProto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    let authSuffix = '';
    if (authToken) {
      const tk = await fetchWsTicket();
      if (_mySeq !== _connectSeq) return; // 已有更新的 connect() 接管，本次放弃
      authSuffix = tk ? '&ticket=' + encodeURIComponent(tk) : '&token=' + encodeURIComponent(authToken);
    }
    const url = wsProto + location.host + '/ws?id=' + encodeURIComponent(id) + authSuffix;
    const socket = new WebSocket(url);
        ws = socket;
        // [FEATURE_PLATFORM] 建连同时拉一次功能开关。必须在这里拉：
        // 下面 socket.onopen 里的 loadFriends/loadRequests/subscribe 都要按开关决定是否执行，
        // 开关晚于它们返回的话社交请求会先打出去、被后端 404 掉。
        // 失败不阻断连接 —— 开关拿不到就按"平台开启"处理，与后端默认值一致。
        api('/api/features').then(function (f) { if (f && typeof f === 'object') { applyFeatureFlags(f); } }).catch(()=>{});
        socket.onopen = function() {
      if (ws !== socket) return; // 已被更新的连接替换，忽略
      reconnectAttempts = 0;
      // 断线期间排队的消息会滞留（ws 未连时 maybeFlushQueue 直接 return），
      // 重连成功后主动补发；旧连接的 end 事件永远收不到，先清残留"生成中"标记，
      // 否则该会话的排队消息会被永久卡住。
      // [STOP-RESET] 重连必然收不到旧连接的 end 事件：无条件清残留生成标记（原实现只在 sendQueue 非空时清）
      try {
        for (var _gk in generatingChats) {
          if (Object.prototype.hasOwnProperty.call(generatingChats, _gk)) generatingChats[_gk] = 0;
        }
        for (var _smid in streamingMsgs) {
          if (Object.prototype.hasOwnProperty.call(streamingMsgs, _smid)) delete streamingMsgs[_smid];
        }
        streamLastSeen = {};
        updateGenUI();
        maybeFlushQueue(currentChat);
      } catch (_qe) { console.warn('[queue] reconnect flush failed', _qe); }
      restoreUnreadCounts();
      var _wsEl = document.getElementById('wsState'); if (_wsEl) { _wsEl.textContent = t('status.wsConnected'); _wsEl.className = 'ok'; }
      setStatus(t('status.online'), 'ok');
      enableInput(true);
      loadChatList().catch(()=>{});
      // v2.0.35: WS 连上说明引擎已就绪——把启动瞬间失败的状态栏/任务面板重新拉一遍，红字自动消失
      try { refreshStatusBar(); } catch(_e) {}
      try { loadTaskMonitor().catch(()=>{}); } catch(_e) {}
      try { loadRightGoals().catch(()=>{}); } catch(_e) {}
      // 。v2.0.5: 重连后恢复上次打开的聊。
      var _lastSavedChat = localStorage.getItem('lingxi-last-chat');
      if (_lastSavedChat && myChats.some(function(c3){ return c3.id === _lastSavedChat; })) {
        switchChat(_lastSavedChat);
      }
      if (PLATFORM_SOCIAL_ON) {
              loadFriends().catch(()=>{});
              loadRequests().catch(()=>{});
            }
            loadModels().catch(()=>{});
            loadProfileCard().catch(()=>{});
            // 提前加载用户 numericId（供好友面板和跨平台聊天用）
            if (!lanMeId) {
              if (authToken) {
                platformApi('/api/user/me', 'GET').then(d => { if (d && d.ok && d.user) { lanMeId = d.user.id || d.user.sub || null; } }).catch(()=>{});
              } else {
                // v2.0.11: 未登录时不调 /api/auth/me（会返回 admin-auto 。'admin'，不是真实用户ID。
                // 直接。clientId 作为 fromUserId，因为本地模式下 clientId 就是 DB 中的用户ID
                // lanMeId 保持 null，sendRequest 。fromUserId = lanMeId || clientId = clientId
              }
            }
            // 订阅局域网社交通知频道
            if (PLATFORM_SOCIAL_ON) { try { socket.send(JSON.stringify({ type: 'subscribe', chatId: '__lan_social__' })); } catch(_e) {} }
      // 恢复上次局域网群组（v2.1.3: F5 刷新后保留打开的群组）
      try {
        var _savedLanGroup = JSON.parse(localStorage.getItem('lingxi-lan-group') || 'null');
        if (_savedLanGroup && typeof lanCurrentGroup !== 'undefined') {
          lanCurrentGroup = _savedLanGroup;
        }
      } catch(_e2) {}
      // 重连后重新订阅当前打开的局域网群组（否则群消息会静默中断）
      try {
        if (typeof lanCurrentGroup !== 'undefined' && lanCurrentGroup && socket.readyState === 1) {
          socket.send(JSON.stringify({ type: 'subscribe', chatId: lanCurrentGroup.humanChatId }));
          socket.send(JSON.stringify({ type: 'subscribe', chatId: lanCurrentGroup.agentChatId }));
        }
      } catch(_e) {}
    };
    socket.onmessage = function(e) {
      if (ws !== socket) return;
      try { handleMessage(JSON.parse(e.data)); } catch(err) { console.error('[WS msg]', err); }
    };
    socket.onclose = function() {
      if (ws !== socket) return; // 此连接是被主动替换的旧连接，不重连、不改状。
      setStatus(t('status.disconnected'), 'err');
      var _wsEl2 = document.getElementById('wsState'); if (_wsEl2) { _wsEl2.textContent = t('status.wsNotConnected'); _wsEl2.className = 'err'; }
      enableInput(false);
      scheduleReconnect();
    };
    socket.onerror = function(err) { console.error('[WS err]', err); };
  } catch(e) { toast(t('err.connectFail', { msg: e.message })); }
}

function scheduleReconnect() {
  if (reconnectAttempts >= 5) {
    setStatus(t('status.maxReconnect'), 'err');
    return;
  }
  const delay = Math.min(1000 * Math.pow(2, reconnectAttempts), 15000);
  reconnectAttempts++;
  setStatus(t('status.reconnecting', { n: reconnectAttempts, s: Math.round(delay/1000) }), 'err');
  reconnectTimer = setTimeout(connect, delay);
}

function setStatus(text, cls) {
  const el = document.getElementById('status');
  if (!el) return;
  el.textContent = text;
  el.style.color = cls === 'ok' ? '#4ade80' : cls === 'err' ? '#ef4444' : '#888';
}

function enableInput(on) {
  const inp = document.getElementById('input'); if (inp) inp.disabled = !on;
  const sb = document.getElementById('sendBtn'); if (sb) sb.disabled = !on;
}

// auto-connect on load
window.addEventListener('load', function() {
  // ── i18n 初始化：构建语言切换器并应用持久。检测到的语言 ──
  try {
    if (window.I18N) {
      var langSel = document.getElementById('langSelect');
      if (langSel) I18N.buildSwitcher(langSel);
      applyLanguage(I18N.lang, { silent: true });
    }
  } catch(_i18nErr) { console.error('[i18n init]', _i18nErr); }
  // 恢复通知开。UI 状。
  try { restoreNotifyUI(); } catch(_notifyErr) { /* 静默 */ }
  setTimeout(function() {
    connectIntended = true;
    connect();
    refreshStatusBar();
    fetchVersion();
    loadModels().catch(()=>{});
    loadTaskMonitor().catch(()=>{});
    loadRightGoals().catch(()=>{});
    loadProfileCard().catch(()=>{});
  }, 300);
});

// v2.0.35: 切回本页时自动复查状态（引擎重启/休眠后红字不会一直挂着）
document.addEventListener('visibilitychange', function () {
  if (document.visibilityState !== 'visible') return;
  try { refreshStatusBar(); } catch (e) {}
  try { loadTaskMonitor().catch(function () {}); } catch (e) {}
});

// ── i18n 语言切换回调：刷新所有动态文本（状态栏 / 顶栏状态 / 登录弹窗）──
window.onLanguageChange = function() {
  try {
    reapplyDynamicStatus();
    syncAuthModalLang();
  } catch(e) { console.error('[i18n onChange]', e); }
};
function reapplyDynamicStatus() {
  var connected = (typeof ws !== 'undefined') && ws && ws.readyState === 1;
  setStatus(connected ? t('status.online') : t('status.disconnected'), connected ? 'ok' : 'err');
  var wsEl = document.getElementById('wsState');
  if (wsEl) { wsEl.textContent = connected ? t('status.wsConnected') : t('status.wsNotConnected'); wsEl.className = connected ? 'ok' : 'err'; }
  refreshStatusBar();
}
function syncAuthModalLang() {
  var modal = document.getElementById('authModal');
  if (!modal || modal.style.display !== 'block') return;
  if (authMode === 'register') {
    document.getElementById('authTitle').textContent = t('auth.register');
    document.getElementById('authSubmitBtn').textContent = t('auth.register');
    document.getElementById('authUsername').placeholder = t('auth.regUserPh');
    var swT = document.getElementById('authSwitchText'); if (swT) swT.textContent = t('auth.hasAccount');
    var swL = document.getElementById('authSwitchLink'); if (swL) swL.textContent = t('auth.loginLink');
  } else {
    document.getElementById('authTitle').textContent = t('auth.login');
    document.getElementById('authSubmitBtn').textContent = t('auth.login');
    document.getElementById('authUsername').placeholder = t('auth.loginUserPh');
    var swT2 = document.getElementById('authSwitchText'); if (swT2) swT2.textContent = t('auth.noAccount');
    var swL2 = document.getElementById('authSwitchLink'); if (swL2) swL2.textContent = t('auth.register');
  }
}

// ════════════════════════════════════════════
// 桌面通知 + 提示。
// ════════════════════════════════════════════
var _audioCtx = null;
function playNotifySound() {
  try {
    if (localStorage.getItem('lingxi-notify') !== '1') return;
    if (!_audioCtx) { var AC = window.AudioContext || window.webkitAudioContext; if (AC) { try { _audioCtx = new AC(); } catch(e) { _audioCtx = null; } } } if (!_audioCtx) return;
    if (_audioCtx.state === 'suspended') _audioCtx.resume();
    var osc = _audioCtx.createOscillator();
    var gain = _audioCtx.createGain();
    osc.type = 'sine'; osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.0001, _audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.12, _audioCtx.currentTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, _audioCtx.currentTime + 0.18);
    osc.connect(gain); gain.connect(_audioCtx.destination);
    osc.start(); osc.stop(_audioCtx.currentTime + 0.2);
  } catch (e) { /* 音频不可用时静默 */ }
}
function notifyIncoming(msg) {
  try {
    if (localStorage.getItem('lingxi-notify') !== '1') return;
    var title = msg.senderName || t('notify.appName');
    var body = (msg.content || '').slice(0, 80);
    playNotifySound();
    showNotification(title, body);
  } catch (e) { /* 静默 */ }
}
function requestNotifyPermission() {
  try {
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      Notification.requestPermission();
    }
  } catch (e) { /* 静默 */ }
}
function setNotifyPref(on) {
  localStorage.setItem('lingxi-notify', on ? '1' : '0');
  if (on) requestNotifyPermission();
}
function setNotifyAlways(on) {
  localStorage.setItem('lingxi-notify-always', on ? '1' : '0');
}
function testNotify() {
  requestNotifyPermission();
  playNotifySound();
  showNotification(t('notify.appName'), t('notify.testBody'));
  toast(t('notify.testDone'));
}
// 恢复通知开。UI 状。
function restoreNotifyUI() {
  try {
    var tg = document.getElementById('notifyToggle'); if (tg) tg.checked = localStorage.getItem('lingxi-notify') === '1';
    var al = document.getElementById('notifyAlwaysToggle'); if (al) al.checked = localStorage.getItem('lingxi-notify-always') === '1';
  } catch (e) { /* 静默 */ }
}

// ════════════════════════════════════════════
// 数据导出 / 备份
// ════════════════════════════════════════════
function exportBackup() {
  try {
    var a = document.createElement('a');
    a.href = '/api/export/backup';
    a.download = 'lingxi-backup-' + Date.now() + '.json';
    document.body.appendChild(a); a.click(); a.remove();
    toast(t('settings.exportStarted'));
  } catch (e) { toast(t('err.operationFail')); }
}

function fetchVersion() {
  fetch('/api/version').then(r=>r.json()).then(d=>{
    document.getElementById('verTag').textContent = d.version || 'v?';
  }).catch(()=>{});
}

// ── WS Message Router ──
function handleMessage(msg) {
  // 局域网社交消息单独路由，避免串到主聊天面板
  if (msg && ((msg.chatId && (String(msg.chatId).startsWith('langroup-') || msg.chatId === '__lan_social__')) || (msg.type && String(msg.type).startsWith('lan.')))) {
    handleLanMessage(msg);
    return;
  }
  switch(msg.type) {
    // FIX-20261231-CHAT-BROADCAST-SYNC: 后端 chat.deleted/renamed/member.added/removed 广播早就发出，
    //   前端 handleMessage 一直没消费 → A 端删群/改名/加人，B 端必须刷新才同步。补上四个分支。
    case 'chat.renamed':
      if (msg.chatId && msg.name) {
        myChats = myChats.map(function(c){ return c.id === msg.chatId ? Object.assign({}, c, { name: msg.name }) : c; });
        if (currentChat === msg.chatId) document.getElementById('chatTitle').textContent = msg.name;
        renderChatList();
      }
      break;
    case 'chat.deleted':
      if (msg.chatId) {
        myChats = myChats.filter(function(c){ return c.id !== msg.chatId; });
        delete unreadCounts[msg.chatId]; saveUnreadCounts();
        if (currentChat === msg.chatId) {
          currentChat = null;
          document.getElementById('chatTitle').textContent = '';
          document.getElementById('messages').innerHTML = '<div class="empty">' + t('chat.selectOrCreate') + '</div>';
          streamingMsgs = {};
          if (myChats.length > 0) switchChat(myChats[0].id);
        }
        renderChatList();
        toast(t('chat.deleted'));
      }
      break;
    case 'chat.member.added':
    case 'chat.member.removed': {
      var _mbCid = msg.chatId || msg.chat_id;
      var _mbPanel = document.getElementById('membersPanel');
      if (_mbCid && _mbCid === currentChat && _mbPanel && _mbPanel.classList.contains('open')) renderMembers();
      break;
    }
    case 'message.new':
      if (msg.chatId && msg.chatId !== currentChat) {
        unreadCounts[msg.chatId] = (unreadCounts[msg.chatId] || 0) + 1; saveUnreadCounts();
        renderChatList();
        notifyIncoming(msg);
      }
      if (msg.msgId && recentStreamed[msg.msgId]) {
        // ⭐ 已按「段」流式渲染过：message.new 只把最后一段校正为最终正文，绝不重复追加气泡
        const rs = recentStreamed[msg.msgId];
        if (rs.chatId && currentChat && rs.chatId !== currentChat) { delete recentStreamed[msg.msgId]; break; }
        const lastEl = rs.segments && rs.segments[rs.segments.length - 1];
        if (lastEl && msg.content) {
          const contentEl = lastEl.querySelector('.msg-content');
          if (contentEl) { contentEl.innerHTML = markdownToHtml(balanceCodeFences(msg.content)); highlightBlocks(lastEl); }
        }
        delete recentStreamed[msg.msgId];
      } else if (msg.msgId && streamingMsgs[msg.msgId]) {
        // end 尚未到达的竞态：校正当前活动段
        const s = streamingMsgs[msg.msgId];
        ensureStreamSegment(s);
        if (s.el) { s.content = msg.content || ''; finishSegmentEl(s); }
      } else {
        // 段模型下 s.el 可能为 null（已封块），遍历所有段且做空值守卫，避免 TypeError
        const isStreamingDuplicate = msg.from && msg.content && Object.values(streamingMsgs).some(s =>
          (s.segments || (s.el ? [s.el] : [])).some(seg => {
            const c = seg && seg.querySelector && seg.querySelector('.msg-content');
            return c && c.textContent === msg.content;
          })
        );
        // 乐观渲染去重：如果是服务端回传的用户自己消息，且已立即渲染过，跳。
        // 归一化：回传 from 可能是数字ID/带前缀ID，发送时已把多种自身 ID 形态都加入去重集合
        const _echoFromRaw = String(msg.from || msg.senderId || '');
        const _echoKey = (msg.chatId || '') + '|' + (msg.content || '') + '|' + _echoFromRaw;
        const _echoKeyAlt = (msg.chatId || '') + '|' + (msg.content || '') + '|' + _echoFromRaw.replace(/^user-/, '');
        const isOptimisticDuplicate = _optimisticSent.has(_echoKey) || _optimisticSent.has(_echoKeyAlt);
        if (isOptimisticDuplicate) {
          _optimisticSent.delete(_echoKey); _optimisticSent.delete(_echoKeyAlt); // 命中后立即清。
        }
        if (!isStreamingDuplicate && !isOptimisticDuplicate) {
          appendMessage(msg);
        }
      }
      break;
    case 'agent.streaming.start':
      // 总是注册流式状态（即使不在当前聊天），防止切走后丢。
      generatingChats[msg.chatId] = (generatingChats[msg.chatId] || 0) + 1;
      updateGenUI();
      // ⭐ 会话隔离：不在当前会话时只记账，不往当前消息区塞气泡（否则会话 A 的回复会串到会话 B）。
      //   注意：不能直接 break —— 否则下面的 Safety Net 超时清理不会注册，
      //   一旦 end 事件丢失，generatingChats[chatId] 永远 >0，该会话会永久卡住排队。
      if (!msg.chatId || msg.chatId === currentChat) {
        appendStreamingMsg(msg);
      }
      // ── [STOP-RESET] 看门狗登记（原固定 1500s SafetyNet 已废弃：长任务必然误杀、短任务丢 end 又救不回）──
      //   后端每 3s 广播 agent.streaming.heartbeat 续命；连续 90s 无任何事件才判定 end 丢失并强制复位
      touchStream(msg.msgId, msg.chatId);
      break;
    case 'tool.call':
      if (msg.chatId === currentChat) {
        appendToolCallRow(msg);
      }
      break;
    case 'tool.result':
      if (!msg.chatId || msg.chatId === currentChat) updateToolCallRow(msg);
      break;
    case 'subagent.think':
      // v2.8.x FIX-SUBAGENT-THINK: 子代理思考过程实时显示（后端 onThink → onProgress('think') → 广播）
      if (!msg.subagent) break;
      subagentThink[msg.subagent] = (subagentThink[msg.subagent] || '') + (msg.think || '');
      renderSubAgentThink(msg.subagent);
      break;
    case 'subagent.result':
      // 思考已持久化到 task.reasoning，本地缓冲可释放
      if (msg.task && msg.task.id) delete subagentThink[msg.task.id];
      if (typeof loadSubAgents === 'function') loadSubAgents();
      break;
    case 'collab.think':
    case 'collab.turn':
    case 'collab.round':
    case 'collab.done':
      // v2.8.x FIX-COLAB-PANEL: 协作会话实时事件（工具路径 / HTTP 路径统一广播）
      onCollabEvent(msg);
      break;
    case 'agent.streaming.heartbeat':
      // [STOP-RESET] 后端 3s 心跳：只给看门狗续命，不做任何渲染
      touchStream(msg.msgId, msg.chatId);
      break;
    case 'agent.streaming.seal':
      // ⭐ 时序封块：本轮正文已流完、后端即将插入工具卡。定稿当前气泡，
      //   下一段正文新建气泡排在工具卡之后，杜绝「文字压在工具卡上方」的倒置。
      touchStream(msg.msgId, msg.chatId);
      if (streamingMsgs[msg.msgId]) sealStreamSegment(streamingMsgs[msg.msgId]);
      break;
    case 'agent.streaming.chunk':
      if (streamingMsgs[msg.msgId]) {
        touchStream(msg.msgId, msg.chatId);
        const s = streamingMsgs[msg.msgId];
        ensureStreamSegment(s); // seal 后新建气泡，保证排在工具卡之后
        if (s.el) { s.content += msg.chunk || ''; streamScheduleRender(s); }
      }
      break;
    case 'agent.streaming.think':
      if (streamingMsgs[msg.msgId]) {
        touchStream(msg.msgId, msg.chatId);
        const s = streamingMsgs[msg.msgId];
        ensureStreamSegment(s);
        if (s.thinkEl) { s.think = (s.think || '') + (msg.think || ''); streamScheduleThink(s); }
      }
      break;
    case 'task.progress':
      // ⭐ 会话隔离：任务拆解进度属于具体会话，非当前会话不应污染当前会话的面板。
      if (!msg.chatId || msg.chatId === currentChat) handleTaskProgress(msg);
      break;
    case 'agent.streaming.end':
      // [STOP-RESET] end 已到，撤掉看门狗登记
      delete streamLastSeen[msg.msgId];
      if (generatingChats[msg.chatId] > 0) generatingChats[msg.chatId]--;
      if (streamingMsgs[msg.msgId]) {
        const s = streamingMsgs[msg.msgId];
        // 收尾：定稿当前段（最终 Markdown + 高亮 + 摘光标 + 收思考区），并标记 _dead 停止节流
        streamFinish(s);
        // ⭐ 记录已流式渲染的气泡段，供随后的 message.new 按 msgId 校正而非重复追加
        if (msg.msgId) { recentStreamed[msg.msgId] = { chatId: s.chatId, segments: (s.segments || []).slice(), ts: Date.now() }; pruneRecentStreamed(); }
        if (msg.error) toast(t('err.replyFail', { msg: String(msg.error).slice(0, 50) }));
        if (msg.stopped) toast(t('chat.stopped'));
        delete streamingMsgs[msg.msgId];
      }
      updateGenUI();
      updateCtxInfo();
      maybeFlushQueue(msg.chatId);
      break;
    case 'chat.mode.auto':
      // auto 模式：后端按话题自动挑了一种协作模式，告诉用户这次用的是什么
      if (!msg.chatId || msg.chatId === currentChat) {
        var autoNames = {free:t('mode.free'),route:t('mode.route'),debate:t('mode.debate'),chain:t('mode.chain'),roundtable:t('mode.roundtable'),vote:t('mode.vote'),brainstorm:t('mode.brainstorm')};
        var autoName = autoNames[msg.mode] || msg.mode || '';
        toast('🤖 ' + (t('chat.autoModeToast', {mode: autoName, reason: msg.reason || ''}) || ('自动模式：' + autoName)));
      }
      break;
    case 'friend.request':
      // v2.1.7: 不再本地自增（接口一旦失败红点会永久虚高），红点一律以服务端 pending 数为准
      toast(t('friends.requestReceived', { name: (msg.fromName || msg.fromUserId) }));
      loadRequests().catch(function(e){ console.warn('[friend.request] refresh failed', e); });
      break;
    case 'agent_grant.request':
      // 有人申请使用我的 AI：加好友默认无授权，必须我同意
      toast('🔔 ' + (msg.fromName || msg.fromUserId || '好友') + ' 申请使用你的 AI「' + (msg.agentName || '') + '」');
      loadRequests().catch(function(e){ console.warn('[agent_grant.request] refresh failed', e); });
      break;
    case 'agent_grant.decided':
      if (msg.status === 'accepted') toast('✅ 对方已同意，你可以使用这个 AI 了');
      else toast('申请被拒绝');
      break;
    case 'agent_grant.revoked':
      toast('⚠️ ' + (msg.by === 'owner' ? 'AI 主人撤销了授权' : '对方已放弃授权'));
      break;
    case 'agent_grant.blocked':
      toast('🔒 ' + (msg.message || '该 AI 尚未授权给你使用'));
      break;
    case 'friend.accepted':
      toast(t('friends.requestAccepted')); loadFriends(); loadRequests();
      break;
    case 'stop.ack':
      // [STOP-RESET] 无论 stopped 真假都执行一次幂等复位。
      //   stopped=false 只表示服务端此刻没有活跃 controller（已结束 / 已注销 / 并发已收尾），
      //   若前端计数仍 >0 就是残留 —— 必须清掉，否则停止按钮常亮、输入被永久排队。
      if (msg.chatId) forceResetGenerating(msg.chatId);
      break;
    case 'welcome': case 'user.online': case 'user.offline': break;
    case 'error':
      console.error('[WS error]', msg.message, msg.detail);
      // 在聊天区域显示完整错误信。
      if (msg.chatId === currentChat || !msg.chatId) {
        const container = document.getElementById('messages');
        if (container) {
          const errDiv = document.createElement('div');
          errDiv.className = 'msg-row ai';
          errDiv.innerHTML = '<div class="msg-avatar ai">!</div><div class="msg-bubble" style="background:#ef444422;border:1px solid #ef444444;color:#ffc0c0;border-radius:12px 12px 12px 4px">' +
            '<div style="font-size:12px;font-weight:600;margin-bottom:4px">'+t('err.title')+'</div>' +
            '<div style="font-size:12px">' + esc(msg.message || t('err.unknown')) + '</div>' +
            (msg.detail ? '<details style="margin-top:6px;font-size:11px;color:#aaa"><summary>'+t('err.details')+'</summary><pre style="margin-top:4px;white-space:pre-wrap">' + esc(JSON.stringify(msg.detail, null, 2)) + '</pre></details>' : '') +
            '</div>';
          container.appendChild(errDiv);
          container.scrollTop = container.scrollHeight;
        }
      }
      toast(t('err.error', { msg: (msg.message||'').slice(0,80) }));
      break;

    case 'session.restore':
      // v2.0.6: 服务端重启后恢复会话上下。
      console.log('[Session] 收到恢复信息, lastChatId:', msg.lastChatId, '会话。', (msg.sessions||[]).length);
      if (msg.lastChatId && typeof switchChat === 'function') {
        // 延迟一小段时间等聊天列表加载完成再切换
        setTimeout(function() {
          if (currentChat !== msg.lastChatId) {
            switchChat(msg.lastChatId);
          }
        }, 500);
      }
      break;

    default: break;
  }
}

function updateBadge() {
  const b = document.getElementById('reqBadge');
  if (!b) return;
  if (requestNotifyCount > 0) { b.style.display = ''; b.textContent = requestNotifyCount; }
  else { b.style.display = 'none'; }
}

// ── Chat List ──
async function loadChatList() {
  try {
    // v2.1.4: 查询 ID 口径与创建侧（newChat/showCreateGroup 写 participant 用 lanMyId()）保持一致。
    // 未登录时 lanMyId() 回退 clientId，行为不变；登录后用平台登录 ID，否则 participant.user_id 不匹配导致新建会话/群聊不显示。
    // lanMeId 惰性解析（首屏 loadChatList 可能早于 loadSocial），登录态先从平台解析一次，同 showCreateGroup 做法。
    if (!lanMeId && authToken) {
      try { const _d = await platformApi('/api/user/me', 'GET'); if (_d && _d.ok && _d.user) lanMeId = _d.user.id || _d.user.sub || null; } catch(_e) {}
    }
    const res = await api('/api/chats?userId=' + encodeURIComponent(lanMyId()));
    // 。v2.1.1: 按最近活跃排序（F5 后兜底打开。myChats[0] 即最近会话，而非最早创建的会话。
    myChats = (res.chats || []).slice().sort(function(a, b){ return (b.last_message_at || b.created_at || 0) - (a.last_message_at || a.created_at || 0); });
    renderChatList();
    if (myChats.length > 0 && !currentChat) {
      // 。v2.1.1 修复 F5 刷新后会话内容丢失：优先恢复上次打开的会话（lingxi-last-chat。
      var _last = null;
      try { _last = localStorage.getItem('lingxi-last-chat'); } catch(_e) {}
      var _target = (_last && myChats.some(function(c4){ return c4.id === _last; })) ? _last : myChats[0].id;
      switchChat(_target);
    }
  } catch(e) { console.error('[ChatList]', e); }
}

function renderChatList() {
  const c = document.getElementById('chatList');
  if (!myChats.length) { c.innerHTML = '<div class="empty" style="height:auto;padding:16px">'+t('sidebar.noChats')+'</div>'; return; }
  c.innerHTML = myChats.map(ch => {
    const active = ch.id === currentChat ? ' active' : '';
    const unread = unreadCounts[ch.id] || 0;
    const badge = unread ? '<span class="notify-dot">' + unread + '</span>' : '';
    var displayName = ch.name || ch.id.replace(/^(chat-|team-)/, '');
    var icon = ch.type === 'group' ? '👥' : '💬';
    return '<div class="chat-item' + active + '" onclick="switchChat(\'' + ch.id + '\')"><div class="name">' + icon + ' ' + esc(displayName) + badge + '</div><div class="meta">' + (ch.type==='group'?t('chat.groupChat'):t('chat.privateChat')) + ' <span class="chat-rename" onclick="event.stopPropagation();renameChat(\'' + ch.id + '\')" style="float:right;color:#666;cursor:pointer;font-size:13px;margin-right:8px" title="'+t('chat.renameTitle')+'">✏️</span><span class="chat-del" onclick="event.stopPropagation();deleteChat(\'' + ch.id + '\')" style="float:right;color:#666;cursor:pointer;font-size:14px" title="'+t('chat.deleteTitle')+'">🗑</span></div></div>';
  }).join('');
}

async function deleteChat(chatId) {
  if (!confirm(t('chat.confirmDelete'))) return;
  try {
    await api('/api/chats/' + encodeURIComponent(chatId), 'DELETE');
    // 从列表移。
    myChats = myChats.filter(c => c.id !== chatId);
    delete unreadCounts[chatId]; saveUnreadCounts();
    // 如果删的是当前会话，切换到第一个或清空
    if (currentChat === chatId) {
      currentChat = null;
      document.getElementById('chatTitle').textContent = '';
      document.getElementById('messages').innerHTML = '<div class="empty">'+t('chat.selectOrCreate')+'</div>';
      streamingMsgs = {};
      if (myChats.length > 0) switchChat(myChats[0].id);
    }
    renderChatList();
    toast(t('chat.deleted'));
  } catch(e) { toast(t('err.deleteFail') + ': ' + (e.message || '')); }
}

// ── v2.0.25: 重命名当前会话/群聊（与智能体改名 renameAgent 同风格） ──
async function renameChat(chatId) {
  var cid = chatId || currentChat;
  if (!cid) { toast(t('chat.selectChatFirst')); return; }
  var oldName = '';
  try { var _ci = myChats.find(function(c){ return c.id === cid; }); if (_ci && _ci.name) oldName = _ci.name; } catch(e) {}
  if (!oldName) oldName = String(cid).replace(/^(chat-|team-)/, '');
  var _n = prompt(t('chat.renameChatPh'), oldName);
  if (_n === null) return;
  var name = _n.trim();
  if (!name) { toast(t('chat.renameEmpty')); return; }
  if (name.length > 60) { toast(t('chat.renameTooLong')); return; }
  try {
    var r = await api('/api/chats/' + encodeURIComponent(cid) + '/name', 'PATCH', { name: name });
    if (r && r.ok) {
      myChats = myChats.map(function(c){ return c.id === cid ? Object.assign({}, c, { name: name }) : c; });
      if (currentChat === cid) document.getElementById('chatTitle').textContent = name;
      renderChatList();
      toast(t('chat.renamed'));
    } else { toast(t('chat.renameFail') + (r && r.error ? ': ' + r.error : '')); }
  } catch(e) { toast(t('chat.renameFail')); }
}

async function switchChat(chatId) {
  // 。v2.0.5: 保存上次打开的聊天到 localStorage（重启后可恢复）
  if (chatId) localStorage.setItem('lingxi-last-chat', chatId);
  // ⭐ 会话隔离：切换前把「上一个会话」的流式气泡状态整体作废。
  //   否则旧会话的迟到 chunk 会经 ensureStreamSegment 往当前容器塞气泡（串会话）。
  const prevChat = currentChat;
  if (prevChat && prevChat !== chatId) {
    for (const mid in streamingMsgs) {
      const s = streamingMsgs[mid];
      if (s && s.chatId === prevChat) {
        clearStreamTimers(s);
        s._dead = true;
        s.el = null;
        s.thinkEl = null;
        delete streamingMsgs[mid];
      }
    }
    // 退订旧会话：服务端 wsSubscriptions 只增不减，不退订会把所有历史会话事件都推过来。
    if (ws && ws.readyState === 1) {
      try { ws.send(JSON.stringify({ type: 'unsubscribe', chatId: prevChat })); } catch (_e) {}
    }
  }
  currentChat = chatId;
  delete unreadCounts[chatId]; saveUnreadCounts();
  updateGenUI();
  // 从聊天列表找显示。
  var chatInfo = myChats.find(c => c.id === chatId);
  var name = (chatInfo && chatInfo.name) ? chatInfo.name : chatId.replace(/^(chat-|team-)/, '');
  document.getElementById('chatTitle').textContent = name;
  // 群聊显示模式选择。
  var modeSel = document.getElementById('chatModeSelect');
  if (modeSel) {
    // FIX-20261231-COLLAB-MODE-NO-REFRESH: chatInfo 缺失（新建群聊后列表还没回来）时，
    //   旧逻辑走到 else 把协作模式下拉框藏起来，用户必须刷新浏览器才看到协作模式。
    //   兜底：team- 前缀的会话按群聊处理先显示出来，模式值由 loadChatMode 校正。
    var _isGroupChat = !!chatInfo && chatInfo.type === 'group';
    if (!chatInfo && /^team-/.test(String(chatId))) _isGroupChat = true;
    if (_isGroupChat) {
      modeSel.style.display = '';
      loadChatMode(chatId);
    } else {
      modeSel.style.display = 'none';
    }
  }
  const container = document.getElementById('messages');
  container.innerHTML = '<div class="empty">'+t('common.loading')+'</div>';
  // 移动端：收起会话列表，进入聊天界面，显示返回按钮
  if (window.innerWidth <= 768) {
    document.getElementById('sidebar').classList.remove('show');
    document.getElementById('sidebarOverlay').classList.remove('show');
    document.querySelector('.content').classList.remove('hide-mobile');
    const mb = document.getElementById('mobileBackBtn'); if (mb) mb.style.display = '';
  }
  try {
    const res = await api('/api/chats/' + encodeURIComponent(chatId) + '/messages');
    // 。v2.1.1: 接口报错。01/403/500）时明确提示，而不是误显示"暂无消息"
    if (!res || res.ok === false || res.error) throw new Error(_errMsg(res, t('err.loadFail')));
    const msgs = res.messages || [];
    container.innerHTML = '';
    lastMsgTime = 0;
    if (!msgs.length) container.innerHTML = '<div class="empty">'+t('chat.noMessages')+'</div>';
    msgs.forEach(m => appendMessage({chatId, senderType:m.sender_type, senderId:m.sender_id, content:m.content, timestamp:m.timestamp, metadata:m.metadata}));
    // 对加载的消息应用代码高亮
    setTimeout(() => highlightBlocks(container), 50);
  } catch(e) { container.innerHTML = '<div class="empty">'+t('err.loadFail')+(e && e.message ? ': '+esc(e.message) : '')+'</div>'; }
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({type:'subscribe', chatId}));
  renderChatList();
  document.getElementById('memoryBtn').classList.remove('hidden');
  document.getElementById('membersBtn').classList.remove('hidden');
  updateCtxInfo();
}

// 侧边栏开关（index.html 。toggleSidebar 引用此函数）
function toggleSidebar(force) {
  const sb = document.getElementById('sidebar');
  const ov = document.getElementById('sidebarOverlay');
  if (!sb) return;
  const show = typeof force === 'boolean' ? force : !sb.classList.contains('show');
  sb.classList.toggle('show', show);
  if (ov) ov.classList.toggle('show', show);
}
// 移动端遮罩点击关闭侧栏（index.html #sidebarOverlay 的 onclick 调用）
function hideSidebar() { toggleSidebar(false); }

// 初始化移动端状。
if (window.innerWidth <= 768) {
  document.querySelector('.content').classList.add('hide-mobile');
}

// ── Agent 信息缓存（名。模型徽章，供消息渲染显示命名与所用模型） ──
var _agentInfoMap = null;
async function _ensureAgentInfoMap() {
  if (_agentInfoMap) return _agentInfoMap;
  _agentInfoMap = {};
  try {
    const d = await api('/api/agents');
    for (const a of (d.agents || [])) {
      const raw = String(a.id || '');
      _agentInfoMap[raw] = a;
      const noAgent = raw.replace(/^agent:/, '').replace(/^agent-/, '');
      _agentInfoMap[noAgent] = a;
      _agentInfoMap[noAgent.replace(/^user-/, '')] = a;
    }
  } catch(e) {}
  return _agentInfoMap;
}
function _agentNameLine(senderId) {
  const raw = String(senderId || '');
  let info = (_agentInfoMap && (_agentInfoMap[raw] || _agentInfoMap[raw.replace(/^agent:/, '').replace(/^agent-/, '')] || _agentInfoMap[raw.replace(/^agent:/, '').replace(/^agent-/, '').replace(/^user-/, '')])) || {};
  const name = info.displayName || raw.replace(/^agent:/, '').replace(/^agent-/, '').replace(/^user-/, '') || 'AI';
  const model = info.model || '';
  return '<div class="msg-sender" style="font-size:10px;color:var(--text3);margin-bottom:2px">🤖 ' + esc(name) +
    (model ? ' <span style="color:#8ab4f8;background:rgba(138,180,248,0.12);padding:0 5px;border-radius:8px;font-size:9px">' + esc(model) + '</span>' : '') + '</div>';
}
_ensureAgentInfoMap();

// ── Message Rendering (V5 气泡样式) ──
function appendMessage(msg) {
  const senderId = msg.senderId || msg.sender_id;
  const content = msg.content;
  const chatId = msg.chatId || msg.chat_id;
  if (!senderId || !content) return;
  const container = document.getElementById('messages');
  if (chatId && currentChat && chatId !== currentChat) return;
  const empty = container.querySelector('.empty'); if (empty) empty.remove();
  
  const isAgent = (msg.senderType || msg.sender_type) === 'agent' || senderId.startsWith('agent-');
  // isMe 兼容多种自身 ID 形态：clientId（u-xxx）、真实登。id（lanMeId）、去前缀形。
  const _isMeId = senderId === clientId
    || (typeof lanMeId !== 'undefined' && lanMeId && (senderId === String(lanMeId) || senderId === 'user-' + String(lanMeId).replace(/^user-/, '')))
    || senderId === (typeof lanMyId === 'function' ? String(lanMyId()) : '');
  const isMe = _isMeId || (isAgent && senderId.startsWith('agent-' + (clientId||'').replace(/^user-/,'') + '-'));
  const time = new Date(msg.timestamp || Date.now()).toLocaleTimeString('zh-CN', {hour:'2-digit',minute:'2-digit'});
  
  // 时间分割线（超过5分钟间隔。
  checkTimeDivider(container, msg.timestamp || Date.now());
  
  const el = document.createElement('div');
  el.className = 'msg-row ' + (isMe ? 'me' : (isAgent ? 'ai' : 'other'));
  
  // 头像（首字母。
  const displayName = senderId.replace(/^agent-|^user-/, '').charAt(0).toUpperCase() || '?';
  const avatarClass = isAgent ? 'ai' : 'human';
  const avatarIcon = isAgent ? '🤖' : displayName;
  
  // 解析消息内容
  let bubbleContent = '';
  if (msg.fileType === 'image' || (content && content.match && content.match(/^\/uploads\/.+\.(jpg|jpeg|png|gif|webp)$/i))) {
    // 图片消息
    bubbleContent = '<img class="msg-img" src="' + esc(content) + '" onclick="window.open(this.src)" alt="'+t('chat.imageAlt')+'">';
  } else if (msg.fileType === 'voice' || (content && content.match && content.match(/^\/uploads\/.+\.(webm|mp3|wav|m4a)$/i))) {
    // 语音消息
    const duration = msg.duration || 0;
    bubbleContent = '<div class="voice-player"><button class="voice-play-btn" onclick="playVoice(this,\'' + esc(content) + '\')">▶</button><div class="voice-wave">' + Array(12).fill(0).map(()=>'<span style="height:'+(4+Math.random()*16)+'px"></span>').join('') + '</div><span class="voice-duration">' + duration + '"</span></div>';
  } else if (msg.fileType === 'file' || (content && content.match && content.match(/^\/uploads\//))) {
    // 文件消息
    bubbleContent = '📎 <a href="' + esc(content) + '" target="_blank" style="color:#4a9eff">' + esc(msg.originalName || content.split('/').pop()) + '</a>';
  } else {
    // 文本消息（支持引用回复）+ Markdown 渲染
    if (isAgent) {
      // AI 消息使用 Markdown 渲染
      let text = markdownToHtml(content);
      if (text.startsWith('> ') && text.includes('\n')) {
        const lines = text.split('\n');
        const quoted = lines[0];
        const rest = lines.slice(1).join('\n').trim();
        bubbleContent = '<div class="msg-reply-ref">' + quoted + '</div><div class="msg-content">' + rest + '</div>';
      } else {
        bubbleContent = '<div class="msg-content">' + text + '</div>';
      }
    } else {
      let text = esc(content);
      if (text.startsWith('> ') && text.includes('\n')) {
        const lines = text.split('\n');
        const quoted = lines[0];
        const rest = lines.slice(1).join('\n').trim();
        bubbleContent = '<div class="msg-reply-ref">' + quoted + '</div><div class="msg-content">' + rest + '</div>';
      } else {
        bubbleContent = '<div class="msg-content">' + text + '</div>';
      }
    }
  }
  
  // 消息操作菜单
  const actions = '<div class="msg-actions"><button onclick="copyMsg(this)" title="'+t('chat.copyTitle')+'">📋</button><button onclick="replyMsg(this)" title="'+t('chat.replyTitle')+'">↩️</button><button onclick="forwardMsg(this)" title="'+t('chat.forwardTitle')+'">📤</button><button onclick="deleteMsg(this)" title="'+t('common.delete')+'">🗑</button></div>';
  
  // v2.0.18: 渲染持久化推理过程（刷新后仍可见；双键兼容: 历史用 reasoning_content, 新数据用 reasoning）
  let _thinkBlock = '';
  try {
    const _md = typeof msg.metadata === 'string' ? JSON.parse(msg.metadata || '{}') : (msg.metadata || {});
    const _rt = _md && (_md.reasoning || _md.reasoning_content);
    if (_rt) {
      _thinkBlock = '<div class="msg-think" style="cursor:pointer;font-size:12px;color:#8b949e;font-style:italic;padding-bottom:6px;border-bottom:1px solid #30363d;margin-bottom:6px;max-height:3em;overflow:hidden;white-space:pre-wrap" title="' + t('chat.expandThink') + '" onclick="var m=this.style.maxHeight;this.style.maxHeight=(m===' + "'none'" + '?' + "'3em'" + ':' + "'none'" + ');this.style.overflow=(m===' + "'none'" + '?' + "'hidden'" + ':' + "'visible'" + ')">' + esc(_rt) + '</div>';
    }
  } catch (e) {}
  el.innerHTML = '<div class="msg-avatar ' + esc(avatarClass) + '">' + esc(avatarIcon) + '</div>' +
    '<div class="msg-col">' + (isAgent ? _agentNameLine(senderId) : '') + '<div class="msg-bubble">' + _thinkBlock + bubbleContent + actions + '</div>' +
    '<div class="msg-meta">' + esc(time) + '</div></div>';
  
  container.appendChild(el);

  // 检测结构化问答格式（Q:/A:/B:/C:）→ 自动渲染多选表。
  if (isAgent && content.includes && content.includes('Q:') && content.includes('A:')) {
    setTimeout(function() { renderGoalQAForm(content, el, chatId); }, 200);
  }

  container.scrollTop = container.scrollHeight;
  updateCtxInfo();
}

function appendToolCallRow(msg) {
  const container = document.getElementById('messages');
  const empty = container.querySelector('.empty'); if (empty) empty.remove();
  const el = document.createElement('div');
  el.className = 'msg-row ai tool-call-row';
  el.dataset.toolCallId = msg.toolCallId || '';
  el.dataset.startedAt = String(Date.now());
  const desc = msg.description || '';
  let argsText = '';
  try { argsText = JSON.stringify(msg.args || {}, null, 2); } catch (e) { argsText = String(msg.args || ''); }
  el.innerHTML =
    '<div class="msg-avatar ai">\u2699</div>' +
    '<div class="msg-col"><div class="msg-bubble tool-bubble">' +
      '<div class="tool-head"><span class="tool-spinner"></span>' +
        '<b class="tool-name">' + esc(msg.toolName || '') + '</b>' +
        (desc ? '<span class="tool-desc">' + esc(desc) + '</span>' : '') +
        '<span class="tool-status"></span>' +
        '<button type="button" class="tool-toggle" title="参数 / 结果">+</button>' +
      '</div>' +
      '<pre class="tool-args"></pre>' +
      '<div class="tool-result"></div>' +
    '</div></div>';
  const argsEl = el.querySelector('.tool-args');
  if (argsEl) argsEl.textContent = argsText.slice(0, 1500);
  const tg = el.querySelector('.tool-toggle');
  if (tg) tg.onclick = function() {
    el.classList.toggle('tool-open');
    this.textContent = el.classList.contains('tool-open') ? '\u2212' : '+';
  };
  container.appendChild(el);
  container.scrollTop = container.scrollHeight;
}

function updateToolCallRow(msg) {
  const container = document.getElementById('messages');
  const rows = container.querySelectorAll('.tool-call-row');
  for (let i = rows.length - 1; i >= 0; i--) {
    if ((rows[i].dataset.toolCallId || '') === (msg.toolCallId || '')) {
      const row = rows[i];
      const head = row.querySelector('.tool-head');
      // spinner → 结果图标
      const sp = row.querySelector('.tool-spinner');
      if (sp) sp.remove();
      const st = row.querySelector('.tool-status');
      if (st) st.textContent = msg.success ? '\u2713' : '\u2717';
      row.classList.add(msg.success ? 'tool-ok' : 'tool-fail');
      // 耗时（tabular-nums 对齐）
      const started = Number(row.dataset.startedAt || 0);
      if (started && head) {
        const dur = ((Date.now() - started) / 1000).toFixed(1) + 's';
        let dEl = head.querySelector('.tool-dur');
        if (!dEl) { dEl = document.createElement('span'); dEl.className = 'tool-dur'; head.insertBefore(dEl, head.querySelector('.tool-toggle')); }
        dEl.textContent = dur;
      }
      // 失败原因
      if (!msg.success && msg.error && head) {
        const eEl = document.createElement('span');
        eEl.className = 'tool-err';
        eEl.textContent = String(msg.error).slice(0, 300);
        head.appendChild(eEl);
      }
      // 2026-12-31 FIX-EXIT1-UI: 失败时也展示输出——「✗ 命令退出码 1」本身不含信息量，
      // 真正的现场（cmd 的「不是内部或外部命令」/ stderr）在 result 里，以前只有 success 才渲染，
      // 于是卡片永远只显示一句退出码。现在失败也能点开看到原文。
      if (msg.result) {
        let resultText = '';
        try { resultText = typeof msg.result === 'string' ? msg.result : JSON.stringify(msg.result, null, 2); } catch(e) {}
        if (resultText) {
          const diffHtml = renderDiff(resultText);
          const resBox = row.querySelector('.tool-result');
          if (resBox) {
            if (diffHtml) resBox.innerHTML = diffHtml;
            else resBox.textContent = resultText.slice(0, 4000);
          }
        }
      }
      break;
    }
  }
  container.scrollTop = container.scrollHeight;
}

// ══════════════════════════════════════════════════════════
// 流式渲染器（v2.1.0）
// 之前流式期间是把原文塞进 textContent：看不到排版、裸奔 `**加粗**`，
// 等全部生成完才"啪"一下变 Markdown，闪一下很出戏。
// 现在：按 STREAM_RENDER_MS 节流做增量 Markdown 渲染 + 尾部闪烁光标 + 贴底跟随。
// ══════════════════════════════════════════════════════════
const STREAM_RENDER_MS = 80;       // 基础节流窗口 ≈12.5fps，兼顾顺滑与 CPU
const STREAM_HARD_DEGRADE = 12000; // 超过此字数：流式期间降级为纯文本，避免每帧全量 Markdown 卡顿

// 动态节流：内容越长重排代价越大，间隔相应放大（80→160→320ms）
function streamRenderDelay(s) {
  const n = (s && s.content) ? s.content.length : 0;
  if (n < 2000) return STREAM_RENDER_MS;
  if (n < 6000) return 160;
  return 320;
}

// 贴底才自动跟随：用户往上翻历史时不打断
function streamAutoScroll(containerId) {
  const c = document.getElementById(containerId || 'messages');
  if (!c) return;
  if ((c.scrollHeight - c.scrollTop - c.clientHeight) < 140) c.scrollTop = c.scrollHeight;
}

// 构造一个流式气泡元素（首帧与 seal 后新建段共用，保证结构一致）
function buildStreamBubble(s, container) {
  // 切走后的迟到段：不要把气泡挂进当前会话的消息区
  if (!container || (s && s.chatId && currentChat && s.chatId !== currentChat)) return null;
  const senderId = (s.from || '').replace(/^agent:/, '');
  const isMe = senderId.startsWith('agent-' + (clientId||'').replace(/^user-/,'') + '-');
  const el = document.createElement('div');
  el.className = 'msg-row ' + (isMe ? 'me' : 'ai');
  el.classList.add('streaming');
  el.innerHTML = '<div class="msg-avatar ai">🤖</div>' +
    '<div class="msg-col">' + _agentNameLine(senderId) + '<div class="msg-bubble"><div class="msg-think" style="display:none;font-size:12px;color:#8b949e;font-style:italic;padding-bottom:6px;border-bottom:1px solid #30363d;margin-bottom:6px"></div><div class="msg-content"></div></div>' +
    '<div class="msg-meta">' + new Date().toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'}) + '</div></div>';
  container.appendChild(el);
  return el;
}

// 正文流式渲染：Markdown + 尾部光标；长文降级为纯文本
function streamRenderNow(s, final) {
  if (!s || !s.el) return;
  const contentEl = s.el.querySelector('.msg-content');
  if (!contentEl) return;
  const text = s.content || '';
  if (!text) {
    if (!final) contentEl.innerHTML = '<span class="typing-dot">' + t('chat.thinking') + '</span>';
    return;
  }
  // ⭐ 长文降级：流式期间超过阈值只做纯文本渲染（textContent 天然防 XSS），
  //   收尾/封块时再一次性 Markdown 化，避免每帧全量重排把长回复拖到卡顿。
  if (!final && text.length > STREAM_HARD_DEGRADE) {
    contentEl.textContent = text;
    contentEl.insertAdjacentHTML('beforeend', '<span class="stream-cursor" aria-hidden="true"></span>');
    return;
  }
  contentEl.innerHTML = markdownToHtml(balanceCodeFences(text));
  if (final) {
    highlightBlocks(s.el);
  } else {
    contentEl.insertAdjacentHTML('beforeend', '<span class="stream-cursor" aria-hidden="true"></span>');
  }
}

function streamScheduleRender(s) {
  if (!s || s._dead || !s.el || s._renderTimer) return;
  s._renderTimer = setTimeout(function() {
    s._renderTimer = null;
    if (s._dead || !s.el) return;
    streamRenderNow(s, false);
    streamAutoScroll(s.containerId);
  }, streamRenderDelay(s));
}

// 思考区流式渲染：pre-wrap + 尾部光标
function streamScheduleThink(s) {
  if (!s || s._dead || !s.thinkEl || s._thinkTimer) return;
  s._thinkTimer = setTimeout(function() {
    s._thinkTimer = null;
    if (s._dead || !s.thinkEl) return;
    s.thinkEl.style.display = 'block';
    s.thinkEl.innerHTML = esc(s.think || '').replace(/\n/g, '<br>') + '<span class="stream-cursor think"></span>';
    streamAutoScroll(s.containerId);
  }, STREAM_RENDER_MS);
}

// 清除段级定时器：封块/收尾时防止悬挂回调误改已定稿的 DOM
function clearStreamTimers(s) {
  if (!s) return;
  if (s._renderTimer) { clearTimeout(s._renderTimer); s._renderTimer = null; }
  if (s._thinkTimer) { clearTimeout(s._thinkTimer); s._thinkTimer = null; }
}

// 定稿当前段气泡：摘流式态/光标/占位 → 最终 Markdown → 高亮
function finishSegmentEl(s) {
  if (!s || !s.el) return;
  const el = s.el;
  el.classList.remove('streaming');
  const dot = el.querySelector('.typing-dot');
  if (dot) dot.remove();
  const cur = el.querySelector('.msg-content .stream-cursor');
  if (cur) cur.remove();
  const contentEl = el.querySelector('.msg-content');
  if (contentEl) {
    if (s.content) { contentEl.innerHTML = markdownToHtml(balanceCodeFences(s.content)); highlightBlocks(el); }
    else contentEl.innerHTML = '';
  }
}

// 收起当前段思考区：摘尾部光标
function collapseThinkEl(s) {
  if (!s || !s.thinkEl) return;
  const cur = s.thinkEl.querySelector('.stream-cursor');
  if (cur) cur.remove();
}

// ⭐ 确保有活动段气泡：seal 之后 s.el 置空，下一段正文到达时在容器末尾新建气泡。
//   此刻工具卡已排在前面，新气泡自然落在工具卡之后 → 严格时序，杜绝倒置。
function ensureStreamSegment(s) {
  if (!s || s.el) return;
  if (s.chatId && currentChat && s.chatId !== currentChat) return;
  const container = document.getElementById(s.containerId || 'messages');
  if (!container) return;
  const el = buildStreamBubble(s, container);
  if (!el) return;
  s.el = el;
  s.thinkEl = el.querySelector('.msg-think');
  s.content = '';
  s.think = '';
  if (s.segments) s.segments.push(el); else s.segments = [el];
}

// ⭐ 时序封块：本轮正文流完、后端即将插入工具卡。定稿当前气泡并置空活动段，
//   下一段正文将新建气泡排在工具卡之后。
function sealStreamSegment(s) {
  if (!s || !s.el) return;
  clearStreamTimers(s);
  finishSegmentEl(s);
  collapseThinkEl(s);
  s.el = null;
  s.thinkEl = null;
  s.content = '';
  s.think = '';
}

// recentStreamed 保鲜：TTL 30s + 上限 50，防内存泄漏
function pruneRecentStreamed() {
  const now = Date.now();
  let keys = Object.keys(recentStreamed);
  for (let i = 0; i < keys.length; i++) {
    const rs = recentStreamed[keys[i]];
    if (!rs || (now - (rs.ts || 0)) > 30000) delete recentStreamed[keys[i]];
  }
  keys = Object.keys(recentStreamed);
  if (keys.length > 50) {
    keys.sort(function(a, b) { return (recentStreamed[a].ts || 0) - (recentStreamed[b].ts || 0); });
    for (let j = 0; j < keys.length - 50; j++) delete recentStreamed[keys[j]];
  }
}

// 流式收尾：定稿当前段 + 停节流（不封块，_dead 阻断后续调度）
function streamFinish(s) {
  if (!s) return;
  clearStreamTimers(s);
  finishSegmentEl(s);
  collapseThinkEl(s);
  s._dead = true;
}

function appendStreamingMsg(msg) {
  // ⭐ 会话隔离：别的 chat 的流式回复只登记状态，不往当前消息区塞气泡。
  //   DOM 留给切回来后的历史加载（服务端已落库）。
  if (msg && msg.chatId && currentChat && msg.chatId !== currentChat) {
    streamingMsgs[msg.msgId] = {
      el: null, content: '', think: '', thinkEl: null,
      chatId: msg.chatId, containerId: 'messages', from: msg.from || '',
      segments: [], _dead: false, _renderTimer: null, _thinkTimer: null, _offscreen: true
    };
    return;
  }
  const container = document.getElementById('messages');
  if (!container) return;
  const empty = container.querySelector('.empty'); if (empty) empty.remove();
  const senderId = (msg.from || '').replace(/^agent:/, '');
  const isMe = senderId.startsWith('agent-' + (clientId||'').replace(/^user-/,'') + '-');
  
  checkTimeDivider(container, msg.timestamp || Date.now());
  
  const el = document.createElement('div');
  el.className = 'msg-row ' + (isMe ? 'me' : 'ai');
  el.classList.add('streaming');
  const displayName = senderId.replace(/^agent-|^user-/, '').charAt(0).toUpperCase() || '?';
  el.innerHTML = '<div class="msg-avatar ai">🤖</div>' +
    '<div class="msg-col">' + _agentNameLine(senderId) + '<div class="msg-bubble"><div class="msg-think" style="display:none;font-size:12px;color:#8b949e;font-style:italic;padding-bottom:6px;border-bottom:1px solid #30363d;margin-bottom:6px"></div><div class="msg-content"><span class="typing-dot" style="animation:blink 1s infinite;color:#4a9eff"></span></div></div>' +
    '<div class="msg-meta">' + new Date(msg.timestamp || Date.now()).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'}) + '</div></div>';
  container.appendChild(el);
  container.scrollTop = container.scrollHeight;
  streamingMsgs[msg.msgId] = {
    el: el, content: '', think: '', thinkEl: el.querySelector('.msg-think'),
    chatId: msg.chatId, containerId: 'messages', from: msg.from || '',
    segments: [el], _dead: false, _renderTimer: null, _thinkTimer: null
  };
  // 首帧立刻显示思考占位（此前是硬编码的 typing-dot）
  streamRenderNow(streamingMsgs[msg.msgId], false);
}

// 时间分割。
let lastMsgTime = 0;
function checkTimeDivider(container, timestamp) {
  if (timestamp - lastMsgTime > 5 * 60 * 1000) {
    const divider = document.createElement('div');
    divider.className = 'msg-time-divider';
    divider.textContent = new Date(timestamp).toLocaleString('zh-CN', {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
    container.appendChild(divider);
  }
  lastMsgTime = timestamp;
}

// 消息操作
function copyMsg(btn) {
  const content = btn.closest('.msg-bubble').querySelector('.msg-content');
  if (content) { try { if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(content.textContent); toast(t('toast.copied')); } else { throw new Error('no clipboard'); } } catch(e) { try { var ta = document.createElement('textarea'); ta.value = content.textContent; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove(); toast(t('toast.copied')); } catch(e2) { toast('复制失败'); } } }
}
function replyMsg(btn) {
  const content = btn.closest('.msg-bubble').querySelector('.msg-content');
  if (!content) return;
  const input = document.getElementById('input');
  input.value = '> ' + content.textContent.slice(0, 80) + '\n' + input.value;
  input.focus();
}
function deleteMsg(btn) {
  if (confirm(t('chat.confirmDeleteMsg'))) {
    const row = btn.closest('.msg-row');
    const msgId = row ? row.dataset.id || row.getAttribute('data-msg-id') : null;
    if (msgId && currentChat) {
      api('/api/chats/' + encodeURIComponent(currentChat) + '/messages/' + encodeURIComponent(msgId), 'DELETE').catch(()=>{});
    }
    if (row) row.remove();
    updateCtxInfo();
  }
}
function forwardMsg(btn) {
  const content = btn.closest('.msg-bubble').querySelector('.msg-content');
  if (!content) return;
  const chatId = prompt(t('chat.forwardPh'));
  if (!chatId || !ws || ws.readyState !== 1) return;
  ws.send(JSON.stringify({ type: 'message', chatId: chatId, content: content.textContent }));
  toast(t('chat.forwarded'));
}

// 语音播放
let currentAudio = null;
function playVoice(btn, url) {
  if (currentAudio && !currentAudio.paused) {
    currentAudio.pause();
    btn.classList.remove('playing');
    btn.textContent = '🔊';
    if (currentAudio.src === location.origin + url) { currentAudio = null; return; }
  }
  currentAudio = new Audio(url);
  btn.classList.add('playing');
  btn.textContent = '🔊';
  currentAudio.play();
  currentAudio.onended = () => { btn.classList.remove('playing'); btn.textContent = '🔊'; currentAudio = null; };
  currentAudio.onerror = () => { btn.classList.remove('playing'); btn.textContent = '🔊'; toast(t('err.playFail')); currentAudio = null; };
}

// V5 通知
let notificationPermission = false;
function requestNotificationPermission() {
  try {
    if (typeof Notification !== 'undefined' && 'Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission().then(p => { notificationPermission = p === 'granted'; });
    } else { notificationPermission = (typeof Notification !== 'undefined') && Notification.permission === 'granted'; }
  } catch (e) { notificationPermission = false; }
}
function showNotification(title, body) {
  // 仅在用户开启通知偏好（localStorage lingxi-notify === '1'）时弹出。
  // 默认只在窗口失焦时弹，lingxi-notify-always === '1' 时始终弹。
  if (localStorage.getItem('lingxi-notify') !== '1') return;
  if (!notificationPermission) return;
  var always = localStorage.getItem('lingxi-notify-always') === '1';
  if (!always && !document.hidden) return;
  if (typeof Notification !== 'undefined') { try { new Notification(title, { body, icon: '/favicon.ico' }); } catch(e){} }
}
requestNotificationPermission();

// ── Send ──
// 新建会话
function newChat() {
  if (!clientId) { toast(t('toast.notConnected')); return; }
  // v2.0.25: 与新建群聊(showCreateGroup)一致，先让用户命名
  var _n = prompt(t('chat.newChatNamePh'), '');
  if (_n === null) return;
  var _name = _n.trim();
  if (!_name) { toast(t('chat.renameEmpty')); return; }
  const newId = 'chat-' + clientId + '-' + Date.now().toString(36);
  // 立即切换到新会话，不。API 返回
  currentChat = newId;
  document.getElementById('chatTitle').textContent = _name;
  document.getElementById('ctxInfo').textContent = '';
  document.getElementById('messages').innerHTML = '<div class="empty">'+t('chat.newChatHint')+'</div>';
  lastMsgTime = 0;
  // 清理所有流式状。
  streamingMsgs = {};
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({type:'subscribe', chatId: newId}));
  // 异步创建后端记录：聊。+ 用户 participant + AI Agent participant
  api('/api/chats', 'POST', { id: newId, type: 'private', name: _name }).then(() => {
    // 加用。
    api('/api/participants', 'POST', { id: 'p-' + newId + '-me', chatId: newId, userId: lanMyId(), role: 'owner' })
      .catch(function(e) { console.warn('participant user:', e); return api('/api/participants', 'POST', { id: 'p-' + newId + '-me', chatId: newId, userId: clientId, role: 'owner' }); })
      .catch(function(e) { console.warn('participant user retry:', e); });
    // 。AI Agent 。查已。Agent 列表，把第一个加进来
    api('/api/agents').then(d => {
      const agents = d.agents || [];
      if (agents.length > 0) {
        const agent = agents[0];
        api('/api/participants', 'POST', { id: 'p-' + newId + '-agent', chatId: newId, agentId: agent.id, role: 'agent' })
          .then(() => loadChatList())
          .catch(e => console.warn('participant agent:', e));
      } else {
        loadChatList();
      }
    }).catch(e => { console.warn('agents:', e); loadChatList(); });
  }).catch(e => console.warn('create chat:', e));
}

// 更新上下文信息（消息。+ token 估算。
function updateCtxInfo() {
  const container = document.getElementById('messages');
  const msgs = container.querySelectorAll('.msg-bubble');
  const msgCount = msgs.length;
  let totalText = '';
  msgs.forEach(m => totalText += m.textContent || '');
  // 粗略估算：中。字≈1.5token，英。词≈1.3token
  const cnChars = (totalText.match(/[一-鿿]/g) || []).length;
  const enWords = (totalText.match(/[a-zA-Z]+/g) || []).length;
  const estTokens = Math.ceil(cnChars * 1.5 + enWords * 1.3);
  // 路由开启时实际生效的是回复模型，显示真实生效模型而非顶部下拉框的静态。
  let model;
  if (document.getElementById('routeEnabled')?.checked && document.getElementById('replyModelSelect')?.value) {
    model = document.getElementById('replyModelSelect').value;
  } else {
    model = document.getElementById('headerModelSelect')?.value || t('misc.default');
  }
  const el = document.getElementById('ctxInfo');
  if (msgCount > 0) {
    el.textContent = t('chat.ctxInfo', { count: msgCount, tokens: estTokens.toLocaleString(), model: model });
    // 。20000 token 显示警告
    if (estTokens > 20000) {
      el.style.color = '#faad14';
      el.textContent += t('chat.ctxLarge');
    } else if (estTokens > 28000) {
      el.style.color = '#e74c3c';
      el.textContent += t('chat.ctxCompact');
    } else {
      el.style.color = '#666';
    }
  } else {
    el.textContent = '';
  }
}

function isChatGenerating(chatId) {
  return (generatingChats[chatId] || 0) > 0;
}
// 强制重置某聊天的生成状态（安全 / 手动恢复）
function forceResetGenerating(chatId) {
  if (!chatId) return;
  var had = generatingChats[chatId] || 0;
  var dropped = 0;
  generatingChats[chatId] = 0;
  // 清理该聊天所有残留的 streaming msg：先 streamFinish 定稿气泡（避免留下半截打字机），再删除
  for (const mid in streamingMsgs) {
    if (streamingMsgs[mid] && streamingMsgs[mid].chatId === chatId) {
      try { streamFinish(streamingMsgs[mid]); } catch (e) {}
      delete streamingMsgs[mid];
      dropped++;
    }
  }
  for (const mid in streamLastSeen) {
    if (streamLastSeen[mid] && streamLastSeen[mid].chatId === chatId) delete streamLastSeen[mid];
  }
  if (had || dropped) console.warn('[ForceReset] chatId=' + chatId + ' generating ' + had + '→0, 丢弃残留流 ' + dropped + ' 条');
  updateGenUI();
  maybeFlushQueue(chatId);
}
// 根据"当前聊天是否生成 / 队列是否有消息，刷新停止按钮和排队提示。
// 当前会话的排队条数（排队条属于当前会话语境，不能显示全局数）
function queueCountFor(chatId) {
  if (!chatId) return 0;
  var n = 0;
  for (var i = 0; i < sendQueue.length; i++) { if (sendQueue[i].chatId === chatId) n++; }
  return n;
}
function updateGenUI() {
  const stopBar = document.getElementById('stopBar');
  const queueBar = document.getElementById('queueBar');
  const busy = !!(currentChat && isChatGenerating(currentChat));
  if (stopBar) stopBar.style.display = busy ? 'flex' : 'none';
  if (queueBar) {
    if (queueCountFor(currentChat) > 0) {
      queueBar.style.display = 'flex';
      const qc = document.getElementById('queueCount');
      if (qc) qc.textContent = t('chat.queuedInfo', { n: queueCountFor(currentChat) });
    } else {
      queueBar.style.display = 'none';
    }
  }
}
// 停止当前聊天的生成（服务端会真正 abort 掉正在进行的回复。
function stopGeneration() {
  if (!currentChat || !ws || ws.readyState !== 1) return;
  ws.send(JSON.stringify({ type: 'stop', chatId: currentChat }));
  toast(t('chat.stopRequested'));
}
// "取消排队"只应影响当前会话：旧实现 sendQueue = [] 会把其他会话里
// 还没发出去的排队消息一并静默丢弃，用户毫无察觉。
function clearQueue() {
  var cid = currentChat;
  if (!cid) return;
  var removed = 0, kept = [];
  for (var i = 0; i < sendQueue.length; i++) {
    if (sendQueue[i].chatId === cid) removed++;
    else kept.push(sendQueue[i]);
  }
  if (!removed) { toast(t('chat.queueCleared')); return; }
  sendQueue = kept;
  updateGenUI();
  var other = sendQueue.length;
  toast(other > 0
    ? (t('chat.queueCleared') + '（其他会话仍有 ' + other + ' 条待发送）')
    : t('chat.queueCleared'));
}
// 某聊天回复结束后，若队列里有该聊天的消息则自动发送下一。
function maybeFlushQueue(chatId) {
  if (!sendQueue.length) return;
  if (!ws || ws.readyState !== 1) return;
  // [STOP-RESET] 同一会话 1s 内只自动放行一条：stop.ack / streaming.end / 看门狗 可能几乎同时触发复位，
  //   无冷却会在服务端 streaming.start 到达之前把队列里多条消息一次性全发出去
  const _nowFlush = Date.now();
  const _cooling = sendQueue.some(m => !isChatGenerating(m.chatId) && queueFlushAt[m.chatId] && _nowFlush - queueFlushAt[m.chatId] < 1000);
  if (_cooling) return;
  // 找到队列中第一个"其聊天已不在生成中"的消息发送。
  // 原实现只看队首，若队首属于别的聊天，会挡住后面已结束聊天的消息，导致永久卡队列。
  let nextIdx = -1;
  for (let i = 0; i < sendQueue.length; i++) {
    if (!isChatGenerating(sendQueue[i].chatId)) { nextIdx = i; break; }
  }
  if (nextIdx === -1) return; // 所有排队消息的聊天都还在生成中，继续等
  const next = sendQueue.splice(nextIdx, 1)[0];
  queueFlushAt[next.chatId] = Date.now();
  // 支持文件类排队消息（含 fileType/originalName）和普通文本消息。
  var sendPayload = { type: 'message', chatId: next.chatId, content: next.content };
  if (next.fileType) { sendPayload.fileType = next.fileType; sendPayload.originalName = next.originalName; }
  ws.send(JSON.stringify(sendPayload));
  // 乐观渲染：排队消息发出后立即显示
  const _dedupKey = next.chatId + '|' + next.content + '|' + (clientId || '');
  _optimisticSent.add(_dedupKey);
  setTimeout(() => _optimisticSent.delete(_dedupKey), 8000);
  var renderMsg = { chatId: next.chatId, senderId: clientId || 'user', senderType: 'user', content: next.content, timestamp: Date.now() };
  if (next.fileType) { renderMsg.fileType = next.fileType; renderMsg.originalName = next.originalName; }
  appendMessage(renderMsg);
  updateGenUI();
}

async function send() {
  const input = document.getElementById('input');
  const content = input.value.trim();
  const attachments = (window.__pendingAttachments || []).slice();
  if (!content && !attachments.length) return;
  if (!currentChat) { toast(t('chat.selectChatFirst')); return; }
  const chatId = currentChat;

  // ── v2.0.35 附件先入预览区，不立发；用户补充文字后按 Enter/点发送才真正上传发送 ──
  if (attachments.length) {
    input.value = '';
    clearPendingAttachments();
    if (!ws || ws.readyState !== 1) { toast(t('toast.notConnected')); return; }
    for (let ai = 0; ai < attachments.length; ai++) {
      try {
        const upUrl = await uploadPendingFile(attachments[ai]);
        const msgType = attachments[ai].isImage ? 'image' : 'file';
        ws.send(JSON.stringify({ type: 'message', chatId: chatId, content: upUrl, originalName: attachments[ai].name, fileType: msgType }));
        appendMessage({ chatId: chatId, senderId: clientId || 'user', senderType: 'user', content: upUrl, fileType: msgType, originalName: attachments[ai].name, timestamp: Date.now() });
      } catch(ue) {
        toast(t('err.uploadError') + ': ' + (ue.message || ''));
      }
    }
    if (!content) return; // 只发附件
  }

  // 跨平台好友聊天：。HTTP -> 本地引擎 -> Mesh 中继
  if (String(chatId).startsWith('chat-platform-')) {
    if (!ws || ws.readyState !== 1) { toast(t('chat.engineNotConnected')); return; }
    input.value = '';
    const _uid = String(lanMeId || clientId || 'user');
    appendMessage({ chatId, senderId: _uid, senderType: 'user', content, timestamp: Date.now() });
    // 乐观渲染去重：把多种自身 ID 形态都加入去重集合，服务端回传时命中即跳过（修复重复消息）
    [_uid, String(lanMeId || ''), String(clientId || ''), String(lanMeId || '').replace(/^user-/, '')].filter(Boolean).forEach(function(uid) {
      const _k = chatId + '|' + content + '|' + uid;
      _optimisticSent.add(_k);
      setTimeout(function() { _optimisticSent.delete(_k); }, 8000);
    });
    try {
      const d = await api('/api/chats/' + encodeURIComponent(chatId) + '/send-friend', 'POST', { content, fromUserId: lanMeId || clientId });
      if (!d.ok) toast(d.error?.message || d.error || t('err.sendFail'));
    } catch(e) { toast(t('err.sendFail') + ': ' + (e.message || '')); }
    return;
  }

  if (!ws || ws.readyState !== 1) return;
  if (isChatGenerating(chatId)) {
    // Agent 正在回复 。先排队，等回复结束后按序自动发送，避免并发回复互相打断
    sendQueue.push({ chatId: chatId, content: content });
    input.value = '';
    updateGenUI();
    toast(t('chat.queuedAuto', { n: queueCountFor(chatId) }));
    return;
  }
  ws.send(JSON.stringify({ type: 'message', chatId: chatId, content: content }));
  input.value = '';
  // 乐观渲染：立即在本地显示用户消息，不等服务端回传
  const _dedupKey = chatId + '|' + content + '|' + (clientId || '');
  _optimisticSent.add(_dedupKey);
  setTimeout(() => _optimisticSent.delete(_dedupKey), 8000); // 8秒后清理
  appendMessage({ chatId, senderId: clientId || 'user', senderType: 'user', content, timestamp: Date.now() });
}

document.getElementById('input').addEventListener('keydown', function(e) {
  if (isMentioning && e.key === 'Enter') { e.preventDefault(); selectMention(mentionIndex); return; }
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  checkMention();
});
document.getElementById('input').addEventListener('input', checkMention);

// ── v2.0.35 附件预览：粘贴/拖拽/📎 选文件 → 先进输入框上方的预览条，不立即发送 ──
window.__pendingAttachments = [];
function getPendingAttachments() { return window.__pendingAttachments || (window.__pendingAttachments = []); }
function queueAttachment(file) {
  if (!file) return;
  if (!currentChat) { toast(t('chat.selectChatFirst')); return; }
  if (file.size > 10 * 1024 * 1024) { toast(t('err.fileTooLarge')); return; }
  var arr = getPendingAttachments();
  var isImg = !!(file.type && file.type.startsWith('image/'));
  var name = file.name && file.name !== 'image.png' ? file.name : ('截图-' + new Date().toISOString().slice(11, 19).replace(/:/g, '') + (isImg ? '.png' : ''));
  arr.push({
    file: file,
    name: name,
    size: file.size,
    isImage: isImg,
    previewUrl: isImg ? URL.createObjectURL(file) : ''
  });
  renderAttachTray();
}
function ensureAttachTray() {
  var tray = document.getElementById('attachTray');
  if (tray) return tray;
  var inputEl = document.getElementById('input');
  if (!inputEl) return null;
  var inputArea = inputEl.closest('.input-area');
  if (!inputArea || !inputArea.parentNode) return null;
  tray = document.createElement('div');
  tray.id = 'attachTray';
  tray.style.cssText = 'display:none;flex-wrap:wrap;gap:8px;padding:8px 14px;border-top:1px solid var(--border);background:var(--bg2)';
  inputArea.parentNode.insertBefore(tray, inputArea);
  return tray;
}
function renderAttachTray() {
  var tray = ensureAttachTray();
  if (!tray) return;
  var arr = getPendingAttachments();
  if (!arr.length) { tray.style.display = 'none'; tray.innerHTML = ''; return; }
  tray.style.display = 'flex';
  tray.innerHTML = arr.map(function(a, i) {
    var thumb = a.isImage
      ? '<img src="' + a.previewUrl + '" style="width:44px;height:44px;object-fit:cover;border-radius:6px;display:block">'
      : '<div style="width:44px;height:44px;display:flex;align-items:center;justify-content:center;font-size:20px;background:var(--bg3);border-radius:6px">\uD83D\uDCC4</div>';
    return '<div style="position:relative;display:flex;align-items:center;gap:8px;background:var(--bg3);border:1px solid var(--border);border-radius:8px;padding:4px 8px 4px 4px">'
      + thumb
      + '<div style="font-size:11px;color:var(--text2);max-width:170px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(a.name)
      + '<br><span style="color:var(--text3)">' + (a.size / 1024).toFixed(0) + ' KB · 待发送</span></div>'
      + '<button type="button" title="移除" onclick="removePendingAttachment(' + i + ')" style="border:none;background:transparent;color:var(--text3);cursor:pointer;font-size:14px;padding:0 2px">\u2715</button>'
      + '</div>';
  }).join('') + '<div style="font-size:11px;color:var(--text3);align-self:center;margin-left:auto">可直接在输入框补充文字，按 Enter 一起发送</div>';
}
function removePendingAttachment(i) {
  var arr = getPendingAttachments();
  var it = arr[i];
  if (it && it.previewUrl) { try { URL.revokeObjectURL(it.previewUrl); } catch(e) {} }
  arr.splice(i, 1);
  renderAttachTray();
}
function clearPendingAttachments() {
  var arr = getPendingAttachments();
  arr.forEach(function(it) { if (it && it.previewUrl) { try { URL.revokeObjectURL(it.previewUrl); } catch(e) {} } });
  arr.length = 0;
  renderAttachTray();
}
async function uploadPendingFile(a) {
  var fd = new FormData();
  fd.append('file', a.file, a.name);
  var headers = {};
  var token = localStorage.getItem('authToken');
  if (token) headers['Authorization'] = 'Bearer ' + token;
  var res = await fetch('/api/upload', { method: 'POST', headers: headers, body: fd });
  var data = null;
  try { data = await res.json(); } catch(e) {}
  if (!data || !data.ok) throw new Error(_errMsg(data, 'HTTP ' + res.status));
  return data.url;
}

// ── 粘贴截图 ──
document.addEventListener('paste', function(e) {
  const items = e.clipboardData?.items || [];
  for (const item of items) {
    if (item.type.startsWith('image/')) {
      e.preventDefault();
      const file = item.getAsFile();
      if (!file) continue;
      queueAttachment(file);
      break;
    }
  }
});

// ── 拖拽图片 ──
document.addEventListener('dragover', function(e) { e.preventDefault(); });
document.addEventListener('drop', function(e) {
  e.preventDefault();
  const files = e.dataTransfer?.files || [];
  for (const file of files) queueAttachment(file);
});

// ── File Upload ──
// v2.0.35: 点击 📎 选文件后先进预览条（与粘贴/拖拽一致），可补充文字后再发送
function onFileSelected(input) {
  const file = input.files[0];
  if (!file) return;
  queueAttachment(file);
  input.value = ''; // 重置以便再次选择同一文件
}
function clearFile() {
  currentFile = null;
  document.getElementById('fileInput').value = '';
  document.getElementById('filePreview').style.display = 'none';
}
async function sendFile() {
  if (!currentFile || !ws || ws.readyState !== 1) return;
  if (!currentChat) { toast(t('chat.selectChatFirst')); clearFile(); return; }
  const chatId = currentChat;
  const fd = new FormData();
  fd.append('file', currentFile);
  var token = localStorage.getItem('authToken');
  try {
    var headers = {};
    if (token) headers['Authorization'] = 'Bearer ' + token;
    const res = await fetch('/api/upload', { method: 'POST', headers: headers, body: fd });
    const data = await res.json();
    if (data.ok) {
      const msgType = currentFile.type.startsWith('image/') ? 'image' : 'file';
      // 检查是否生成中：生成中时排。
      if (isChatGenerating(chatId)) {
        sendQueue.push({ chatId: chatId, content: data.url, fileType: msgType, originalName: currentFile.name, isFile: true });
        updateGenUI();
        toast(t('chat.queuedAuto', { n: queueCountFor(chatId) }));
      } else {
        ws.send(JSON.stringify({ type: 'message', chatId: chatId, content: data.url, originalName: currentFile.name, fileType: msgType }));
        // 乐观渲染
        const _dedupKey = chatId + '|' + data.url + '|' + (clientId || '');
        _optimisticSent.add(_dedupKey);
        setTimeout(() => _optimisticSent.delete(_dedupKey), 8000);
        appendMessage({ chatId, senderId: clientId || 'user', senderType: 'user', content: data.url, fileType: msgType, originalName: currentFile.name, timestamp: Date.now() });
      }
    } else { toast(t('err.uploadFail') + ': ' + (data?.error?.message || data?.error || '')); }
  } catch(e) { toast(t('err.uploadError') + ': ' + (e.message || '')); }
  clearFile();
}
// 合并文件发送逻辑。send()
const _origSend = send;
send = function() { if (currentFile) sendFile(); else _origSend(); };

// ── Mention ──
function checkMention() {
  const input = document.getElementById('input');
  const dropdown = document.getElementById('mentionDropdown');
  const text = input.value;
  const pos = input.selectionStart;
  const before = text.slice(0, pos);
  const lastAt = before.lastIndexOf('@');
  if (lastAt === -1 || before.slice(lastAt+1).includes(' ')) {
    dropdown.style.display = 'none'; isMentioning = false; return;
  }
  const query = before.slice(lastAt+1).toLowerCase();
  if (!currentChat) return;
  api('/api/chats/' + encodeURIComponent(currentChat) + '/participants').then(data => {
    mentionList = (data.participants||[]).filter(p => {
      const n = (p.display_name||p.user_id||p.agent_id||'').toLowerCase();
      return !!p.agent_id || n.includes(query);
    }).map(p => ({ id: p.agent_id||p.user_id, name: p.display_name||p.agent_id, isAgent: !!p.agent_id }));
    if (!mentionList.length) { dropdown.style.display = 'none'; return; }
    dropdown.innerHTML = mentionList.map((m,i) => '<div class="mention-item'+(i===0?' active':'')+'" onclick="selectMention('+i+')">'+(m.isAgent?'🤖 ':'👤 ')+esc(m.name)+'</div>').join('');
    dropdown.style.display = 'block'; isMentioning = true; mentionIndex = 0;
  }).catch(()=>{});
}
function selectMention(i) {
  const input = document.getElementById('input');
  const text = input.value;
  const pos = input.selectionStart;
  const before = text.slice(0, pos);
  const lastAt = before.lastIndexOf('@');
  if (lastAt === -1) return;
  const m = mentionList[i]; if (!m) return;
  input.value = text.slice(0, lastAt) + '@' + m.name + ' ' + text.slice(pos);
  document.getElementById('mentionDropdown').style.display = 'none'; isMentioning = false; input.focus();
}
document.getElementById('input').addEventListener('keydown', function(e) {
  if (!isMentioning) return;
  const items = document.getElementById('mentionDropdown').querySelectorAll('.mention-item');
  if (e.key === 'ArrowDown') { e.preventDefault(); mentionIndex = (mentionIndex+1)%items.length; highlightMention(items); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); mentionIndex = (mentionIndex-1+items.length)%items.length; highlightMention(items); }
  else if (e.key === 'Enter' && isMentioning) { e.preventDefault(); selectMention(mentionIndex); }
  else if (e.key === 'Escape') { document.getElementById('mentionDropdown').style.display = 'none'; isMentioning = false; }
});
function highlightMention(items) { items.forEach((it,i) => it.classList.toggle('active', i===mentionIndex)); }

// ── Friends ──
function showFriendPanel() { if (window.LxFriends) { LxFriends.open(); return; } document.getElementById('chatList').style.display='none'; document.getElementById('friendPanel').style.display='flex'; loadFriends().catch(()=>{}); loadRequests().catch(()=>{}); }
function hideFriendPanel() { if (window.LxFriends) LxFriends.close(); document.getElementById('chatList').style.display=''; document.getElementById('friendPanel').style.display='none'; }
function switchFriendTab(tab) {
  currentFriendTab = tab;
  document.getElementById('tabFriends').className = tab==='friends'?'active':'';
  document.getElementById('tabRequests').className = tab==='requests'?'active':'';
  document.getElementById('friendsList').className = tab==='friends'?'':'hidden';
  document.getElementById('requestsList').className = tab==='requests'?'':'hidden';
  if (tab==='requests') loadRequests().catch(()=>{});
}
// ══════════════════════════════════════════
// ── 好友系统（完整版 - 走云平台 API。──
// ══════════════════════════════════════════
let outgoingRequests = [];

async function searchUsers() {
  const q = document.getElementById('searchBox').value.trim();
  if (!q) { document.getElementById('searchResult').innerHTML=''; return; }
  document.getElementById('searchResult').innerHTML = '<div style="padding:10px;color:var(--text3);font-size:12px">'+t('chat.searching')+'</div>';
  try {
    let data;
    if (authToken) {
      data = await platformApi('/api/lan/search?q=' + encodeURIComponent(q), 'GET');
      // v2.0.9: token 失效。01/ok:false）时清除。token 并回退本地免登录搜。
      if (!data || data.ok === false) { data = await api('/api/lan/search?q=' + encodeURIComponent(q), 'GET'); }
      // ★ FIX-PENDING-UI(2026-12-17): 保留 userId，pending/自己 判定需要内部 ID 兜底
      searchResults = (data.results || []).map(u => ({ id: String(u.numericId), displayName: u.displayName, numericId: u.numericId, userId: u.userId, instanceId: u.instanceId || '' }));
    } else {
      // v2.0.9: 未登录也统一走免鉴权 /api/lan/search，避免 /api/users 需要登录。
      data = await api('/api/lan/search?q=' + encodeURIComponent(q), 'GET');
      // ★ FIX-PENDING-UI(2026-12-17): 保留 userId，pending/自己 判定需要内部 ID 兜底
      searchResults = (data.results || []).map(u => ({ id: String(u.numericId), displayName: u.displayName, numericId: u.numericId, userId: u.userId, instanceId: u.instanceId || '' }));
    }
    renderSearch();
  } catch(e) { document.getElementById('searchResult').innerHTML = '<div style="padding:10px;color:#ef4444;font-size:12px">'+t('err.searchFail')+'</div>'; }
}
function renderSearch() {
  const c = document.getElementById('searchResult');
  if (!searchResults.length) { c.innerHTML='<div style="padding:10px;color:var(--text3);font-size:12px">'+t('search.noResult')+'</div>'; return; }
  // 去重（同一用户可能出现多次。
  const seen = new Set();
  const unique = searchResults.filter(u => { const k = String(u.numericId||u.id); if (seen.has(k)) return false; seen.add(k); return true; });
  c.innerHTML = unique.map(u => {
    const uid = String(u.numericId || u.id);
    // 2026-12-12 FIX：uid 是数字号(10250)，friendId 是 u-xxxx，原来硬比永远 false → 加成功了仍显示「添加」
    const isFriend = myFriends.some(f => String(f.friendId) === uid || String(f.numericId) === uid || (u.userId && String(f.friendId) === String(u.userId)));
    const isPending = outgoingRequests.some(r => r.status === 'pending' && (String(r.toUserId) === uid || (u.userId && String(r.toUserId) === String(u.userId)) || String(r.toNumericId) === uid));
    const isMe = u.isSelf === true || uid === String(lanMeId) || String(u.userId || '') === String(clientId || '');
    let action;
    if (isMe) action = '<span style="color:var(--text3);font-size:11px">'+t('friends.me')+'</span>';
    else if (isFriend) action = '<span style="color:#4ade80;font-size:11px">'+t('friends.isFriend')+'</span>';
    else if (isPending) action = '<span style="color:#f59e0b;font-size:11px">'+t('friends.requestedStatus')+'</span>';
    else action = '<button class="btn-sm btn-accept" onclick="askAddFriend(\''+uid+'\',\''+(u.displayName||'').replace(/'/g,'')+'\',\''+(u.instanceId||'')+'\')">'+t('social.addFriend')+'</button>';
    const avatar = '<div style="width:36px;height:36px;border-radius:50%;background:var(--bg3);display:flex;align-items:center;justify-content:center;font-size:16px;flex-shrink:0">'+esc((u.displayName||'?')[0].toUpperCase())+'</div>';
    return '<div class="friend-item" style="display:flex;align-items:center;gap:10px">'+avatar+'<div style="flex:1;min-width:0"><div style="font-size:13px;color:var(--text);font-weight:500">'+esc(u.displayName)+'</div><div style="font-size:11px;color:var(--text3)">ID: '+uid+'</div></div><div>'+action+'</div></div>';
  }).join('');
}
function askAddFriend(to, name, inst) { if (window.LxFriends) { LxFriends.openRequestDialog(String(to), name || '', inst || ''); } else { sendRequest(to, '', inst || ''); } }
async function sendRequest(to, _presetMsg, _instanceId) {
  if (!authToken && !clientId) { toast(t('toast.connectFirst')); return false; }
  // 防重复：先检查本地状。
  const uid = String(to);
  // 2026-12-12 FIX：friendId 是 u-xxxx、uid 是数字号 10250，原来两者硬比永远不相等 → 防重复形同虚设
  if (myFriends.some(f => String(f.friendId) === uid || String(f.numericId) === uid)) { toast(t('friends.alreadyFriends')); return false; }
  if (outgoingRequests.some(r => (String(r.toUserId) === uid || String(r.toNumericId) === uid) && r.status === 'pending')) { toast(t('friends.requestPending')); return false; }
  // U1 修复：允许填写验证消息（可选），让对方知道你是谁、为何添加
  const message = (typeof _presetMsg === 'string' ? _presetMsg : '').trim().slice(0, 200);
  try {
    const fromUserId = lanMeId || clientId;
    // v2.0.11: 。authToken 时优先走 platformApi，失败回退本地 api
    let d;
    // 2026-12-30 FIX: toNumericId 支持数字ID/邮箱/用户名（后端统一解析）；Number() 会把非数字变 NaN→null→400
    const toRef = /^\d+$/.test(uid) ? Number(uid) : uid;
    const _frBody = { fromUserId, toNumericId: toRef, message, instanceId: _instanceId || undefined };
    if (authToken) {
      try { d = await platformApi('/api/lan/friend-request', 'POST', _frBody); } catch (_pe) { d = null; }
      if (!d || d.ok === false) { d = await api('/api/lan/friend-request', 'POST', _frBody); }
    } else {
      d = await api('/api/lan/friend-request', 'POST', _frBody);
    }
    if (d.error) { toast(_errMsg(d, '发送失败')); return false; }
    // 2026-12-12 FIX：同实例 autoAccept 时后端直接返回 status='accepted'（已是好友）。
    // 旧逻辑一律按「申请已发送」处理：塞一条假 pending、不刷新好友列表 → 搜索结果仍显示「添加」、
    // 通讯录里也没人，用户以为「加不上好友」（反复点、反复「已发送」）。
    if (d && d.status === 'accepted') {
      toast(t('friends.addedDirect'));
      await loadFriends().catch(() => {});
    } else {
      toast(t('friends.requestSent'));
      // 立即更新本地状态，防止重复点击
      outgoingRequests.push({ toUserId: uid, status: 'pending', toName: searchResults.find(u => String(u.numericId || u.id) === uid)?.displayName || (t('profile.defaultUser') + uid), createdAt: Date.now() });
    }
    searchUsers(); loadRequests().catch(() => {});
    return true; // S5: 显式成功标志，供 friends-ui 判断是否提示「已发送」
  } catch(e) { toast(t('err.sendFail')); return false; }
}
async function loadFriends() {
  if (!authToken && !clientId) return;
  try {
    let d;
    if (authToken) {
      try { d = await platformApi('/api/lan/friends?userId=' + encodeURIComponent(lanMeId || clientId), 'GET'); } catch (_pe) { d = null; }
      // v2.0.11: platformApi 失败时回退到本。API
      if (!d || d.ok === false) {
        // 平台失败只回退本地接口，不清 token
        d = await api('/api/friends/list?userId=' + encodeURIComponent(lanMeId || clientId));
      }
    } else {
      d = await api('/api/friends/list?userId=' + encodeURIComponent(lanMeId || clientId));
    }
    // 去重（同一好友可能有多条记录）
    const seen = new Set();
    myFriends = (d.friends||[]).filter(f => { const k = String(f.friendId); if (seen.has(k)) return false; seen.add(k); return true; });
    renderFriends();
    if (window.LxFriends) LxFriends.syncFromState();
  } catch(e){}
}
function renderFriends() {
  const el = document.getElementById('friendsList');
  if (!myFriends.length) {
    el.innerHTML = '<div style="padding:30px;text-align:center;color:var(--text3)"><div style="font-size:28px;margin-bottom:8px">👥</div><div style="font-size:13px">'+t('friends.noFriends')+'</div><div style="font-size:11px;margin-top:4px">'+t('friends.searchHint')+'</div></div>';
    return;
  }
  el.innerHTML = myFriends.map(f => {
    const fid = String(f.friendId);
    const fname = f.friendName || f.displayName || (t('profile.defaultUser')+fid);
    const femail = f.friendEmail || '';
    const initial = (fname||'?')[0].toUpperCase();
    const avatar = '<div style="width:40px;height:40px;border-radius:50%;background:linear-gradient(135deg,var(--accent),#8b5cf6);display:flex;align-items:center;justify-content:center;font-size:18px;color:#fff;flex-shrink:0;font-weight:600">'+esc(initial)+'</div>';
    return '<div class="friend-item" style="display:flex;align-items:center;gap:10px;padding:10px">' +
      avatar +
      '<div style="flex:1;min-width:0;cursor:pointer" onclick="openChatFriend(\''+fid+'\',\''+esc(fname)+'\')">' +
        '<div style="font-size:14px;color:var(--text);font-weight:500">'+esc(fname)+'</div>' +
        '<div style="font-size:11px;color:var(--text3);margin-top:2px">ID: '+fid+(femail?' · '+esc(femail):'')+'</div>' +
      '</div>' +
      '<div style="display:flex;gap:4px;flex-shrink:0">' +
        '<button class="btn-sm" style="background:var(--accent);color:#fff;padding:4px 10px;font-size:11px" onclick="openChatFriend(\''+fid+'\',\''+esc(fname)+'\')" title="'+t('friends.sendMsg')+'">💬</button>' +
        '<button class="btn-sm" style="background:var(--bg3);color:var(--text3);padding:4px 8px;font-size:11px" onclick="confirmDeleteFriend(\''+fid+'\',\''+esc(fname)+'\')" title="'+t('friends.deleteFriend')+'">🗑</button>' +
      '</div></div>';
  }).join('');
}
async function openChatFriend(fid, fname) {
  const myNumericId = lanMeId || clientId;
  const chatId = 'chat-platform-' + [String(myNumericId), String(fid)].sort().join('-');
  try {
    const d = await api('/api/chats?userId=' + encodeURIComponent(myNumericId)); const exists = (d.chats||[]).some(c=>c.id===chatId);
    if (!exists) {
      await api('/api/chats', 'POST', { id: chatId, type: 'private', name: fname });
      await api('/api/participants', 'POST', { id: 'p-'+chatId+'-1', chatId, userId: String(myNumericId) });
      await api('/api/participants', 'POST', { id: 'p-'+chatId+'-2', chatId, userId: String(fid) });
    }
    hideFriendPanel(); await loadChatList(); switchChat(chatId);
  } catch(e) { console.error('[openChatFriend]', e); toast(t('err.openChatFail')); }
}
function confirmDeleteFriend(fid, fname) {
  if (window.LxFriends) { LxFriends.confirmDelete(fid, fname); return; }
  if (confirm(t('friends.confirmDelete', {name: fname}))) {
    deleteFriend(fid);
  }
}
async function deleteFriend(fid) {
  try {
    if (authToken) {
      let d = null;
      try { d = await platformApi('/api/lan/friends/' + fid, 'DELETE'); } catch (_pe) { d = null; }
      if (!d || d.ok === false) {
        // 平台失败只回退本地删除，绝不清空 authToken（否则用户被莫名踢下线）
        await api('/api/friends/' + fid + '?userId=' + encodeURIComponent(lanMeId || clientId), 'DELETE');
      } else if (d.error) { toast(d.error); return; }
    } else {
      const d = await api('/api/friends/' + fid + '?userId=' + encodeURIComponent(lanMeId || clientId), 'DELETE');
      if (d.error) { toast(d.error); return; }
    }
    toast(t('friends.deleted')); loadFriends();
  } catch(e) { toast(t('err.operationFail')); }
}
async function loadRequests() {
  if (!authToken && !clientId) return;
  // AI 使用权授权：待我审批的申请（加好友默认无授权，需主人同意）
  try {
    const gd = await grantApi('/api/agent-grants/inbox');
    agentGrantRequests = (gd && gd.items) || [];
  } catch (_ge) { agentGrantRequests = []; }
  try {
    const ed = await grantApi('/api/agent-grants/expiring?withinHours=24');
    agentGrantExpiring = { asOwner: (ed && ed.asOwner) || [], asGrantee: (ed && ed.asGrantee) || [] };
  } catch (_ee) { agentGrantExpiring = { asOwner: [], asGrantee: [] }; }
  try {
    let d;
    if (authToken) {
      try { d = await platformApi('/api/lan/friend-requests?userId=' + encodeURIComponent(lanMeId || clientId), 'GET'); } catch (_pe) { d = null; }
      // v2.0.11: platformApi 失败。01/token无效/空响应）时回退到本。API
      // 修复：回退查询必须。lanMeId（本机真。DB 用户 ID），clientId 。friendships.to_user_id 不匹配会导致收不到请。
      if (!d || d.ok === false) {
        // 平台失败只回退本地接口，不清 token
        d = await api('/api/friends/requests?userId=' + encodeURIComponent(lanMeId || clientId));
      }
    } else {
      d = await api('/api/friends/requests?userId=' + encodeURIComponent(lanMeId || clientId));
    }
    incomingRequests = d.incoming||[];
    outgoingRequests = d.outgoing||[];
    // v2.1.7: 红点只数待处理申请(pending)，历史 accepted/denied 不再顶数字
    requestNotifyCount = (d.pendingIncoming || incomingRequests.filter(function(r){ return r.status === 'pending'; })).length;
    requestNotifyCount += agentGrantRequests.length;
    updateBadge();
    renderRequests();
    if (window.LxFriends) LxFriends.syncFromState();
  } catch(e){ console.warn('[loadRequests] failed', e); }
}
function renderRequests() {
  // 收到的申。
  const inEl = document.getElementById('incomingRequests');
  if (!inEl) return;
  // v2.1.7: 「收到的好友申请」只展示 pending，历史记录不在这里重复出现
  const _expAll = (agentGrantExpiring.asOwner || []).concat(agentGrantExpiring.asGrantee || []);
  const expBanner = _expAll.length ? ('<div style="margin:6px 8px 10px;padding:9px 11px;border-radius:10px;border:1px solid rgba(245,158,11,.35);background:rgba(245,158,11,.08);font-size:11.5px;line-height:1.7;color:#fbbf24">'
    + '⏳ <b>' + _expAll.length + '</b> 条授权 24 小时内到期'
    + _expAll.slice(0, 3).map(function(x){ return '<div style="display:flex;gap:8px;align-items:center;margin-top:5px"><span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#e8eaf6">' + esc(x.agent_name || x.agent_id) + (x.role === 'owner' ? ' → ' + esc(x.grantee_name || x.grantee_id) : ' ← 主人 ' + esc(x.owner_name || x.owner_id)) + '</span><span style="color:#fbbf24;font-weight:700">' + (x.hoursLeft || 0) + 'h</span><span onclick="renewGrant(\'' + esc(x.id) + '\',168)" style="cursor:pointer;color:#7dd3fc;text-decoration:underline">续 7 天</span></div>'; }).join('')
    + '</div>') : '';
  const _gselCount = Object.keys(agentGrantSel).filter(function(k){ return agentGrantSel[k]; }).length;
  const grantToolbar = agentGrantRequests.length ? ('<div style="display:flex;gap:6px;align-items:center;padding:6px 10px;flex-wrap:wrap">'
    + '<button class="btn-sm" onclick="selAllGrants(true)">全选</button>'
    + '<button class="btn-sm" onclick="selAllGrants(false)">清空</button>'
    + '<span style="flex:1;font-size:11px;color:var(--text3)">已选 ' + _gselCount + ' 条</span>'
    + '<button class="btn-sm btn-accept" onclick="batchDecideGrants(\'accept\')"' + (_gselCount ? '' : ' disabled') + '>批量同意</button>'
    + '<button class="btn-sm btn-reject" onclick="batchDecideGrants(\'reject\')"' + (_gselCount ? '' : ' disabled') + '>批量拒绝</button>'
    + '</div>') : '';
  const grantCardsHtml = expBanner + grantToolbar + agentGrantRequests.map(function(g){
    var agentName = g.agent_name || g.agent_id;
    var who = g.grantee_name || g.grantee_id;
    var scopeTxt = g.scope === 'group' ? ('群「' + (g.chat_name || g.chat_id || '') + '」') : (g.scope === 'friend' ? '仅私聊' : '单次任务');
    var ttlTxt = g.expires_at ? ('至 ' + new Date(Number(g.expires_at)).toLocaleString()) : '长期（可随时撤销）';
    return '<div class="request-item" style="display:flex;align-items:flex-start;gap:10px;padding:10px;border-left:3px solid #6c5ce7">' +
      '<input type="checkbox" class="grant-sel" data-gid="' + g.id + '"' + (agentGrantSel[g.id] ? ' checked' : '') + ' onchange="toggleGrantSel(this)" style="margin-top:9px;accent-color:#6c5ce7">' +
      '<div style="width:36px;height:36px;border-radius:10px;background:linear-gradient(135deg,#8b5cf6,#ec4899);display:flex;align-items:center;justify-content:center;font-size:16px;color:#fff;flex-shrink:0">🤖</div>' +
      '<div style="flex:1;min-width:0">' +
        '<div style="font-size:13px;color:var(--text);font-weight:600">' + esc(who) + ' 想用你的 AI</div>' +
        '<div style="font-size:11px;color:var(--text3);margin-top:3px;line-height:1.6">' +
          '对象：<b style="color:var(--text)">' + esc(agentName) + '</b><br>' +
          '范围：' + esc(scopeTxt) + ' · 有效期：' + esc(ttlTxt) +
          (g.note ? '<br>附言：' + esc(g.note) : '') +
        '</div>' +
      '</div>' +
      '<div style="display:flex;flex-direction:column;gap:4px;flex-shrink:0">' +
        '<button class="btn-sm btn-accept" onclick="decideAgentGrant(\'' + g.id + '\',\'accept\')">同意</button>' +
        '<button class="btn-sm btn-reject" onclick="decideAgentGrant(\'' + g.id + '\',\'reject\')">拒绝</button>' +
      '</div></div>';
  }).join('');
  const pendingIn = incomingRequests.filter(function(r){ return r.status === 'pending'; });
  if (!pendingIn.length) {
    inEl.innerHTML = grantCardsHtml + (grantCardsHtml ? '' : '<div style="padding:20px;text-align:center;color:var(--text3);font-size:12px">'+t('friends.noNewRequests')+'</div>');
  } else {
    inEl.innerHTML = grantCardsHtml + pendingIn.map(r => {
      const name = r.fromName || (t('profile.defaultUser')+r.fromUserId);
      const initial = name[0].toUpperCase();
      const avatar = '<div style="width:36px;height:36px;border-radius:50%;background:linear-gradient(135deg,#f59e0b,#ef4444);display:flex;align-items:center;justify-content:center;font-size:16px;color:#fff;flex-shrink:0">'+esc(initial)+'</div>';
      return '<div class="request-item" style="display:flex;align-items:center;gap:10px;padding:10px">' +
        avatar +
        '<div style="flex:1;min-width:0"><div style="font-size:13px;color:var(--text);font-weight:600">'+esc(name)+'</div>' +
        (r.message?'<div style="font-size:11px;color:var(--text3);margin-top:2px">'+t('friends.messageLabel')+esc(r.message)+'</div>':'') +
        '<div style="font-size:10px;color:var(--text3);margin-top:2px">'+new Date(r.createdAt).toLocaleString()+'</div></div>' +
        '<div style="display:flex;gap:4px;flex-shrink:0">' +
          '<button class="btn-sm btn-accept" onclick="respondReq(\''+r.id+'\',\'accept\')">'+t('friends.accept')+'</button>' +
          '<button class="btn-sm btn-reject" onclick="respondReq(\''+r.id+'\',\'reject\')">'+t('friends.reject')+'</button>' +
        '</div></div>';
    }).join('');
  }
  // 发出的申。
  const outEl = document.getElementById('outgoingRequests');
  if (!outEl) return;
  if (!outgoingRequests.length) {
    outEl.innerHTML = '<div style="padding:20px;text-align:center;color:var(--text3);font-size:12px">'+t('friends.noSentRequests')+'</div>';
  } else {
    outEl.innerHTML = outgoingRequests.map(r => {
      const name = r.toName || (t('profile.defaultUser')+r.toUserId);
      const initial = name[0].toUpperCase();
      const statusLabel = r.status === 'pending' ? '<span style="color:#f59e0b;font-size:11px">'+t('friends.statusPending')+'</span>' :
        r.status === 'accepted' ? '<span style="color:#4ade80;font-size:11px">'+t('friends.statusAccepted')+'</span>' :
        '<span style="color:#ef4444;font-size:11px">'+t('friends.statusRejected')+'</span>';
      const avatar = '<div style="width:36px;height:36px;border-radius:50%;background:var(--bg3);display:flex;align-items:center;justify-content:center;font-size:16px;flex-shrink:0">'+esc(initial)+'</div>';
      return '<div class="request-item" style="display:flex;align-items:center;gap:10px;padding:10px">' +
        avatar +
        '<div style="flex:1;min-width:0"><div style="font-size:13px;color:var(--text)">'+esc(name)+'</div>' +
        '<div style="font-size:10px;color:var(--text3);margin-top:2px">'+new Date(r.createdAt).toLocaleString()+'</div></div>' +
        '<div style="display:flex;align-items:center;gap:6px">' + statusLabel +
        (r.status === 'pending' ? ' <button class="btn-sm" style="background:var(--bg3);color:var(--text3);padding:4px 8px;font-size:11px" onclick="withdrawRequest(\''+r.id+'\')">'+t('friends.withdraw')+'</button>' : '') +
        '</div></div>';
    }).join('');
  }
}
async function respondReq(rid, action) {
  try {
    let d;
    const _rrBody = { requestId: rid, action, userId: lanMeId || clientId };
    if (authToken) {
      try { d = await platformApi('/api/lan/friend-respond', 'POST', _rrBody); } catch (_pe) { d = null; }
    }
    // 2026-12-30 FIX: 先回退本地 lan 路由（请求存在 lanSocial），再回退 DB 路由；错误用 _errMsg 提取
    if (!d || d.ok === false) {
      try { d = await api('/api/lan/friend-respond', 'POST', _rrBody); } catch (_le) { d = null; }
    }
    if (!d || (d.ok === false && d.status !== 'accepted')) {
      d = await api('/api/friends/respond', 'POST', { requestId: rid, action });
    }
    // 已 accepted（重复点击/对方已同意）按成功处理，刷新列表
    if (d && d.status === 'accepted') { toast(t('friends.accepted')); loadFriends(); loadRequests(); return; }
    if (!d || d.ok === false || d.error) { toast(_errMsg(d, t('err.operationFail'))); loadRequests(); return; }
    toast(action==='accept'?t('friends.accepted'):t('friends.rejected'));
    loadFriends(); loadRequests();
  } catch(e) { toast(t('err.operationFail')); }
}
async function withdrawRequest(rid) {
  const _wdOk = window.LxFriends ? await LxFriends.confirm({ message: t('friends.confirmWithdraw'), okText: t('friends.withdraw'), danger: true }) : confirm(t('friends.confirmWithdraw')); if (!_wdOk) return;
  try {
    // F2 修复：本地模式也真正调撤回 API；平台无此路由时回退本地 /api/friends/request/:id
    let d;
    if (authToken) {
      try { d = await platformApi('/api/lan/friend-request/' + rid, 'DELETE'); } catch (_pe) { d = null; }
      if (!d || d.ok === false) { d = await api('/api/friends/request/' + rid, 'DELETE'); }
    } else {
      d = await api('/api/friends/request/' + rid, 'DELETE');
    }
    if (d && d.error) { toast(_errMsg(d, t('err.operationFail'))); return; }
    toast(t('friends.withdrawn')); loadRequests();
  } catch(e) { toast(t('err.operationFail')); }
}

// ── Create Group ──
function showCreateGroup() {
  // 弹窗让用户输入群聊名称，建群后自动弹出多选勾选面板（不再手输序号。
  const name = prompt(t('social.teamNamePh'));
  if (!name) return;
  const chatId = 'team-' + Date.now().toString(36);
  api('/api/chats', 'POST', { id: chatId, type: 'group', name }).then(async () => {
    // 解析真实登录用户 ID（平台数。ID）；clientId（u-xxx）与 JWT sub 不匹配会导致 participant 写入。403 拒绝
    if (!lanMeId && authToken) {
      try { const d = await platformApi('/api/user/me', 'GET'); if (d && d.ok && d.user) lanMeId = d.user.id || d.user.sub || null; } catch(_e) {}
    }
    // 把创建者加。owner —。失败自动降级重试 + 回读验证（修。建群后侧边栏看不到群"。
    try {
      var tryOwner = function(uid) { return api('/api/participants', 'POST', {
        id: 'p-' + chatId + '-creator',
        chatId: chatId,
        userId: uid,
        role: 'owner'
      }).then(function(){ return true; }).catch(function(){ return false; }); };
      var ownerOk = await tryOwner(lanMyId());
      if (!ownerOk && lanMeId && String(lanMeId) !== String(clientId)) ownerOk = await tryOwner(clientId);
      if (!ownerOk && authToken) {
        try { var d2 = await platformApi('/api/user/me', 'GET'); if (d2 && d2.ok && d2.user) { lanMeId = d2.user.id || d2.user.sub || null; if (lanMeId && String(lanMeId) !== String(lanMyId())) ownerOk = await tryOwner(lanMeId); } } catch(_e) {}
      }
      if (!ownerOk) {
        try { var pd2 = await api('/api/chats/' + encodeURIComponent(chatId) + '/participants'); ownerOk = (pd2.participants || []).some(function(p){ return p.user_id === lanMyId() && p.role === 'owner'; }); } catch(_e) {}
      }
      if (!ownerOk) toast('⚠️ 群已创建，但创建者入群写入失败，刷新后可能不显示（请检查登录身份）');
    } catch(_e) { toast('⚠️ 群已创建，但创建者入群写入异常'); }
    // FIX-20261231-COLLAB-MODE-NO-REFRESH: 原来是「loadChatList() 不等结果 + 马上 switchChat()」，
    //   myChats 里还没有这个群 → switchChat 里 chatInfo 为 undefined → type 判不成 'group'
    //   → 协作模式下拉框保持 display:none，必须刷新浏览器才出现。这里改成 await + 乐观注入。
    try { await loadChatList(); } catch (_e) {}
    if (!myChats.some(function (c) { return c.id === chatId; })) {
      myChats.unshift({ id: chatId, type: 'group', name: name, created_at: Date.now(), last_message_at: Date.now() });
      renderChatList();
    }
    switchChat(chatId);
    // 建群后自动弹出多选勾选面板：直接勾选要加入。AI/好友，批量添。
    showAgentPicker(chatId);
  }).catch(()=>toast(t('err.createFail')));
}

// ── Agent 多选勾选面板（建群/加人共用；勾选式，不手输编号。──
var _pickerChatId = null;
function showAgentPicker(chatId) {
  _pickerChatId = chatId || currentChat;
  var old = document.getElementById('agentPickerWrap');
  if (old) old.remove();
  var wrap = document.createElement('div');
  wrap.id = 'agentPickerWrap';
  wrap.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.6);z-index:9999;display:flex;align-items:center;justify-content:center';
  wrap.innerHTML = '<div style="background:#1e1f26;border:1px solid #333;border-radius:10px;width:480px;max-width:92vw;max-height:80vh;display:flex;flex-direction:column">' +
    '<div style="padding:12px 16px;border-bottom:1px solid #333;font-size:14px;font-weight:600">🤖 选择要加入本会话的 AI（勾选，可多选）</div>' +
    '<div id="agentPickerList" style="flex:1;overflow-y:auto;padding:6px 0;min-height:120px"></div>' +
    '<div style="padding:10px 16px;border-top:1px solid #333;display:flex;align-items:center;gap:8px;flex-wrap:wrap">' +
    '<button class="btn-sm" onclick="agentPickerAll(true)">全选</button>' +
    '<button class="btn-sm" onclick="agentPickerAll(false)">' + t('common.clear') + '</button>' +
    '<span id="agentPickerCount" style="flex:1;font-size:12px;color:#999"></span>' +
    '<button class="btn-sm btn-accept" onclick="agentPickerAdd()">确定添加</button>' +
    '<button class="btn-sm" onclick="hideAgentPicker()">' + t('common.cancel') + '</button>' +
    '</div></div>';
  wrap.addEventListener('click', function(e) { if (e.target === wrap) hideAgentPicker(); });
  document.body.appendChild(wrap);
  loadAgentPickerList();
}
function hideAgentPicker() { var w = document.getElementById('agentPickerWrap'); if (w) w.remove(); _pickerChatId = null; }
async function loadAgentPickerList() {
  var c = document.getElementById('agentPickerList');
  if (!c) return;
  c.innerHTML = '<div style="padding:10px;color:#888;font-size:12px">' + t('common.loading') + '</div>';
  try {
    // FIX-20261231-AVAILABLE-MEMBERS: 候选来源从「我的 AI」(/api/agents) 换成 /available-members，
    //   后端按 我的 AI(my-ai) / 好友(friend) / 好友的 AI(agent) 三类返回，并带 granted/grantStatus。
    //   好友走 userId，AI 走 agentId（由 data-kind 区分），未授权的 AI 置灰不可选。
    var d = await api('/api/chats/' + encodeURIComponent(_pickerChatId) + '/available-members');
    var list = (d && d.members) || [];
    if (!list.length) { c.innerHTML = '<div style="padding:10px;color:#888;font-size:12px">' + t('members.noneAvailable') + '</div>'; return; }
    var groups = [
      { key: 'my-ai', title: '🤖 我的 AI' },
      { key: 'friend', title: '👤 好友' },
      { key: 'agent', title: '🤖 好友的 AI' }
    ];
    var html = '';
    groups.forEach(function (g) {
      var items = list.filter(function (m) { return (m.type || 'agent') === g.key; });
      if (!items.length) return;
      html += '<div style="padding:6px 16px;font-size:11px;color:#888;background:#191a20">' + g.title + '（' + items.length + '）</div>';
      html += items.map(function (m) {
        var kind = g.key === 'friend' ? 'user' : 'agent';
        // 好友的 AI 未授权（或授权待同意）→ 置灰不可选
        var locked = g.key === 'agent' && m.granted === false;
        var tag = '';
        if (g.key === 'agent') {
          if (locked) {
            tag = '<span style="font-size:10px;color:#f59e0b;background:rgba(245,158,11,0.12);padding:1px 6px;border-radius:8px;flex-shrink:0" title="' + esc(m.grantReason || '未授权给你') + '">' + (m.grantStatus === 'pending' ? '待同意' : '未授权') + '</span>';
          } else {
            tag = '<span style="font-size:10px;color:#34d399;background:rgba(52,211,153,0.12);padding:1px 6px;border-radius:8px;flex-shrink:0">已授权</span>';
          }
        }
        var sub = m.ownerName ? '<span style="font-size:10px;color:#666">（' + esc(m.ownerName) + '）</span>' : '';
        return '<label style="display:flex;align-items:center;gap:8px;padding:8px 16px;border-bottom:1px solid #222;' + (locked ? 'opacity:0.45;cursor:not-allowed' : 'cursor:pointer') + '">' +
          '<input type="checkbox" class="agentPickerCb" value="' + esc(m.id) + '" data-kind="' + kind + '"' + (locked ? ' disabled' : '') + '>' +
          '<span style="font-size:13px;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(m.displayName || m.id) + sub + '</span>' +
          tag +
          '</label>';
      }).join('');
    });
    c.innerHTML = html || '<div style="padding:10px;color:#888;font-size:12px">' + t('members.noneAvailable') + '</div>';
    agentPickerRefreshCount();
  } catch (e) {
    c.innerHTML = '<div style="padding:10px;color:#f66;font-size:12px">' + t('err.loadFail') + '：' + esc((e && e.message) || '') + '</div>';
  }
}

function agentPickerAll(on) { document.querySelectorAll('.agentPickerCb').forEach(function(cb){ if (!cb.disabled) cb.checked = on; }); agentPickerRefreshCount(); }
function agentPickerRefreshCount() {
  var n = document.querySelectorAll('.agentPickerCb:checked:not(:disabled)').length;
  var el = document.getElementById('agentPickerCount');
  if (el) el.textContent = '已选 ' + n + ' 人';
}
async function agentPickerAdd() {
  var picked = [];
  document.querySelectorAll('.agentPickerCb:checked:not(:disabled)').forEach(function (cb) {
    picked.push({ id: cb.value, kind: cb.getAttribute('data-kind') || 'agent' });
  });
  if (!picked.length) { toast('请先勾选要加入的成员'); return; }
  var chatId = _pickerChatId;
  var added = 0, fails = [], lastErr = '';
  // FIX-20261231-GRANT-MSG: 403 的 body 里 code=AGENT_NOT_GRANTED 要翻译成「该 AI 未授权给你」，
  //   原来一律「添加失败：…」会让人以为是建群/拉人权限问题；另外记录每个失败项，别再笼统 toast。
  var _errText = function (r) {
    if (!r) return '';
    if (typeof r.error === 'string' && r.error) return r.error;
    if (r.error && typeof r.error === 'object') return r.error.message || r.error.code || '';
    return r.message || '';
  };
  for (var i = 0; i < picked.length; i++) {
    // FIX-20261231-PICKER-KIND: 原来写死 { agentId }，好友（userId）根本加不进去；
    //   且 catch(e){} 静默吞错 + 无论成败都 toast「已添加N人」，用户只看到「都在转圈/没反应」。
    var body = { id: 'p-' + chatId + '-' + picked[i].id, chatId: chatId, role: 'member' };
    var isUser = picked[i].kind === 'user';
    if (isUser) body.userId = picked[i].id; else body.agentId = picked[i].id;
    var label = (isUser ? '好友 ' : 'AI ') + picked[i].id;
    try {
      var r = await api('/api/participants', 'POST', body);
      if (r && r.ok === false) {
        var msg = _errText(r);
        if (r.code === 'AGENT_NOT_GRANTED') {
          msg = '该 AI 未授权给你使用，请让 AI 所有者先授权给你' + (msg ? '（' + msg + '）' : '');
        } else if (String(r.code || '') === 'HTTP_403' && !msg) {
          msg = '没有权限添加该成员（群聊里只有群主能拉人）';
        }
        lastErr = msg || lastErr || '添加失败';
        fails.push(label + '：' + (msg || '添加失败'));
      } else { added++; }
    } catch (e) {
      var em = (e && e.message) ? e.message : '添加失败';
      lastErr = em; fails.push(label + '：' + em);
    }
  }
  if (added > 0 && fails.length === 0) {
    toast(t('social.teamCreated', { n: added }));
  } else if (added > 0) {
    toast('✅ 已添加 ' + added + ' 位；' + fails.length + ' 位失败 — ' + fails[0] + (fails.length > 1 ? ' 等 ' + fails.length + ' 项' : ''));
  } else {
    toast('⚠️ 添加失败：' + (fails[0] || lastErr || '无权限，或对方 AI 未授权给你') + (fails.length > 1 ? ' 等 ' + fails.length + ' 项' : ''));
  }
  hideAgentPicker();
  if (currentChat === chatId) renderMembers();
}

// ── Members Panel ──
// 缓存模型列表，避免每次渲染成员都请求
var _cachedModels = null;
async function _getModelList() {
  if (_cachedModels) return _cachedModels;
  try {
    const d = await api('/api/providers');
    let models = d.models || [];
    if (models.length === 0 && d.providers) {
      models = d.providers.flatMap(p => (p.models||[]).map(m => ({id:m.id||m.name||m, provider:p.id, providerName:p.name})));
    }
    _cachedModels = models;
    return models;
  } catch(e) { return []; }
}
function showMembersPanel() { renderMembers(); document.getElementById('membersOverlay').classList.add('open'); document.getElementById('membersPanel').classList.add('open'); }
function hideMembersPanel() { document.getElementById('membersOverlay').classList.remove('open'); document.getElementById('membersPanel').classList.remove('open'); }
async function renderMembers() {
  const c = document.getElementById('membersList');
  if (!currentChat) { c.innerHTML='<div style="padding:10px;color:#555">'+t('chat.selectChat')+'</div>'; return; }
  try {
    const d = await api('/api/chats/'+encodeURIComponent(currentChat)+'/participants');
    const members = d.participants||[];
    // 获取模型列表用于 AI 成员的模型下。
    const models = await _getModelList();
    // 获取所。agent 信息（含 model 字段。
    let agentMap = {};
    try {
      const ad = await api('/api/agents');
      for (const a of (ad.agents||[])) agentMap[a.id] = a;
    } catch(e) {}
    c.innerHTML = members.map(m => {
      const agentInfo = agentMap[m.agent_id] || {};
      const name = agentInfo.displayName || m.display_name || m.user_id || m.agent_id || '?';
      const icon = m.agent_id ? '🤖' : '👤';
      // AI 成员渲染模型选择下拉。
      if (m.agent_id) {
        const currentModel = agentInfo.model || '';
        const modelOpts = models.map(md => {
          const label = (md.providerName||md.provider||'') + ' / ' + md.id;
          const sel = (md.id === currentModel) ? ' selected' : '';
          return '<option value="'+esc(md.id)+'"'+sel+'>'+esc(label)+'</option>';
        }).join('');
        return '<div style="padding:8px 14px;border-bottom:1px solid #222">'
          + '<div style="display:flex;justify-content:space-between;align-items:center">'
          + '<span>' + icon + ' ' + esc(name) + '</span>'
          + '<button class="btn-sm" style="color:var(--red);border-color:var(--red);font-size:10px;padding:2px 6px" onclick="removeMember(\''+esc(m.agent_id)+'\',true)">'+t('common.remove')+'</button>'
          + '</div>'
          + '<select onchange="setAgentModel(\''+esc(m.agent_id)+'\',this.value)" style="width:100%;margin-top:4px;background:var(--bg);border:1px solid var(--border);color:var(--text);padding:3px 6px;border-radius:4px;font-size:11px">'
          + '<option value="">'+t('settings.defaultModel')+'</option>'
          + modelOpts
          + '</select>'
          + '</div>';
      }
      // 普通用户成。
      return '<div style="padding:8px 14px;border-bottom:1px solid #222;display:flex;justify-content:space-between;align-items:center">'
        + '<span>' + icon + ' ' + esc(name) + '</span>'
        + '<button class="btn-sm" style="color:var(--red);border-color:var(--red);font-size:10px;padding:2px 6px" onclick="removeMember(\''+esc(m.user_id||'')+'\',false)">'+t('common.remove')+'</button>'
        + '</div>';
    }).join('');
  } catch(e) { c.innerHTML='<div style="padding:10px;color:#555">'+t('err.loadFail')+'</div>'; }
}
async function setAgentModel(agentId, model) {
  try {
    await api('/api/agents/'+encodeURIComponent(agentId), 'PATCH', { model: model, modelSource: 'manual' });
    toast('⚠' + t('chat.modelSet', { model: model || t('settings.defaultModel') }));
  } catch(e) { toast('⚠' + t('err.setFail')); }
}
async function removeMember(mid, isAgent) {
  if (!currentChat || !mid) return;
  if (!confirm(isAgent ? '确定把这个 AI 移出当前群？' : '确定把这个成员移出当前群？')) return;
  try {
    const body = isAgent ? { agentId: mid, chatId: currentChat } : { userId: mid, chatId: currentChat };
    const removed = await api('/api/participants', 'DELETE', body);
    if (removed && removed.ok === false) throw new Error('remove failed');
    renderMembers();
    toast(t('toast.removed'));
  } catch (e) { toast(t('err.removeFail')); }
}
async function decideAgentGrant(grantId, action) {
  try {
    var r = await grantApi('/api/agent-grants/' + encodeURIComponent(grantId), 'PATCH', { action: action });
    if (r && (r.ok || r.status)) {
      toast(action === 'accept' ? '已同意，对方现在可以使用' : '已拒绝');
      agentGrantRequests = (agentGrantRequests || []).filter(function (g) { return g.id !== grantId; });
      loadRequests();
    } else { toast((r && r.error) || '操作失败'); }
  } catch (e) { toast('操作失败：' + (e && e.message ? e.message : '网络错误')); }
}

// ── v1.2：授权多选批量审批 / 续期 / 到期提醒 ──
function toggleGrantSel(cb) {
  agentGrantSel[cb.getAttribute('data-gid')] = cb.checked;
  renderRequests();
}
function selAllGrants(on) {
  agentGrantRequests.forEach(function (g) { agentGrantSel[g.id] = on; });
  renderRequests();
}
async function batchDecideGrants(action) {
  var ids = Object.keys(agentGrantSel).filter(function (k) { return agentGrantSel[k]; });
  if (!ids.length) { toast('请先勾选申请'); return; }
  try {
    var r = await grantApi('/api/agent-grants/batch-decide', 'PATCH', { action: action, ids: ids });
    if (r && r.ok) {
      toast((action === 'accept' ? '已同意 ' : '已拒绝 ') + (r.done || []).length + ' 条');
      agentGrantSel = {}; loadRequests();
    } else { toast((r && r.error) || '操作失败'); }
  } catch (e) { toast('操作失败：' + (e && e.message ? e.message : '网络错误')); }
}
async function renewGrant(grantId, ttlHours) {
  try {
    var r = await grantApi('/api/agent-grants/' + encodeURIComponent(grantId) + '/renew', 'POST', { ttlHours: ttlHours || 168 });
    if (r && r.ok) { toast('已续期 ' + Math.round((ttlHours || 168) / 24) + ' 天'); loadRequests(); }
    else { toast((r && r.error) || '续期失败'); }
  } catch (e) { toast('续期失败：' + (e && e.message ? e.message : '网络错误')); }
}
async function renameAgent(btn) {
  const id = btn.getAttribute('data-id');
  if (!id) return;
  let oldName = '';
  try {
    const d = await api('/api/agents');
    (d.agents || []).forEach(a => { if (String(a.id) === id) oldName = a.displayName || ''; });
  } catch(e) {}
  const name = prompt('给这个智能体起个新名字：', oldName || '');
  if (!name || !name.trim()) return;
  try {
    const r = await api('/api/agents/' + encodeURIComponent(id), 'PATCH', { displayName: name.trim() });
    if (r && r.ok) {
      toast('✅ 已改名：' + name.trim());
      _agentInfoMap = null;
      _ensureAgentInfoMap();
      renderMembers();
    } else { toast('改名失败'); }
  } catch(e) { toast('改名失败'); }
}

function showAgentMgmt(){var ov=document.getElementById('agentMgmtOverlay'),pn=document.getElementById('agentMgmtPanel');if(!ov||!pn){toast('⚠ Agent 管理面板缺失');return;}ov.classList.add('open');pn.classList.add('open');loadAgentMgmt();}
function hideAgentMgmt(){document.getElementById('agentMgmtOverlay').classList.remove('open');document.getElementById('agentMgmtPanel').classList.remove('open');}
// ── 新建 AI 智能体（单灵犀多智能体协作：多建几个不同模型的 AI 才能辩论/圆桌/投票）──
async function createAgentUI() {
  // FIX-AGENT-MODEL: 建智能体支持自选模型。原来只有两个 prompt()，所有 AI 员工
  // 都用同一个默认模型，群里多智能体等于「同一个脑子戴不同帽子」。现在改成
  // 弹窗：名字 + 人设 + 模型下拉（模型来自 /api/providers）。
  var models = [];
  try {
    var d = await api('/api/providers');
    var ms = d.models || [];
    if (ms.length === 0 && d.providers) {
      ms = d.providers.flatMap(function (p) {
        return (p.models || []).map(function (m) {
          return { id: m.id || m.name || m, provider: p.id, providerName: p.name };
        });
      });
    }
    models = ms;
  } catch (e) {}

  var opts = models.map(function (m) {
    var mid = m.id || m;
    var label = (m.providerName || m.provider || '') + ' / ' + mid;
    return '<option value="' + esc(mid) + '">' + esc(label) + '</option>';
  }).join('');
  if (!opts) opts = '<option value="">（使用默认模型）</option>';

  var wrap = document.createElement('div');
  wrap.id = 'agentCreateOverlay';
  wrap.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.55);z-index:10050;display:flex;align-items:center;justify-content:center';
  wrap.onclick = function (e) { if (e.target === wrap) closeAgentCreateUI(); };
  wrap.innerHTML = ''
    + '<div style="width:min(440px,92vw);background:var(--bg2);border:1px solid var(--border);border-radius:12px;padding:18px;box-shadow:0 12px 40px rgba(0,0,0,0.4)">'
    +   '<div style="font-size:15px;font-weight:600;margin-bottom:14px">新建 AI 员工</div>'
    +   '<div style="font-size:11px;color:var(--text3);margin-bottom:4px">名字（例如：批判者 / 设计师 / 代码审查）</div>'
    +   '<input id="agentCreateName" placeholder="给 AI 起个名字" style="width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid var(--border);border-radius:8px;background:var(--bg);color:var(--text);font-size:13px;outline:none" />'
    +   '<div style="font-size:11px;color:var(--text3);margin:12px 0 4px">人设 / 专长（可留空）</div>'
    +   '<textarea id="agentCreatePersona" rows="3" placeholder="例如：你是一个毒舌但专业的代码审查员，只挑真问题，不客套。" style="width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid var(--border);border-radius:8px;background:var(--bg);color:var(--text);font-size:13px;resize:vertical;outline:none;font-family:inherit"></textarea>'
    +   '<div style="font-size:11px;color:var(--text3);margin:12px 0 4px">使用哪个模型</div>'
    +   '<select id="agentCreateModel" style="width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid var(--border);border-radius:8px;background:var(--bg);color:var(--text);font-size:13px;outline:none">'
    +     opts
    +   '</select>'
    +   '<div style="font-size:10px;color:var(--text3);margin-top:6px">不同模型各有脾气：有的擅长推理，有的嘴快，有的爱抬杠 —— 组合起来才像真团队。</div>'
    +   '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:18px">'
    +     '<button class="btn-sm" onclick="closeAgentCreateUI()">取消</button>'
    +     '<button class="btn-sm" style="background:var(--accent);color:#fff;border:none" onclick="submitAgentCreate()">创建</button>'
    +   '</div>'
    + '</div>';
  document.body.appendChild(wrap);
  setTimeout(function () {
    var el = document.getElementById('agentCreateName');
    if (el) el.focus();
  }, 30);
}

function closeAgentCreateUI() {
  var el = document.getElementById('agentCreateOverlay');
  if (el && el.parentNode) el.parentNode.removeChild(el);
}

async function submitAgentCreate() {
  var nameEl = document.getElementById('agentCreateName');
  var personaEl = document.getElementById('agentCreatePersona');
  var modelEl = document.getElementById('agentCreateModel');
  var name = ((nameEl && nameEl.value) || '').trim();
  if (!name) { toast('⚠ 名字不能为空'); return; }
  if (!lanMeId && authToken) {
    try { var d = await platformApi('/api/user/me', 'GET'); if (d && d.ok && d.user) lanMeId = d.user.id || d.user.sub || null; } catch (e) {}
  }
  var uid = (authToken && lanMeId) ? String(lanMeId) : 'admin';
  var personality = ((personaEl && personaEl.value) || '').trim();
  var model = ((modelEl && modelEl.value) || '').trim();
  var body = { userId: uid, displayName: name, personality: personality, autonomy: 'semi' };
  if (model) body.model = model;
  try {
    var r = await api('/api/agents/register', 'POST', body);
    /* FIX-20261231-AGENT-CREATE-FORBIDDEN-FE: 服务端若因身份口径不一致回「无权为他人创建」，
       去掉 userId 重试一次 —— 服务端会默认落到调用者自己的身份（已同步修服务端口径） */
    if (r && r.ok !== true && /无权为他人创建/.test(JSON.stringify(r.error || ''))) {
      try {
        var _body2 = Object.assign({}, body); delete _body2.userId;
        var _r2 = await api('/api/agents/register', 'POST', _body2);
        if (_r2 && _r2.ok) r = _r2;
      } catch (_e2) {}
    }
    if (r && r.ok) {
      toast('✅ 已创建 AI：' + name + (model ? '（' + model + '）' : ''));
      _agentInfoMap = null;
      loadAgentMgmt();
      /* membersPanel-refresh-after-create: 群成员面板开着时，新建 AI 后立刻刷新列表 */
      try { var _mp = document.getElementById('membersPanel'); if (_mp && _mp.classList.contains('open')) renderMembers(); } catch (_e) {}
      closeAgentCreateUI();
    } else {
      toast('⚠' + ((r && r.error) || '创建失败'));
    }
  } catch (e) { toast('⚠' + (e && e.message ? e.message : '创建失败')); }
}

async function loadAgentMgmt(){const c=document.getElementById('agentMgmtList');c.innerHTML='<div style="padding:10px;color:var(--text3)">'+t('common.loading')+'</div>';try{const d=await api('/api/agents');const agents=d.agents||[];var nameCount={};for(var a of agents){nameCount[a.displayName]=(nameCount[a.displayName]||0)+1;}var dupNames=Object.keys(nameCount).filter(function(n){return nameCount[n]>1;});var html='<div style="font-size:11px;color:var(--text3);margin-bottom:6px">'+t('agentMgmt.total',{n:agents.length});if(dupNames.length)html+=' | <span style="color:var(--red)">'+t('agentMgmt.dups',{n:dupNames.length})+'</span>';html+='</div>';html+=agents.map(function(a){var isDup=nameCount[a.displayName]>1;var badge=isDup?' <span style="color:var(--red);font-size:10px">['+t('agentMgmt.dupTag')+']</span>':'';return '<div style="padding:8px 10px;border-bottom:1px solid var(--border);display:flex;justify-content:space-between;align-items:center"><div style="flex:1;min-width:0"><div style="font-size:12px">'+esc(a.displayName)+badge+'</div><div style="font-size:10px;color:var(--text3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">'+esc(a.id)+' | '+esc(a.model||'default')+'</div></div><button class="btn-sm" style="color:var(--red);border-color:var(--red);font-size:10px;padding:2px 8px;flex-shrink:0;margin-left:6px" onclick="deleteAgentMgmt(\''+esc(a.id)+'\',\''+esc(a.displayName)+'\')">'+t('common.delete')+'</button></div>';}).join('');c.innerHTML=html;}catch(e){c.innerHTML='<div style="padding:10px;color:var(--red)">'+t('err.loadFail')+'</div>';}}
async function deleteAgentMgmt(agentId,displayName){if(!confirm(t('agentMgmt.confirmDelete',{name:displayName})))return;try{await api('/api/agents/'+encodeURIComponent(agentId),'DELETE');toast(t('toast.deleted'));loadAgentMgmt();}catch(e){toast(t('err.deleteFail'));}}
async function batchDeleteDefaultAgents(){if(!confirm(t('agentMgmt.confirmBatch')))return;try{var d=await api('/api/agents');var agents=d.agents||[];var toDelete=agents.filter(function(a){return a.displayName==='AI助手';});if(!toDelete.length){toast(t('agentMgmt.noDup'));return;}var deleted=0;for(var i=0;i<toDelete.length;i++){try{await api('/api/agents/'+encodeURIComponent(toDelete[i].id),'DELETE');deleted++;}catch(e){}}toast(t('agentMgmt.batchDone',{n:deleted}));loadAgentMgmt();}catch(e){toast(t('err.loadFail'));}}

// ── Multi-AI Interact ──
var _multiAIHistory=[];
function showMultiAI(){document.getElementById('multiAIOverlay').classList.add('open');document.getElementById('multiAIPanel').classList.add('open');loadMultiAIModels();}
function hideMultiAI(){document.getElementById('multiAIOverlay').classList.remove('open');document.getElementById('multiAIPanel').classList.remove('open');}
async function loadMultiAIModels(){const c=document.getElementById('multiAIModels');c.innerHTML='<div style="padding:6px;color:var(--text3);font-size:11px">'+t('common.loading')+'</div>';try{const d=await api('/api/providers');var models=d.models||[];if(models.length===0&&d.providers){models=d.providers.flatMap(function(p){return(p.models||[]).map(function(m){return{id:m.id||m.name||m,provider:p.id,providerName:p.name};});});}c.innerHTML=models.map(function(m){var mid=esc(m.id||m);var label=esc((m.providerName||m.provider||'')+' / '+(m.id||m));return '<label style="display:flex;align-items:center;gap:6px;padding:4px 6px;cursor:pointer;font-size:12px"><input type="checkbox" value="'+mid+'" class="multiAIModelCb"><span>'+label+'</span></label>';}).join('');}catch(e){c.innerHTML='<div style="padding:6px;color:var(--red);font-size:11px">'+t('err.loadFail')+'</div>';}}
function multiAISelectAll(){document.querySelectorAll('.multiAIModelCb').forEach(function(cb){cb.checked=true;});}
function multiAIDeselectAll(){document.querySelectorAll('.multiAIModelCb').forEach(function(cb){cb.checked=false;});}
function multiAIGetSelected(){var s=[];document.querySelectorAll('.multiAIModelCb').forEach(function(cb){if(cb.checked)s.push(cb.value);});return s;}
function multiAIStreamMsg(model){var c=document.getElementById('multiAIChat');var div=document.createElement('div');div.style.cssText='margin-bottom:8px;padding:6px 8px;border-radius:6px;background:rgba(255,255,255,0.03)';div.innerHTML='<div style="font-size:11px;color:var(--accent);margin-bottom:2px">🤖 '+esc(model)+'</div><div class="multiAIStreamText" style="font-size:13px;white-space:pre-wrap"></div>';c.appendChild(div);c.scrollTop=c.scrollHeight;return div.querySelector('.multiAIStreamText');}
async function multiAISend(){var input=document.getElementById('multiAIInput');var msg=input.value.trim();if(!msg)return;var models=multiAIGetSelected();if(models.length===0){toast(t('multiAI.selectAtLeastOne'));return;}var mode=document.getElementById('multiAIMode').value;input.value='';var c=document.getElementById('multiAIChat');var udiv=document.createElement('div');udiv.style.cssText='margin-bottom:8px;padding:6px 8px;border-radius:6px';udiv.innerHTML='<div style="font-size:11px;color:var(--text);margin-bottom:2px">👤</div><div style="font-size:13px;white-space:pre-wrap">'+esc(msg)+'</div>';c.appendChild(udiv);c.scrollTop=c.scrollHeight;_multiAIHistory.push({role:'user',content:msg});input.disabled=true;var sendBtn=input.nextElementSibling;if(sendBtn)sendBtn.disabled=true;var streamEls={},modelReplies={};try{var resp=await fetch('/api/multi-ai',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({mode:mode,models:models,message:msg,history:_multiAIHistory.slice(-10)})});var reader=resp.body.getReader();var decoder=new TextDecoder();var buffer='';while(true){var result=await reader.read();if(result.done)break;buffer+=decoder.decode(result.value,{stream:true});var lines=buffer.split('\n');buffer=lines.pop();var eventType='';for(var i=0;i<lines.length;i++){var line=lines[i];if(line.startsWith('event: '))eventType=line.slice(7);else if(line.startsWith('data: ')){try{var data=JSON.parse(line.slice(6));if((eventType==='start'||eventType==='chunk')&&!streamEls[data.model]){streamEls[data.model]=multiAIStreamMsg(data.model);modelReplies[data.model]='';}if(eventType==='chunk'){modelReplies[data.model]+=data.text;streamEls[data.model].textContent=modelReplies[data.model];document.getElementById('multiAIChat').scrollTop=999999;}else if(eventType==='tool'){if(!streamEls[data.model])streamEls[data.model]=multiAIStreamMsg(data.model);var tdiv=document.createElement('div');tdiv.style.cssText='font-size:10px;color:var(--purple);margin-top:4px;padding:2px 4px;background:rgba(128,0,128,0.1);border-radius:3px';tdiv.textContent='🔧 '+data.tool+': '+(data.result||data.error||'').slice(0,100);streamEls[data.model].parentElement.appendChild(tdiv);document.getElementById('multiAIChat').scrollTop=999999;}else if(eventType==='error'){if(!streamEls[data.model])streamEls[data.model]=multiAIStreamMsg(data.model);streamEls[data.model].textContent='⚠'+(data.error||'Error');streamEls[data.model].style.color='var(--red)';}}catch(e){}}}}for(var m in modelReplies){if(modelReplies[m])_multiAIHistory.push({role:'assistant',content:'['+m+']: '+modelReplies[m]});}}catch(e){var ediv=document.createElement('div');ediv.style.cssText='margin-bottom:8px;padding:6px 8px;color:var(--red);font-size:13px';ediv.textContent='⚠'+e.message;c.appendChild(ediv);}input.disabled=false;if(sendBtn)sendBtn.disabled=false;input.focus();}

// ── Memory Panel ──
function showMemoryPanel() {
  document.getElementById('memoryOverlay').classList.add('open');
  document.getElementById('memoryPanel').classList.add('open');
  document.getElementById('memoryMeta').textContent = '';
  loadMemoryContent();
}
function closeMemoryPanel() {
  document.getElementById('memoryOverlay').classList.remove('open');
  document.getElementById('memoryPanel').classList.remove('open');
}
async function loadMemoryContent() {
  if (!currentChat) { document.getElementById('memoryContent').textContent=t('chat.selectChat'); return; }
  try {
    const d = await api('/api/chats/'+encodeURIComponent(currentChat)+'/participants');
    const agents = (d.participants||[]).filter(p=>p.agent_id);
    if (!agents.length) { document.getElementById('memoryContent').textContent=t('memory.noAI'); return; }
    const mem = await api('/api/agents/'+encodeURIComponent(agents[0].agent_id)+'/memory');
    document.getElementById('memoryContent').textContent = mem.memory || t('memory.none');
    document.getElementById('memoryMeta').textContent = agents[0].agent_id;
    _pinnedFacts = (mem.pinnedFacts && typeof mem.pinnedFacts === 'object') ? mem.pinnedFacts : {};
    renderPinnedMemory();
  } catch(e) { document.getElementById('memoryContent').textContent=t('err.loadFail'); }
}
// ── 20261222: 固定记忆（pinned_facts）—— 手动添加/删除，每轮必注、AI 不可改 ──
let _pinnedFacts = {};
function renderPinnedMemory() {
  const box = document.getElementById('pinnedMemoryList');
  if (!box) return;
  const keys = Object.keys(_pinnedFacts || {});
  if (!keys.length) { box.innerHTML = '<div style="color:var(--text3)">' + t('memory.pinnedEmpty') + '</div>'; return; }
  // 20261222 修复：原来用 onclick="deletePinnedMemory('...esc(k)...')" 拼内联 JS——
  //   esc() 会把 ' 变成 &#39;，HTML 解码后引号重新出现 → JS 字符串被提前截断（含引号的 key 直接语法错/可注入）。
  //   改用 data-key + 事件委托，key 永远只走属性值，不进 JS 代码。
  box.innerHTML = keys.map(function(k){
    return '<div style="display:flex;justify-content:space-between;align-items:center;padding:3px 0;border-bottom:1px solid var(--border)">'
      + '<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + esc(String(_pinnedFacts[k])) + '">' + esc(k) + '：' + esc(String(_pinnedFacts[k]).slice(0, 80)) + '</span>'
      + '<button class="btn-sm pinned-del-btn" data-key="' + esc(k) + '" style="color:var(--red);border-color:var(--red);font-size:10px;padding:1px 6px;flex-shrink:0;margin-left:6px">×</button>'
      + '</div>';
  }).join('');
  // 事件委托：只绑一次（换 innerHTML 不会丢）
  if (!box._pinnedDelBound) {
    box._pinnedDelBound = true;
    box.addEventListener('click', function(ev){
      const btn = ev.target && ev.target.closest ? ev.target.closest('.pinned-del-btn') : null;
      if (!btn) return;
      const key = btn.getAttribute('data-key') || '';
      if (key) deletePinnedMemory(key);
    });
  }
}
async function addPinnedMemory() {
  const k = (document.getElementById('pinnedKeyInput').value || '').trim();
  const v = (document.getElementById('pinnedValInput').value || '').trim();
  if (!k || !v) { toast(t('memory.pinnedNeedBoth')); return; }
  const agentId = document.getElementById('memoryMeta').textContent.trim();
  if (!agentId) { toast(t('chat.selectChat')); return; }
  const next = {}; for (const key of Object.keys(_pinnedFacts || {})) next[key] = _pinnedFacts[key];
  next[k] = v;
  try {
    await api('/api/agents/' + encodeURIComponent(agentId) + '/memory', 'PUT', { pinnedFacts: next });
    _pinnedFacts = next;
    document.getElementById('pinnedKeyInput').value = '';
    document.getElementById('pinnedValInput').value = '';
    renderPinnedMemory();
    toast('✅ ' + t('memory.pinnedAdded'));
  } catch (e) { toast('⚠' + e.message); }
}
async function deletePinnedMemory(key) {
  const agentId = document.getElementById('memoryMeta').textContent.trim();
  if (!agentId) return;
  const next = {}; for (const k of Object.keys(_pinnedFacts || {})) if (k !== key) next[k] = _pinnedFacts[k];
  try {
    await api('/api/agents/' + encodeURIComponent(agentId) + '/memory', 'PUT', { pinnedFacts: next });
    _pinnedFacts = next;
    renderPinnedMemory();
    toast('✅ ' + t('memory.pinnedDeleted'));
  } catch (e) { toast('⚠' + e.message); }
}
async function searchMemory() {
  const q = document.getElementById('memorySearchInput').value.trim();
  if (!q) { toast(t('search.enterQuery')); return; }
  const agentId = document.getElementById('memoryMeta').textContent.trim();
  if (!agentId) { toast(t('chat.selectChat')); return; }
  try {
    const d = await api('/api/memory/search?q=' + encodeURIComponent(q) + '&agentId=' + encodeURIComponent(agentId));
    const results = d.hits || d.results || [];
    document.getElementById('memorySearchResults').innerHTML = results.length ?
      results.map(r => '<div style="padding:6px;border-bottom:1px solid #222;font-size:12px;color:#ccc">' + esc(r.text||r.content||JSON.stringify(r)).slice(0,100) + '<span style="color:#666;font-size:10px"> ('+((r.score||0)*100).toFixed(0)+'%)</span></div>').join('') :
      '<div style="color:#555;font-size:11px">'+t('search.noMatch')+'</div>';
  } catch(e) { toast(t('err.searchFail')); }
}
async function reflectMemory() {
  if (!currentChat) { toast(t('chat.selectChat')); return; }
  toast(t('memory.reflecting'));
  try {
    const d = await api('/api/chats/'+encodeURIComponent(currentChat)+'/participants');
    const agents = (d.participants||[]).filter(p=>p.agent_id);
    if (!agents.length) { toast(t('memory.noAIShort')); return; }
    await api('/api/agents/'+encodeURIComponent(agents[0].agent_id)+'/reflect', 'POST', {});
    toast(t('memory.reflected')); loadMemoryContent();
  } catch(e) { toast(t('memory.reflectFail') + ': ' + e.message); }
}
document.addEventListener('keydown', function(e) { if (e.key === 'Escape') { closeMemoryPanel(); closeSettings(); hideMembersPanel(); toggleAdmin(false); } });

// ── Settings ──
function openSettings() { document.getElementById('settingsOverlay').classList.add('open'); document.getElementById('settingsPanel').classList.add('open'); loadModels().catch(()=>{}); loadProviders().catch(()=>{}); loadRuntimeSettings().catch(()=>{}); onProviderTypeChange(); }
function closeSettings() { document.getElementById('settingsOverlay').classList.remove('open'); document.getElementById('settingsPanel').classList.remove('open'); }

// ════════════════════════════════════════════
// 运行时设置（超时/日志级别，对。index.html 「⚡ 超时与日志」卡片）
// ════════════════════════════════════════════
async function loadRuntimeSettings() {
  try {
    var d = await api('/api/settings', 'GET');
    if (d && d.ok && d.settings) {
      var s = d.settings;
      var el;
      el = document.getElementById('setOrchestratorTimeout'); if (el) el.value = s.orchestratorTimeoutSeconds || 120;
      el = document.getElementById('setTaskTimeout'); if (el) el.value = s.taskTimeoutSeconds || 120;
      el = document.getElementById('setChatTimeout'); if (el) el.value = s.chatTimeoutSeconds || 120;
      el = document.getElementById('setLogLevel'); if (el) el.value = s.logLevel || 'info';
      el = document.getElementById('setFileLogging'); if (el) el.checked = s.fileLogging !== false;
    }
  } catch(e) { console.warn('[Settings] load failed:', e); }
}

async function saveRuntimeSettings() {
  var body = {
    orchestratorTimeoutSeconds: parseInt(document.getElementById('setOrchestratorTimeout')?.value || '120'),
    taskTimeoutSeconds: parseInt(document.getElementById('setTaskTimeout')?.value || '120'),
    chatTimeoutSeconds: parseInt(document.getElementById('setChatTimeout')?.value || '120'),
    logLevel: document.getElementById('setLogLevel')?.value || 'info',
    fileLogging: document.getElementById('setFileLogging')?.checked !== false,
  };
  var msg = document.getElementById('settingsSaveMsg');
  try {
    var d = await api('/api/settings', 'POST', body);
    if (d && d.ok) {
      if (msg) { msg.textContent = '✅ 已保存'; msg.style.color = 'var(--green)'; }
      toast('设置已保存');
      setTimeout(function(){ if (msg) msg.textContent = ''; }, 3000);
    } else {
      if (msg) { msg.textContent = '⚠' + (d?.error || '保存失败'); msg.style.color = 'var(--red)'; }
    }
  } catch(e) {
    if (msg) { msg.textContent = '⚠' + e.message; msg.style.color = 'var(--red)'; }
  }
}

async function loadModels() {
  try {
    const d = await api('/api/providers');
    const hSel = document.getElementById('headerModelSelect');
    // 修复: /api/providers 返回 providers 不是 models, 。providers 展平 models
    let models = d.models || [];
    if (models.length === 0 && d.providers) {
      models = d.providers.flatMap(p => (p.models||[]).map(m => ({id:m.id||m.name||m, provider:p.id, providerName:p.name})));
    }
    // 也尝试 /api/models 作为补充
    if (models.length === 0) {
      try { const md = await api('/api/models'); if (md.models) models = md.models; } catch(e) {}
    }
    const opts = models.map(m => '<option value="'+esc(m.id)+'">' + esc(m.providerName||m.provider||'') + ' / ' + esc(m.id) + '</option>').join('');
    if (hSel) {
      hSel.innerHTML = opts || '<option value="">'+t('settings.noModel')+'</option>';
      // 修复模型名显示写死：优先恢复用户上次手动选择的模型（localStorage），
      // 其次才用服务。defaultModel，避免每。loadModels 都被重置
      // FIX: 以服务端 agent.model 为准（真实生效值），localStorage 仅作候选。
      // 原实现 localStorage 优先，导致下拉框显示旧值而 agent 实际跑别的模型。
      let serverModel = '';
      try {
        const ad = await api('/api/agents');
        const list = ad.agents || [];
        if (list.length && list[0].model) serverModel = list[0].model;
      } catch(e) {}
      const savedModel = localStorage.getItem('lingxi-selected-model');
      if (serverModel && hSel.querySelector('option[value="'+serverModel+'"]')) {
        hSel.value = serverModel;
      } else if (savedModel && hSel.querySelector('option[value="'+savedModel+'"]')) {
        hSel.value = savedModel;
      } else if (d.defaultModel && hSel.querySelector('option[value="'+d.defaultModel+'"]')) {
        hSel.value = d.defaultModel;
      }
    }
    document.getElementById('modelInfo').textContent = models.length === 0 ? t('settings.noModelWarn') : t('settings.modelCountAvail', { n: models.length });
    const mcEl = document.getElementById('modelCount'); if (mcEl) mcEl.textContent = models.length;
    // 同步填充路由下拉。
    const routeOpts = '<option value="">'+t('settings.sameAsCurrentModel')+'</option>' + opts;
    const toolSel = document.getElementById('toolModelSelect');
    const replySel = document.getElementById('replyModelSelect');
    if (toolSel) toolSel.innerHTML = routeOpts;
    if (replySel) replySel.innerHTML = routeOpts;
    // 选项填充完毕后，加载已保存的路由配置
    await loadModelRoute();
  } catch(e) { document.getElementById('modelInfo').textContent=t('err.loadFail') + ': ' + (e.message||t('err.networkError')); }
}
async function switchHeaderModel(mid) {
  if (!mid) return;
  // 持久化用户选择，刷。重载后仍显示用户选中的模型（修复模型名显示写死）
  try { localStorage.setItem('lingxi-selected-model', mid); } catch(e) {}
  // 检查路由是否开。
  const routeEnabled = document.getElementById('routeEnabled')?.checked;
  if (routeEnabled) {
    // 多模型模式：顶部选的是回复模。
    try { await api('/api/model-route', 'PUT', { replyModel: mid }); } catch(e) {}
    // 同步设置面板
    const replySel = document.getElementById('replyModelSelect');
    if (replySel) replySel.value = mid;
    updateRouteTag();
  } else {
    // 单模型模式：顶部选的就是唯一模型，更新所。Agent
    try { await api('/api/providers/default','PUT',{model:mid}); } catch(e) {}
    try { const d = await api('/api/agents'); const list = d.agents || [];
      for (const a of list) { try { await api('/api/agents/' + encodeURIComponent(a.id), 'PATCH', { model: mid, modelSource: 'manual' }); } catch(_){} }
    } catch(e) {}
    document.getElementById('routeModeTag').style.display = 'none';
  }
}
async function saveModelRoute() {
  const tool = document.getElementById('toolModelSelect')?.value || '';
  const reply = document.getElementById('replyModelSelect')?.value || '';
  const enabled = document.getElementById('routeEnabled')?.checked;
  try {
    await api('/api/model-route', 'PUT', { toolModel: tool, replyModel: reply, enabled: '' + enabled });
    const info = document.getElementById('routeInfo');
    if (enabled && (tool || reply)) {
      info.textContent = t('settings.routeToolReply', { tool: (tool||t('misc.default')), reply: (reply||t('misc.default')) });
      info.style.color = '#4ade80';
    } else if (enabled) {
      info.textContent = t('settings.routeEnabledDefault');
      info.style.color = '#4ade80';
    } else {
      info.textContent = t('settings.routeOffFull');
      info.style.color = '#888';
    }
    updateRouteTag();
  } catch(e) { document.getElementById('routeInfo').textContent = '⚠' + t('err.saveFail'); }
}

function updateRouteTag() {
  const routeEnabled = document.getElementById('routeEnabled')?.checked;
  const tag = document.getElementById('routeModeTag');
  if (!tag) return;
  if (routeEnabled) {
    const tool = document.getElementById('toolModelSelect')?.value;
    const reply = document.getElementById('replyModelSelect')?.value;
    // 显示简短模型名（取最后一段）
    const short = (s) => (s||'').split('/').pop() || s;
    const toolName = short(tool) || t('misc.default');
    const replyName = short(reply) || t('misc.default');
    const headerSelect = document.getElementById('headerModelSelect');
    // 同步 header 下拉框显示回复模。
    if (headerSelect && reply) {
      for (const opt of headerSelect.options) {
        if (opt.value === reply || opt.textContent?.includes(replyName)) { headerSelect.value = opt.value; break; }
      }
      // 如果 header 里没有匹配项，追加一个临。option
      if (headerSelect.value !== reply && ![...headerSelect.options].some(o => o.value === reply)) {
        const opt = new Option('💬'+replyName, reply);
        headerSelect.add(opt, 0);
        headerSelect.value = reply;
      }
    }
    // 同步设置面板里的下拉。
    const replySel = document.getElementById('replyModelSelect');
    if (replySel && reply) replySel.value = reply;
    tag.textContent = '🔧' + toolName + ' → 💬' + replyName;
    tag.style.cssText = 'display:inline;background:#4ade8022;color:#4ade80;border:1px solid #4ade8044';
  } else {
    tag.style.display = 'none';
  }
}
async function loadModelRoute() {
  try {
    const d = await api('/api/model-route');
    const toolSel = document.getElementById('toolModelSelect');
    const replySel = document.getElementById('replyModelSelect');
    const chk = document.getElementById('routeEnabled');
    if (d.toolModel) toolSel.value = d.toolModel;
    if (d.replyModel) replySel.value = d.replyModel;
    const enabled = d.enabled !== 'false' && d.enabled !== false;
    if (chk) chk.checked = enabled;
    const info = document.getElementById('routeInfo');
    if (enabled && (d.toolModel || d.replyModel)) {
      info.textContent = t('settings.routeToolReplyPlain', { tool: (d.toolModel||t('misc.default')), reply: (d.replyModel||t('misc.default')) });
      info.style.color = '#888';
    } else if (enabled) {
      info.textContent = t('settings.enabledDefault');
      info.style.color = '#888';
    } else {
      info.textContent = t('settings.routeOff');
      info.style.color = '#888';
    }
    updateRouteTag();
  } catch(e) {}
}

async function toggleModelRoute(enabled) {
  // 直接触发保存
  await saveModelRoute();
  // 刷新顶部标签
  updateRouteTag();
}

async function loadProviders() {
  try {
    const d = await api('/api/providers');
    const list = d.providers || [];
    document.getElementById('providerList').innerHTML = !list.length ? '<span style="color:var(--text3);font-size:11px">'+t('settings.noProvider')+'</span>' :
      list.map(p => {
        var keyStatus = p.hasKey ? '🟢' : (p.isLocal ? '🟢' : '🔴');
        return '<div style="padding:8px;border:1px solid var(--border);border-radius:6px;margin-bottom:6px" id="prov-' + esc(p.id) + '">' +
          '<div style="display:flex;justify-content:space-between;margin-bottom:4px">' +
            '<span style="font-size:12px;font-weight:600;color:var(--text)">' + keyStatus + ' ' + esc(p.name||p.id) + '</span>' +
            '<div>' +
              '<span style="font-size:10px;color:' + (p.enabled?'var(--green)':'var(--text3)') + ';margin-right:8px">' + (p.enabled?t('settings.enabled'):t('settings.disabled')) + '</span>' +
              '<button onclick="toggleEditKey(\''+esc(p.id)+'\')" title="'+t('settings.editKey')+'" style="background:none;border:1px solid var(--accent);color:var(--accent);border-radius:4px;cursor:pointer;font-size:11px;padding:2px 8px;line-height:1;margin-right:4px">🔑</button>' +
              '<button onclick="deleteProvider(\''+esc(p.id)+'\')" title="'+t('settings.deleteProviderTitle')+'" style="background:none;border:1px solid var(--red);color:var(--red);border-radius:4px;cursor:pointer;font-size:11px;padding:2px 8px;line-height:1">🗑</button>' +
            '</div>' +
          '</div>' +
          (p.models||[]).map(m => '<span class="model-tag" style="display:inline-flex;align-items:center;background:var(--bg2);border:1px solid var(--border);color:var(--text);padding:3px 4px 3px 8px;border-radius:3px;font-size:11px;margin:2px">' + esc(m) + '<button onclick="removeModel(\''+esc(p.id)+'\',\''+esc(m)+'\')" title="'+t('settings.removeModel')+'" style="background:none;border:none;color:var(--text3);cursor:pointer;font-size:13px;line-height:1;margin-left:4px;padding:0 4px" class="model-del-btn">×</button></span>').join('') +
          '<button onclick="toggleAddModel(\''+esc(p.id)+'\')" title="添加模型" style="display:inline-flex;align-items:center;background:var(--bg2);border:1px dashed var(--accent);color:var(--accent);padding:3px 8px;border-radius:3px;font-size:11px;margin:2px;cursor:pointer">＋ 添加模型</button>' +
          '<div id="addModelBox-' + esc(p.id) + '" style="display:none;margin-top:6px">' +
            '<div style="display:flex;gap:4px;align-items:center">' +
              '<input id="addModelInput-' + esc(p.id) + '" placeholder="输入模型名称，逗号分隔多个" style="flex:1;background:var(--bg);border:1px solid var(--border);color:var(--text);padding:4px 8px;border-radius:4px;font-size:11px">' +
              '<button onclick="addModelToProvider(\''+esc(p.id)+'\')" class="btn" style="font-size:11px;padding:4px 10px">添加</button>' +
              '<button onclick="toggleAddModel(\''+esc(p.id)+'\')" style="background:none;border:none;color:var(--text3);cursor:pointer;font-size:13px">＋</button>' +
            '</div>' +
            '<div id="addModelMsg-' + esc(p.id) + '" style="font-size:10px;margin-top:4px;min-height:14px"></div>' +
          '</div>' +
          '<div style="font-size:10px;color:var(--text3);margin-top:4px;word-break:break-all">' + esc(p.baseUrl||'') + '</div>' +
          '<div id="testMsg-' + esc(p.id) + '" style="font-size:10px;margin-top:4px;min-height:14px"></div>' +
          '<div id="editKey-' + esc(p.id) + '" style="display:none;margin-top:6px;padding-top:6px;border-top:1px solid var(--border)">' +
            '<div style="display:flex;gap:4px;align-items:center">' +
              '<input type="password" id="keyInput-' + esc(p.id) + '" placeholder="'+t('settings.newKeyPh')+'" style="flex:1;background:var(--bg);border:1px solid var(--border);color:var(--text);padding:4px 8px;border-radius:4px;font-size:11px">' +
              '<button onclick="saveProviderKey(\''+esc(p.id)+'\')" class="btn" style="font-size:11px;padding:4px 10px">' + t('common.save') + '</button>' +
              '<button onclick="toggleEditKey(\''+esc(p.id)+'\')" style="background:none;border:none;color:var(--text3);cursor:pointer;font-size:13px">🔑</button>' +
            '</div>' +
            '<div id="keyMsg-' + esc(p.id) + '" style="font-size:10px;margin-top:4px;min-height:14px"></div>' +
          '</div>' +
        '</div>';
      }).join('');
  } catch(e) {}
}
// ── 2026-12-22: Provider 连通性测试（调 /api/providers/:id/test）──
async function testProvider(id) {
  var msgEl = document.getElementById('testMsg-' + id);
  if (msgEl) { msgEl.textContent = '测试中…'; msgEl.style.color = 'var(--text3)'; }
  try {
    var d = await api('/api/providers/' + encodeURIComponent(id) + '/test', 'POST', {});
    if (msgEl) {
      if (d && d.ok) {
        msgEl.textContent = '✅ 通 · ' + (d.model||'') + ' · ' + (d.latency||0) + 'ms' + (d.hasChoices===false ? ' (返回体无 choices，可能代理异常)' : '');
        msgEl.style.color = '#4ade80';
      } else {
        msgEl.textContent = '❌ 不通 · ' + (d.error || '未知错误');
        msgEl.style.color = '#ef4444';
      }
    }
  } catch(e) {
    if (msgEl) { msgEl.textContent = '❌ 请求失败: ' + (e.message || e); msgEl.style.color = '#ef4444'; }
  }
}
function toggleEditKey(id) {
  var el = document.getElementById('editKey-' + id);
  if (!el) return;
  var showing = el.style.display !== 'none';
  el.style.display = showing ? 'none' : 'block';
  if (!showing) { var inp = document.getElementById('keyInput-' + id); if (inp) inp.focus(); }
}
async function saveProviderKey(id) {
  var inp = document.getElementById('keyInput-' + id);
  var msgEl = document.getElementById('keyMsg-' + id);
  if (!inp) return;
  var key = inp.value.trim();
  if (!key) { if (msgEl) { msgEl.textContent = t('settings.errKeyRequired'); msgEl.style.color = '#ef4444'; } return; }
  try {
    var d = await api('/api/providers/' + encodeURIComponent(id), 'PUT', { apiKey: key });
    if (d.ok) {
      if (msgEl) { msgEl.textContent = t('settings.keySaved'); msgEl.style.color = '#4ade80'; }
      toast(t('settings.keySaved'));
      setTimeout(function() { loadProviders(); loadModels(); }, 600);
    } else {
      if (msgEl) { msgEl.textContent = '⚠' + _errMsg(d, t('err.fail')); msgEl.style.color = '#ef4444'; }
    }
  } catch(e) {
    if (msgEl) { msgEl.textContent = '⚠' + t('err.networkError'); msgEl.style.color = '#ef4444'; }
  }
}
function toggleAddModel(id) {
  var el = document.getElementById('addModelBox-' + id);
  if (!el) return;
  var showing = el.style.display !== 'none';
  el.style.display = showing ? 'none' : 'block';
  if (!showing) { var inp = document.getElementById('addModelInput-' + id); if (inp) inp.focus(); }
}

// ── 模型管理（右侧栏"⚙️ 模型管理"区块）──
async function addModelToProviderUI() {
  const sel = document.getElementById('addModelProvider');
  const nameInput = document.getElementById('addModelName');
  if (!sel || !nameInput) { toast('模型管理表单元素缺失'); return; }
  const id = sel.value;
  const modelName = nameInput.value.trim();
  if (!id) { toast('请先选择 Provider'); return; }
  if (!modelName) { toast('请输入模型名称'); return; }
  nameInput.value = '';
  await addModelToProviderUI._add(id, modelName);
  try { refreshModelMgr(); } catch (_e) {}
}

// 复用既有 addModelToProvider(id)：它读取 addModelInput-{id} 输入框与 addModelMsg-{id} 提示框
addModelToProviderUI._add = async function(id, modelName) {
  const holder = document.createElement('div');
  holder.style.display = 'none';
  holder.innerHTML = '<input id="addModelInput-' + id + '"><div id="addModelMsg-' + id + '"></div>';
  document.body.appendChild(holder);
  document.getElementById('addModelInput-' + id).value = modelName;
  await addModelToProvider(id);
  holder.remove();
};

async function refreshModelMgr() {
  try {
    const d = await api('/api/providers');
    const list = d.providers || [];
    const sel = document.getElementById('addModelProvider');
    if (sel) {
      sel.innerHTML = list.length
        ? list.map(p => '<option value="' + esc(p.id) + '">' + esc(p.name || p.id) + '</option>').join('')
        : '<option value="">（暂无 Provider，请先在上方添加）</option>';
    }
    const listEl = document.getElementById('modelMgrList');
    if (listEl) {
      listEl.innerHTML = list.length
        ? list.map(p => {
            const ms = (p.models || []).map(m => esc(m)).join(', ');
            return '<div style="margin-bottom:4px"><b style="color:var(--text)">' + esc(p.name || p.id) + '</b>: ' + (ms || '<span style="color:var(--text3)">（无模型）</span>') + '</div>';
          }).join('')
        : '<span style="color:var(--text3)">（暂无 Provider）</span>';
    }
    const st = document.getElementById('modelMgrStatus');
    if (st) st.textContent = 'Provider: ' + list.length + ' · 模型总数: ' + list.reduce((n, p) => n + (p.models || []).length, 0);
  } catch (e) {
    const st = document.getElementById('modelMgrStatus');
    if (st) st.textContent = '加载失败: ' + e;
  }
}

// loadProviders 刷新后同步模型管理区块（只挂一次）
(function() {
  if (window.__modelMgrHooked) return;
  window.__modelMgrHooked = true;
  const orig = loadProviders;
  loadProviders = function() {
    try { refreshModelMgr(); } catch (_e) {}
    return orig.apply(this, arguments);
  };
  const kick = function() { try { refreshModelMgr(); } catch (_e) {} };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', kick);
  } else {
    kick();
  }
})();

async function addModelToProvider(id) {
  var inp = document.getElementById('addModelInput-' + id);
  var msgEl = document.getElementById('addModelMsg-' + id);
  if (!inp) return;
  var modelsStr = inp.value.trim();
  if (!modelsStr) { if (msgEl) { msgEl.textContent = '请输入模型名'; msgEl.style.color = '#ef4444'; } return; }
  var newModels = modelsStr.split(',').map(function(x){return x.trim()}).filter(Boolean);
  if (msgEl) { msgEl.textContent = '添加中...'; msgEl.style.color = '#faad14'; }
  try {
    // 先获取当。provider 信息（拿到已。models。
    var provData = await api('/api/providers');
    var prov = (provData.providers || []).find(function(p){return p.id === id});
    var existingModels = (prov && prov.models) ? prov.models : [];
    // 合并去重
    var merged = existingModels.slice();
    newModels.forEach(function(m){ if (merged.indexOf(m) === -1) merged.push(m); });
    // PUT 更新
    var d = await api('/api/providers/' + encodeURIComponent(id), 'PUT', { models: merged });
    if (d.ok) {
      if (msgEl) { msgEl.textContent = '✅ 已添加'; msgEl.style.color = '#4ade80'; }
      toast('模型已添加');
      inp.value = '';
      setTimeout(function(){ loadProviders(); loadModels(); }, 500);
    } else {
      if (msgEl) { msgEl.textContent = '⚠' + _errMsg(d, '添加失败'); msgEl.style.color = '#ef4444'; }
    }
  } catch(e) {
    if (msgEl) { msgEl.textContent = '⚠' + t('err.networkError'); msgEl.style.color = '#ef4444'; }
  }
}

async function deleteProvider(id) {
  if (!confirm(t('settings.confirmDeleteProvider', { id: id }))) return;
  try {
    const d = await api('/api/providers/' + encodeURIComponent(id), 'DELETE');
    if (d.ok) { toast(t('toast.deleted')); loadProviders(); loadModels(); }
    else { toast(t('err.deleteFail')); }
  } catch(e) { toast(t('err.deleteFail')); }
}
async function removeModel(providerId, modelName) {
  if (!confirm(t('settings.confirmRemoveModel', { model: modelName }))) return;
  try {
    const d = await api('/api/providers/' + encodeURIComponent(providerId) + '/models/' + encodeURIComponent(modelName), 'DELETE');
    if (d.ok) { toast(t('settings.modelRemoved')); loadProviders(); loadModels(); }
    else { toast('⚠' + _errMsg(d, t('err.fail'))); }
  } catch(e) { toast(t('err.deleteFail')); }
}
async function addProvider() {
  var selectType = document.getElementById('newProviderType').value;
  const type = selectType === '__custom_type__' ? (document.getElementById('newProviderCustomType').value.trim() || 'custom') : selectType;
  const apiKey = document.getElementById('newProviderKey').value.trim();
  const baseUrl = document.getElementById('newProviderUrl').value.trim();
  const modelsStr = document.getElementById('newProviderModels').value.trim();
  const _msgEl = document.getElementById('addProviderMsg');
  const setMsg = (txt, color) => { if (_msgEl) { _msgEl.textContent = txt; _msgEl.style.color = color; } else toast(txt); };
  const isLocalType = ['ollama','custom','llama-cpp','vllm','lm-studio','tgi','text-gen-webui','__custom_type__'].includes(type) || selectType === '__custom_type__';
  if (!apiKey && !isLocalType) { setMsg(t('settings.errKeyRequired'), '#ef4444'); return; }
  if (!modelsStr) { setMsg(t('settings.errModelRequired'), '#ef4444'); return; }
  const name = document.getElementById('newProviderName').value.trim() || type;
  // 2026-12-22: id 不再拼时间戳（stepfun-1790091645508 这种无意义），改为可读 id：
  //   type 优先，冲突时追加 -2/-3…
  var _existing = [];
  try { var _pd = await api('/api/providers'); _existing = (_pd.providers || []).map(function(x){ return x.id; }); } catch(e) {}
  var _base = String(type).replace(/[^a-zA-Z0-9_-]/g, '') || 'provider';
  var id = _base, _n = 1;
  while (_existing.indexOf(id) >= 0) { _n++; id = _base + '-' + _n; }
  const models = modelsStr.split(',').map(s=>s.trim()).filter(Boolean);
  const urls = { openai:'https://api.openai.com/v1', anthropic:'https://api.anthropic.com/v1', google:'https://generativelanguage.googleapis.com/v1beta/openai', deepseek:'https://api.deepseek.com/v1', openrouter:'https://openrouter.ai/api/v1' };
  try {
    const d = await api('/api/providers', 'POST', { id, type, name, apiKey, baseUrl: baseUrl||urls[type]||'', models, isLocal: false });
    if (d.ok) { setMsg(t('settings.addSuccess'), '#4ade80'); loadProviders(); loadModels(); document.getElementById('newProviderKey').value=''; document.getElementById('newProviderModels').value=''; }
    else { setMsg('⚠'+_errMsg(d, t('err.fail')), '#ef4444'); }
  } catch(e) { setMsg('⚠' + t('err.networkError'), '#ef4444'); }
}

const PROVIDER_PRESETS = {
  deepseek: {name:'DeepSeek',url:'https://api.deepseek.com/v1',models:'deepseek-v4-pro,deepseek-flash',keyHint:'sk-xxx'},
  zhipu: {name:'智谱GLM',url:'https://open.bigmodel.cn/api/paas/v4',models:'glm-5.2,glm-5.1,glm-5-turbo,glm-4.7,glm-4.7-flash',keyHint:'智谱API Key',nk:'provider.zhipu',hk:'provider.keyZhipu'},
  moonshot: {name:'Kimi',url:'https://api.moonshot.ai/v1',models:'kimi-k3.1-pro,kimi-k2.7-code,kimi-k2.6',keyHint:'Kimi API Key'},
  nvidia: {name:'NVIDIA NIM',url:'https://integrate.api.nvidia.com/v1',models:'nvidia/nemotron-3-ultra-550b-a55b,nvidia/nemotron-3.5-lightning-30b-a3b,z-ai/glm-5.3-flash,moonshotai/kimi-k3.1-pro,stepfun-ai/step-5-preview',keyHint:'__hintFree__'},
  minimax: {name:'MiniMax',url:'https://api.minimax.io/v1',models:'MiniMax-M3,abab6.5-chat',keyHint:'MiniMax Key'},
  qwen: {name:'通义千问',url:'https://dashscope.aliyuncs.com/compatible-mode/v1',models:'qwen4-max,qwen3.8-max,qwen3.8-flash',keyHint:'DashScope Key',nk:'provider.qwen'},
  baidu: {name:'百度文心',url:'https://qianfan.baidubce.com/v2',models:'ernie-4.0-turbo,ernie-3.5-turbo',keyHint:'千帆API Key',nk:'provider.baidu',hk:'provider.keyBaidu'},
  yi: {name:'零一万物',url:'https://api.lingyiwanwu.com/v1',models:'yi-large,yi-medium,yi-lightning',keyHint:'Yi API Key',nk:'provider.yi'},
  baichuan: {name:'百川',url:'https://api.baichuan-ai.com/v1',models:'Baichuan4,Baichuan3-Turbo',keyHint:'百川API Key',nk:'provider.baichuan',hk:'provider.keyBaichuan'},
  stepfun: {name:'阶跃星辰',url:'https://api.stepfun.com/v1',models:'step-5,step-3.7-flash',keyHint:'StepFun Key',nk:'provider.stepfun'},
  siliconflow: {name:'硅基流动',url:'https://api.siliconflow.cn/v1',models:'Qwen/Qwen3-235B-A22B,deepseek-ai/deepseek-v4-flash',keyHint:'硅基流动Key',nk:'provider.siliconflow',hk:'provider.keySiliconflow'},
  iflytek: {name:'讯飞星火',url:'https://spark-api-open.xf-yun.com/v1',models:'spark-v4.0,spark-v3.5',keyHint:'讯飞API Key',nk:'provider.iflytek',hk:'provider.keyIflytek'},
  volcengine: {name:'火山引擎',url:'https://ark.cn-beijing.volces.com/api/v3',models:'doubao-pro-128k,doubao-pro-32k',keyHint:'火山引擎Key',nk:'provider.volcengine',hk:'provider.keyVolc'},
  tencent: {name:'腾讯混元',url:'https://api.hunyuan.cloud.tencent.com/v1',models:'hunyuan-turbo,hunyuan-standard',keyHint:'腾讯云Key',nk:'provider.tencent',hk:'provider.keyTencent'},
  openai: {name:'OpenAI',url:'https://api.openai.com/v1',models:'gpt-5.6-luna-pro,gpt-4o,gpt-4o-mini',keyHint:'sk-xxx'},
  anthropic: {name:'Claude',url:'https://api.anthropic.com/v1',models:'claude-sonnet-5,claude-sonnet-4,claude-opus-4',keyHint:'sk-ant-xxx'},
  google: {name:'Gemini',url:'https://generativelanguage.googleapis.com/v1beta/openai',models:'gemini-3-pro-image,gemini-2.0-flash',keyHint:'Google AI Key'},
  groq: {name:'Groq',url:'https://api.groq.com/openai/v1',models:'llama-3.3-70b-versatile',keyHint:'gsk_xxx'},
  mistral: {name:'Mistral',url:'https://api.mistral.ai/v1',models:'mistral-large-latest,mistral-small,codestral-latest',keyHint:'Mistral Key'},
  xai: {name:'Grok',url:'https://api.x.ai/v1',models:'grok-4.5,grok-3,grok-3-mini',keyHint:'xai-xxx'},
  openrouter: {name:'OpenRouter',url:'https://openrouter.ai/api/v1',models:'z-ai/glm-5.2,openai/gpt-5.6-luna-pro,anthropic/claude-sonnet-5',keyHint:'sk-or-xxx'},
  together: {name:'Together AI',url:'https://api.together.xyz/v1',models:'meta-llama/Llama-3.3-70B-Instruct-Turbo',keyHint:'API Key'},
  fireworks: {name:'Fireworks',url:'https://api.fireworks.ai/inference/v1',models:'accounts/fireworks/models/llama-v3p3-70b-instruct',keyHint:'API Key'},
  perplexity: {name:'Perplexity',url:'https://api.perplexity.ai',models:'llama-3.1-sonar-large-128k-online',keyHint:'pplx-xxx'},
  ollama: {name:'Ollama',url:'http://localhost:11434/v1',models:'',keyHint:'__hintLocal__'},
  'llama-cpp': {name:'llama.cpp',url:'http://localhost:8080/v1',models:'',keyHint:'__hintLocal__'},
  vllm: {name:'vLLM',url:'http://localhost:8000/v1',models:'',keyHint:'__hintLocal__'},
  'lm-studio': {name:'LM Studio',url:'http://localhost:1234/v1',models:'',keyHint:'__hintLocal__'},
  custom: {name:'__custom__',url:'',models:'',keyHint:'API Key'},
};
function onProviderTypeChange() {
  var type = document.getElementById('newProviderType').value;
  // 显示/隐藏自定义类型输入框
  var customTypeInput = document.getElementById('newProviderCustomType');
  if (customTypeInput) {
    customTypeInput.style.display = (type === '__custom_type__') ? 'block' : 'none';
  }
  if (type === '__custom_type__') {
    // 完全自定义：清空预设，让用户手动填写所有字。
    document.getElementById('newProviderName').value = '';
    document.getElementById('newProviderUrl').value = '';
    document.getElementById('newProviderModels').value = '';
    document.getElementById('newProviderKey').placeholder = 'API Key（本地可留空）';
    if (customTypeInput) customTypeInput.focus();
    return;
  }
  var p = PROVIDER_PRESETS[type];
  if (!p) return;
  var presetName = p.name === '__custom__' ? t('misc.custom') : (p.nk ? t(p.nk) : p.name);
  var hint = p.keyHint === '__hintFree__' ? t('misc.keyHintFree') : (p.keyHint === '__hintLocal__' ? t('misc.keyHintLocal') : (p.hk ? t(p.hk) : p.keyHint));
  document.getElementById('newProviderName').value = presetName;
  document.getElementById('newProviderUrl').value = p.url;
  document.getElementById('newProviderModels').value = p.models;
  document.getElementById('newProviderKey').placeholder = hint;
}

async function connectOllama() {
  const url = document.getElementById('ollamaUrl').value.trim();
  const sEl = document.getElementById('ollamaStatus');
  const mEl = document.getElementById('ollamaModels');
  sEl.textContent=t('settings.connecting'); sEl.style.color='#faad14';
  try {
    const baseUrl = url.replace(/\/v1$/,'');
    const ctrl = new AbortController(); const timeout = setTimeout(() => ctrl.abort(), 8000);
    const r = await fetch(baseUrl + '/api/tags', { signal: ctrl.signal }); clearTimeout(timeout);
    const d = await r.json();
    const models = (d.models||[]).map(m=>m.name||m.id);
    if (!models.length) { sEl.textContent=t('status.connectedNoModel'); sEl.style.color='#faad14'; return; }
    sEl.textContent=t('settings.modelCount', { n: models.length }); sEl.style.color='#4ade80';
    mEl.innerHTML = models.map(m => '<span class="tag" onclick="document.getElementById(\'headerModelSelect\').value=\''+esc(m)+'\';switchHeaderModel(\''+esc(m)+'\')">' + esc(m) + '</span>').join(' ');
    api('/api/providers','POST',{id:'local-ollama',type:'ollama',name:t('settings.ollamaLocal'),apiKey:'ollama',baseUrl:baseUrl+'/v1',models:models,isLocal:true,enabled:true});
    loadModels();
  } catch(e) { sEl.textContent='⚠' + e.message; sEl.style.color='#ef4444'; }
}


// ── v1.3 补全：审。提示。视觉/TTS ──

async function loadApprovals() {
  try {
    const d = await api('/api/approval/pending');
    const items = d.pending || [];
    let html = '';
    if (!items.length) { html = '<span style="color:#555">'+t('admin.noApprovals')+'</span>'; }
    else {
      for (const item of items) {
        const risk = item.risk || 'low';
        const color = risk === 'high' ? '#ef4444' : risk === 'medium' ? '#faad14' : '#4ade80';
        html += '<div style="margin-bottom:4px;padding:4px;border-left:3px solid ' + color + '">' +
          '<div style="font-size:11px">' + esc(item.action || item.type || t('admin.approval')) + ': ' + esc(item.summary || item.description || '') + '</div>' +
          '<button onclick="respondApproval(\''+esc(item.id)+'\',\'accept\')" style="font-size:10px;padding:2px 6px;background:#2a4a2a;border:1px solid #4ade80;color:#4ade80;border-radius:3px;cursor:pointer;margin-top:2px">'+t('admin.approve')+'</button> ' +
          '<button onclick="respondApproval(\''+esc(item.id)+'\',\'reject\')" style="font-size:10px;padding:2px 6px;background:#4a2a2a;border:1px solid #ef4444;color:#ef4444;border-radius:3px;cursor:pointer;margin-top:2px">'+t('admin.reject')+'</button>' +
          '</div>';
      }
    }
    document.getElementById('approvalList').innerHTML = html;
  } catch(e) { document.getElementById('approvalList').innerHTML = '<span style="color:#f44">'+t('err.loadFail')+'</span>'; }
}
async function respondApproval(id, action) {
  try {
    await api('/api/approval/' + encodeURIComponent(id), 'POST', { action });
    toast(action === 'accept' ? t('admin.approved') : t('admin.rejected'));
    loadApprovals();
  } catch(e) { toast('⚠' + t('err.operationFail')); }
}

async function loadPromptAgentSelect() {
  try {
    const d = await api('/api/agents');
    const agents = d.agents || [];
    const sel = document.getElementById('promptAgentSelect');
    if (!sel) return;
    sel.innerHTML = '<option value="">'+t('admin.selectAgent')+'</option>' +
      agents.map(a => '<option value="'+esc(a.id)+'">'+esc(a.displayName || a.id)+'</option>').join('');
  } catch(e) {}
}
async function loadVoiceStatus() {
  try {
    const d = await api('/api/voice/status');
    const el = document.getElementById('voiceStatus');
    if (!el) return;
    const tts = d.tts || {};
    el.textContent = 'TTS: ' + (tts.available ? t('admin.ttsAvailable') : t('admin.ttsNotConfigured')) + ' | STT: ' + (d.stt?.available ? '✅' : '❌');
  } catch(e) {}
}
async function testTTS() {
  const voice = document.getElementById('ttsVoiceSelect').value;
  try {
    const r = await api('/api/voice/tts', 'POST', { text: t('admin.ttsTestText'), voice });
    if (r.ok && r.audio) {
      const audio = new Audio('data:audio/mp3;base64,' + r.audio);
      audio.play();
      toast(t('admin.playing'));
    } else {
      toast(t('admin.ttsUnavailable', {msg: r.error || ''}));
    }
  } catch(e) { toast(t('admin.ttsFail', {msg: e.message})); }
}


// ── 注册/登录 ──
let authToken = null;
const PLATFORM_URL = window.LINGXI_PLATFORM_URL || '';  // v2.0.12: 接回云平台，恢复中心化账号体系。如需纯本地模式，改为 ''
// [FEATURE_PLATFORM] 云平台社交功能下线。前端在启动时读 /api/features，
// platform=false 时把好友/LAN 入口彻底隐藏，并跳过所有社交请求，避免 404 刷屏。
let PLATFORM_SOCIAL_ON = true;
let FEATURES = {};  // v2.0.35: 后端能力开关（market/credits/wallet/hire/platform），用于避免调用已退役接口
function applyFeatureFlags(f) {
  FEATURES = f || {};
  PLATFORM_SOCIAL_ON = !!f.platform;
  // v2.0.37: 按开关双向切换——以前只隐藏不显示，而入口在 HTML 里写死 display:none，
  // 导致 platform/market 打开后入口仍然永远看不见。
  document.querySelectorAll('[data-feature]').forEach(function (el) {
    var key = el.getAttribute('data-feature');
    el.style.display = (FEATURES && FEATURES[key]) ? '' : 'none';
  });
  if (!PLATFORM_SOCIAL_ON) {
    var fp = document.getElementById('friendPanel');
    if (fp) fp.style.display = 'none';
    var lp = document.getElementById('lanPanel');
    if (lp) lp.style.display = 'none';
  }
}


// 通用 API：本地（不带平台 token，本地引擎 JWT 与平台不一致）
async function api(url, method, body) {
  const opts = { method, headers: { 'Content-Type': 'application/json' } };
  if (body) opts.body = JSON.stringify(body);
  // v2.0.35: GET 网络失败自动重试——引擎启动中/重启时 fetch 会直接抛 "Failed to fetch"，
  // 旧实现只试一次，界面上就永久留下红色报错（任务监控显示 Failed to fetch、状态栏 API 不可达）。
  const _isGet = !method || String(method).toUpperCase() === 'GET';
  const _maxTry = _isGet ? 3 : 1;
  let r = null;
  for (let _try = 0; _try < _maxTry; _try++) {
    try {
      r = await fetch(url, opts);
      break;
    } catch (e) {
      if (_try === _maxTry - 1) {
        throw new Error('无法连接灵犀引擎（' + url + '），请确认引擎已启动；稍后会自动重试');
      }
      await new Promise(function (res) { setTimeout(res, 400 * Math.pow(3, _try)); });
    }
  }
  // v2026.10.18 fix: same-origin auth retry. /m/ api() sent no token, so every authed call (chats/agents/models) returned 401 after App takeover.
  if (r.status === 401 && !/^https?:/i.test(url)) {
    try {
      const _tk = localStorage.getItem('authToken');
      if (_tk) {
        const _o2 = { method, headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + _tk } };
        if (body) _o2.body = JSON.stringify(body);
        const _r2 = await fetch(url, _o2);
        if (_r2.status !== 401) r = _r2;
      }
    } catch (_e) { }
  }
  if (!r.ok) {
    let d = null; try { d = await r.json(); } catch (e) {}
    console.warn('[api]', method || 'GET', url, r.status, d && d.error ? (d.error.code || d.error.message || d.error) : '');
    return d || { ok: false, error: { code: 'HTTP_' + r.status, message: r.statusText } };
  }
  return r.json();
}
// 云平。API：注。登录/市场
async function platformApi(url, method, body) {
  const opts = { method, headers: { 'Content-Type': 'application/json' } };
  if (authToken) opts.headers['Authorization'] = 'Bearer ' + authToken;
  if (body) opts.body = JSON.stringify(body);
  const r = await fetch(PLATFORM_URL + url, opts); return r.json();
}
// 授权类接口专用：始终携带 Bearer token。
// 原因：通用 api() 首包不带 token，本地免登录模式下会被当成 admin 虚拟身份，
// 导致「只能向好友申请使用其 AI」这类归属校验误判。
function grantApi(url, method, body) {
  var headers = { 'Content-Type': 'application/json' };
  var tk = '';
  try { tk = localStorage.getItem('authToken') || ''; } catch (e) {}
  if (tk) headers['Authorization'] = 'Bearer ' + tk;
  var opts = { method: method || 'GET', headers: headers };
  if (body) opts.body = JSON.stringify(body);
  return fetch(url, opts).then(function (r) {
    return r.json().then(function (d) { return d; }).catch(function () { return { ok: false, error: { code: 'HTTP_' + r.status } }; });
  });
}
function esc(s) { if (s == null) return ''; const d = document.createElement('div'); d.textContent = String(s); return d.innerHTML.replace(/'/g, '&#39;'); }
// v1.9.8: 安全提取错误消息——API 可能返回 {error: {code, message}} 对象而非字符。
function _errMsg(d, fallback) { if (!d) return fallback || ''; var e = d.error; if (!e) return fallback || ''; if (typeof e === 'string') return e; if (typeof e === 'object') return e.message || e.msg || e.code || JSON.stringify(e); return String(e); }
let authMode = 'login';

function showLoginModal() {
  authMode = 'login';
  document.getElementById('authTitle').textContent = t('auth.login');
  document.getElementById('authEmailRow').style.display = 'none';
  var _acrLogin = document.getElementById('authCodeRow'); if (_acrLogin) _acrLogin.classList.add('hidden');
  document.getElementById('authInviteRow').classList.add('hidden');
  document.getElementById('authSubmitBtn').textContent = t('auth.login');
  document.getElementById('authMsg').innerHTML = '<a href="#" onclick="showForgotPassword()" style="color:#4a9eff;font-size:11px">' + t('auth.forgot') + '</a>';
  document.getElementById('authOverlay').style.display = 'block';
  document.getElementById('authModal').style.display = 'block';
  document.getElementById('authUsername').placeholder = t('auth.loginUserPh');
  const swT = document.getElementById('authSwitchText'); if (swT) swT.textContent = t('auth.noAccount');
  const swL = document.getElementById('authSwitchLink'); if (swL) swL.textContent = t('auth.register');
}
function showRegisterModal() {
  authMode = 'register';
  document.getElementById('authTitle').textContent = t('auth.register');
  document.getElementById('authEmailRow').style.display = '';
  var _acrReg = document.getElementById('authCodeRow'); if (_acrReg) _acrReg.classList.remove('hidden');
  document.getElementById('authInviteRow').classList.remove('hidden');
  document.getElementById('authSubmitBtn').textContent = t('auth.register');
  document.getElementById('authMsg').textContent = '';
  document.getElementById('authOverlay').style.display = 'block';
  document.getElementById('authModal').style.display = 'block';
  document.getElementById('authUsername').placeholder = t('auth.regUserPh');
  const swT = document.getElementById('authSwitchText'); if (swT) swT.textContent = t('auth.hasAccount');
  const swL = document.getElementById('authSwitchLink'); if (swL) swL.textContent = t('auth.loginLink');
}
function switchAuthMode() {
  if (authMode === 'login') showRegisterModal(); else showLoginModal();
}
function closeAuthModal() {
  document.getElementById('authOverlay').style.display = 'none';
  document.getElementById('authModal').style.display = 'none';
}
// 2026-12-30 FIX(注册-2)：主界面注册弹窗的「获取验证码」
let _authCodeTimer = null;
async function sendAuthEmailCode() {
  const email = (document.getElementById('authEmail').value || '').trim().toLowerCase();
  const msgEl = document.getElementById('authMsg');
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { msgEl.textContent = '⚠请输入有效的邮箱地址'; return; }
  const btn = document.getElementById('authCodeBtn');
  if (btn && btn.disabled) return;
  msgEl.textContent = '发送中...';
  try {
    let r;
    try { r = await platformApi('/api/auth/send-code', 'POST', { email, purpose: 'register' }); if (!r || r.error) throw new Error('platform miss'); }
    catch (pe) { r = await api('/api/auth/send-code', 'POST', { email, purpose: 'register' }); }
    // 2026-12-30 FIX: api() 非 2xx 返回响应体不抛错；429/SMTP 失败不能显示"已发送"并锁按钮
    if (!r || r.ok === false || r.error) {
      const _ra = (r && (r.retryAfter || (r.error && r.error.retryAfter))) || 0;
      msgEl.textContent = '⚠' + _errMsg(r, '发送失败，请稍后重试') + (_ra ? '（' + _ra + 's 后可重试）' : '');
      return;
    }
    if (r.devCode) {
      document.getElementById('authEmailCode').value = String(r.devCode);
      msgEl.textContent = '本地模式：验证码已自动填入';
    } else {
      msgEl.textContent = r.message || '验证码已发送，5 分钟内有效';
    }
    if (btn) {
      let left = 60; btn.disabled = true; btn.textContent = left + 's';
      if (_authCodeTimer) clearInterval(_authCodeTimer);
      _authCodeTimer = setInterval(function () {
        left--;
        if (left <= 0) { clearInterval(_authCodeTimer); _authCodeTimer = null; btn.disabled = false; btn.textContent = '获取验证码'; }
        else { btn.textContent = left + 's'; }
      }, 1000);
    }
  } catch (e) {
    msgEl.textContent = '⚠' + (e.message || '发送失败');
  }
}

async function submitAuth() {
  const username = document.getElementById('authUsername').value.trim();
  const password = document.getElementById('authPassword').value;
  if (!username) { document.getElementById('authMsg').textContent = t('auth.errNoUser'); return; }
  if (authMode === 'login') {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(username)) { document.getElementById('authMsg').textContent = t('auth.errNoUser'); return; }
  } else if (username.length < 2 || username.length > 20) {
    document.getElementById('authMsg').textContent = t('auth.errUserLen'); return;
  }
  if (!password || password.length < 6) { document.getElementById('authMsg').textContent = t('auth.errPwdLen'); return; }
  document.getElementById('authMsg').textContent = t('auth.processing');
  document.getElementById('authSubmitBtn').disabled = true;
  try {
    let r;
    if (authMode === 'register') {
      const email = document.getElementById('authEmail').value.trim().toLowerCase();
      const invite = document.getElementById('authInviteCode').value.trim();
      // 2026-12-30 FIX(注册-1)：主界面注册弹窗原来完全不发 email_code，而后端 /api/auth/register
      // 默认强制校验邮箱验证码 → 从主页点「注册」必然 400「请先获取邮箱验证码」，用户也无处填。
      // 现在补了验证码输入框 + 获取按钮；这里只做格式校验，验证码本身交给后端判定
      // （部署方用 REGISTRATION_REQUIRE_EMAIL_CODE=false 关掉校验时不能被前端拦死）。
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { document.getElementById('authMsg').textContent = '⚠请输入有效的邮箱地址'; return; }
      const emailCode = (document.getElementById('authEmailCode')?.value || '').trim();
      const payload = { display_name: username, password, email, invite_code: invite, agent_binding: 'auto_default', email_code: emailCode };
      try { r = await platformApi('/api/auth/register', 'POST', payload); }
      catch (pe) { r = await api('/api/auth/register', 'POST', payload); } // 云平台不可达时回退本地引擎
    } else {
      const loginPayload = { email: username, password };
      try { r = await platformApi('/api/auth/login', 'POST', loginPayload); if (!r.token && !r.accessToken) throw new Error('platform miss'); }
      catch (pe) { r = await api('/api/auth/login', 'POST', loginPayload); }
    }
    const tk = r.token || r.accessToken;
    if (tk) {
      authToken = tk;
      localStorage.setItem('authToken', authToken);
      // 401 自动续期：保存滚动 refresh token（后端 30 天会话，access 7 天）
      var _rt = r.refreshToken || r.refresh_token || '';
      if (_rt) localStorage.setItem('authRefreshToken', _rt); else localStorage.removeItem('authRefreshToken');
      const user = r.user || {};
      // v2.3.1: 保存用户ID/昵称，供市场发布/我的发布/独立市场页使用
      const _uid = String(user.id || user.sub || user.userId || '');
      if (_uid) localStorage.setItem('userId', _uid);
      const _dn = user.username || user.display_name || user.displayName || username;
      if (_dn) localStorage.setItem('displayName', _dn);
      _applyAuthedUser(user);
      document.getElementById('userInfoName').textContent = '👤 ' + (user.username || user.display_name || user.displayName || username);
      document.getElementById('userInfo').style.display = 'flex';
      // 2026-12-30 FIX：原来这里连着写 none 又写 ''，等于没隐藏，登录区在登录后仍然显示
      document.getElementById('loginArea').style.display = 'none';
      document.getElementById('loginButtons').style.display = 'none';
      closeAuthModal();
      connect();
      toast(authMode === 'register' ? t('auth.registerSuccess') : t('auth.loginSuccess'));
    } else {
      document.getElementById('authMsg').textContent = '⚠' + (r.error || t('err.fail'));
    }
  } catch(e) {
    document.getElementById('authMsg').textContent = '⚠' + e.message;
  }
  document.getElementById('authSubmitBtn').disabled = false;
}
async function logout() {
  try { await api('/api/auth/logout', 'POST'); } catch {}
  try { await platformApi('/api/auth/logout', 'POST'); } catch {}
  authToken = null;
  localStorage.removeItem('authToken');
  localStorage.removeItem('authRefreshToken');
  localStorage.removeItem('userId');
  localStorage.removeItem('displayName');
  document.getElementById('loginArea').style.display = 'none';
  document.getElementById('loginButtons').style.display = '';
  if (ws) try { ws.close(); } catch {}
  toast(t('auth.loggedOut'));
}
// v2.3.1: 登录态应用（平台/本地两种 user 结构兼容）
function _applyAuthedUser(u) {
  if (!u) return;
  if (u.id || u.sub) localStorage.setItem('userId', String(u.id || u.sub));
  const dn = u.display_name || u.displayName || u.username || (u.numeric_id ? t('profile.defaultUser') + u.numeric_id : t('profile.defaultUser'));
  if (dn) localStorage.setItem('displayName', dn);
  document.getElementById('userInfoName').textContent = '👤 ' + dn;
  document.getElementById('userInfo').style.display = 'flex';
  // 2026-12-30 FIX：同 submitAuth，去掉把 loginArea 又显示回来的 '=' '' 赋值
  document.getElementById('loginArea').style.display = 'none';
  document.getElementById('loginButtons').style.display = 'none';
  connect();
}

function checkAuthStatus() {
  const saved = localStorage.getItem('authToken');
  if (saved) {
    authToken = saved;
    // v2.3.1: 平台 token 先在平台验证（本地引擎 JWT 与平台不一致，避免误判未登录）
    fetch(PLATFORM_URL + '/api/user/me', { headers: { 'Authorization': 'Bearer ' + saved } })
      .then(r => r.json())
      .then(d => {
        if (d.ok && d.user) { _applyAuthedUser(d.user); }
        else {
          // 平台验不过 → 回退本地
          fetch('/api/auth/me', { headers: { 'Authorization': 'Bearer ' + saved } })
            .then(r2 => r2.json())
            .then(d2 => {
              if (d2.ok && d2.user) _applyAuthedUser(d2.user);
              else { authToken = null; localStorage.removeItem('authToken'); localStorage.removeItem('authRefreshToken'); connect(); }
            })
            .catch(() => connect());
        }
      })
      .catch(() => {
        fetch('/api/auth/me', { headers: { 'Authorization': 'Bearer ' + saved } })
          .then(r2 => r2.json())
          .then(d2 => { if (d2.ok && d2.user) _applyAuthedUser(d2.user); else { authToken = null; localStorage.removeItem('authToken'); localStorage.removeItem('authRefreshToken'); connect(); } })
          .catch(() => connect());
      });
  } else {
    // 未登录（游客）直接连，避免 F5 刷新后 WebSocket 不连
    connect();
  }
}


// ── 左侧栏个人信息卡。──
async function getCurrentUserId() {
  var token = localStorage.getItem('authToken');
  if (!token) return clientId || '';
  try {
    var r = await fetch('/api/auth/me', { headers: { 'Authorization': 'Bearer ' + token } });
    var d = await r.json();
    if (d && d.ok && d.user) return d.user.id || d.user.sub || '';
  } catch(e) {}
  return clientId || '';
}
async function loadProfileCard() {
  try {
    var token = localStorage.getItem('authToken');
    var u = null;
    if (token) {
      try {
        var r = await fetch(PLATFORM_URL + '/api/user/me', { headers: { 'Authorization': 'Bearer ' + token } });
        var d = await r.json();
        if (d && d.ok && d.user) u = d.user;
      } catch(e) {}
      if (!u) {
        try {
          var r2 = await fetch('/api/auth/me', { headers: { 'Authorization': 'Bearer ' + token } });
          var d2 = await r2.json();
          if (d2 && d2.ok && d2.user) u = d2.user;
        } catch(e) {}
      }
    }
    if (!u && clientId) {
      u = { id: clientId, display_name: t('profile.defaultUser') };
    }
    if (!u) return;
    var userId = u.id || u.sub || '';
    var name = u.display_name || u.displayName || u.username || (u.numeric_id ? t('profile.defaultUser') + u.numeric_id : t('profile.defaultUser'));
    var idShow = u.numeric_id || u.numericId || u.id || '';
    var avatarUrl = u.avatar_url || u.avatarUrl || '';
    var bio = u.bio || '';
    var credits = u.credits || u.points || 0;
    var rating = t('common.none');
    var tokens = 0;
    var calls = 0;
    var email = u.email || '';
    var createdAt = u.created_at ? new Date(u.created_at).toLocaleString('zh-CN') : '-';
    try {
      var pr = await api('/api/profile?userId=' + encodeURIComponent(userId));
      if (pr && pr.ok && pr.profile) {
        var p = pr.profile;
        // 过滤本地默认名称。用户+nid"模式），避免覆盖真实姓名
        if (p.display_name && !/^用户\d+$/.test(p.display_name)) name = p.display_name;
        idShow = p.numeric_id || p.id || idShow;
        avatarUrl = p.avatar_url || avatarUrl;
        bio = p.bio || bio;
        email = p.email || email;
        createdAt = p.created_at ? new Date(p.created_at).toLocaleString('zh-CN') : createdAt;
        credits = pr.credits || 0;
        if (pr.ratings && pr.ratings.avgRating) rating = t('profile.starUnit', {n: Number(pr.ratings.avgRating).toFixed(1)});
        if (pr.ratings && pr.ratings.count) rating += t('profile.ratingCount', {n: pr.ratings.count});
        if (pr.usage) { tokens = pr.usage.totalTokens || 0; calls = pr.usage.calls || 0; }
      }
    } catch(e) {}
    var el;
    el = document.getElementById('pcAvatar'); if (el) { if (avatarUrl) { el.style.backgroundImage = 'url(' + esc(avatarUrl) + ')'; el.style.backgroundSize = 'cover'; } el.textContent = avatarUrl ? '' : esc((name[0]||'U').toUpperCase()); }
    el = document.getElementById('pcName'); if (el) el.textContent = name;
    el = document.getElementById('pcId'); if (el) el.textContent = 'ID: ' + esc(String(idShow));
    el = document.getElementById('pdName'); if (el) el.textContent = name;
    el = document.getElementById('pdId'); if (el) el.textContent = esc(String(idShow));
    el = document.getElementById('pdEmail'); if (el) el.textContent = esc(email || t('profile.notSet'));
    // v2.4.0: 钱包余额（USD/CNY）
    el = document.getElementById('pdRating'); if (el) el.textContent = rating;
    el = document.getElementById('pdUsage'); if (el) el.textContent = t('profile.usageLine', {tokens: Number(tokens).toLocaleString(), calls: Number(calls).toLocaleString()});
    el = document.getElementById('pdBio'); if (el) el.textContent = bio ? t('profile.bioPrefix') + esc(bio) : t('profile.noBio');
  } catch(e) { console.error('[loadProfileCard]', e); }
}


// ── 编辑资料 ──
async function editProfile() {
  var token = localStorage.getItem('authToken');
  if (!token) { toast(t('auth.loginFirst')); return; }
  // 获取当前用户 ID
  var userId = await getCurrentUserId();
  if (!userId) { toast(t('profile.noUserInfo')); return; }
  // 获取当前资料
  var curName = '', curBio = '';
  try {
    var pr = await api('/api/profile?userId=' + encodeURIComponent(userId));
    if (pr && pr.ok && pr.profile) {
      curName = pr.profile.display_name || '';
      curBio = pr.profile.bio || '';
    }
  } catch(e) {}
  // 弹出编辑。
  var newName = prompt(t('profile.enterNewName'), curName);
  if (newName === null) return;
  var newBio = prompt(t('profile.enterBio'), curBio);
  if (newBio === null) return;
  try {
    var r = await api('/api/profile', 'PUT', { userId: userId, displayName: newName, bio: newBio });
    if (r && r.ok) {
      toast(t('profile.updated'));
      loadProfileCard();
    } else {
      toast('⚠' + t('err.updateFail') + ': ' + (r?.error || t('err.unknown')));
    }
  } catch(e) { toast('⚠' + t('err.updateFail') + ': ' + e.message); }
}

// ── 上传头像 ──
function uploadAvatar() {
  var token = localStorage.getItem('authToken');
  if (!token) { toast(t('auth.loginFirst')); return; }
  var input = document.getElementById('avatarFileInput');
  if (input) input.click();
}
async function doUploadAvatar(input) {
  var file = input.files[0];
  if (!file) return;
  input.value = ''; // 重置以便下次可选同一文件
  var userId = await getCurrentUserId();
  if (!userId) { toast(t('profile.noUserInfo')); return; }
  // 校验文件类型
  if (!/^image\//.test(file.type)) { toast(t('profile.pickImage')); return; }
  if (file.size > 5 * 1024 * 1024) { toast(t('profile.imageTooLarge')); return; }
  var fd = new FormData();
  fd.append('file', file);
  fd.append('userId', userId);
  try {
    toast(t('common.uploading'));
    var token = localStorage.getItem('authToken');
    var res = await fetch('/api/profile/avatar', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token },
      body: fd
    });
    var data = await res.json();
    if (data && data.ok) {
      toast(t('profile.avatarOk'));
      loadProfileCard();
    } else {
      toast('⚠' + t('err.uploadFail') + ': ' + (data?.error || t('err.unknown')));
    }
  } catch(e) { toast('⚠' + t('err.uploadFail') + ': ' + e.message); }
}

// ── 个人中心弹窗 ──
function showProfileModal() {
  document.getElementById('profileOverlay').style.display = 'block';
  document.getElementById('profileModal').style.display = 'block';
  loadProfile();
}
function closeProfileModal() {
  document.getElementById('profileOverlay').style.display = 'none';
  document.getElementById('profileModal').style.display = 'none';
}
async function loadProfile() {
  const box = document.getElementById('profileContent');
  try {
    const token = localStorage.getItem('authToken');
    if (!token) { toast(t('auth.loginFirst')); return; }
    box.innerHTML = '<div style="text-align:center;color:var(--text3);padding:30px 0">' + t('common.loading') + '</div>';
    // ── 获取用户身份：本地引擎优先，失败回退云平台 ──
    let u = null, fromCloud = false;
    try {
      const r = await fetch('/api/auth/me', { headers: { 'Authorization': 'Bearer ' + token } });
      const d = await r.json();
      if (d.ok && d.user) u = d.user;
    } catch (e) { /* 本地不可。*/ }
    if (!u) {
      try {
        const cr = await platformApi('/api/user/me', 'GET');
        if (cr && cr.ok && cr.user) { u = cr.user; fromCloud = true; }
      } catch (e) { /* 云平台不可达 */ }
    }
    if (!u) {
      box.innerHTML = '<div style="text-align:center;color:var(--red);padding:30px 0">' + t('profile.loadUserFail') + '</div>';
      return;
    }
    const userId = u.id || u.sub || '';
    // ── 组装资料数据：本机 /api/profile 优先，云账号回退云平台──
    let name = u.display_name || u.username || t('profile.defaultUser'), idShow = userId, credits = 0, rating = t('common.none'), tokens = 0, calls = 0, createdAt = '-', status = t('profile.online'), ratingsHtml = '';
    let usageScope = 'global'; // 20261222: usage 统计口径
    let pr = null;
    if (!fromCloud) {
      try { pr = await api('/api/profile?userId=' + encodeURIComponent(userId)); } catch (e) {}
    }
    if (pr && pr.ok && pr.profile) {
      const p = pr.profile;
      // 过滤本地默认名称。用户+nid"模式），避免覆盖来自 /api/auth/me 的真实姓。
      if (p.display_name && !/^用户\d+$/.test(p.display_name)) name = p.display_name;
      idShow = p.numeric_id || p.id;
      credits = pr.credits || 0;
      rating = pr.ratings?.avgRating ? t('profile.starUnit', {n: Number(pr.ratings.avgRating).toFixed(1)}) : t('common.none');
      tokens = pr.usage?.totalTokens || 0;
      calls = pr.usage?.calls || 0;
      usageScope = pr.usageScope || 'global'; // 20261222: 'global' = 全局统计，非个人用量
      createdAt = new Date(p.created_at).toLocaleString('zh-CN');
      status = p.status === 'offline' ? t('profile.offline') : t('profile.online');
      if ((pr.ratings?.count || 0) > 0) {
        try {
          const rr = await api('/api/ratings?userId=' + encodeURIComponent(userId));
          if (rr.ok && rr.ratings.length > 0) {
            ratingsHtml = rr.ratings.map(rt =>
              '<div style="margin-bottom:4px;padding:4px;border-left:2px solid #faad14;font-size:12px">' + '⭐'.repeat(rt.rating) + ' ' + esc(rt.comment || '') + '</div>'
            ).join('');
          }
        } catch (e) {}
      }
    } else {
      // 云账号（本地无此用户）→ 从云平台拉取完整资料
      // 注意：云平台 /api/user/profile （/api/user/:id 路由遮蔽(404)，须用 /api/auth/me
      let cu = u;
      try {
        const cpr = await platformApi('/api/user/me', 'GET');
        if (cpr && cpr.ok && cpr.user) cu = cpr.user;
      } catch (e) { /* 用已有信息兜。*/ }
      name = cu.username || cu.display_name || cu.displayName || t('profile.defaultUser');
      idShow = cu.id || userId;
      credits = cu.points != null ? cu.points : 0;
      createdAt = cu.created_at ? new Date(cu.created_at).toLocaleString('zh-CN') : '-';
      status = cu.status === 'offline' ? t('profile.offline') : t('profile.online');
    }
    // ── 渲染个人中心卡片 ──
    const cell = 'background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:10px;text-align:center';
    const num = 'font-size:16px;font-weight:700;color:var(--accent)';
    const lab = 'font-size:10px;color:var(--text3);margin-top:2px';
    box.innerHTML =
      '<div style="text-align:center;margin-bottom:16px">' +
        '<div style="width:56px;height:56px;border-radius:50%;background:linear-gradient(135deg,#4a9eff,#4ade80);display:inline-flex;align-items:center;justify-content:center;font-size:24px;color:#fff">' + esc((name[0] || 'U').toUpperCase()) + '</div>' +
        '<div style="font-size:16px;font-weight:700;margin-top:8px">' + esc(name) + '</div>' +
        '<div style="font-size:11px;color:var(--text3)">ID: ' + esc(String(idShow)) + ' · ' + esc(status) + '</div>' +
      '</div>' +
      '<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:14px">' +
        '<div style="' + cell + '"><div style="' + num + '">' + Number(credits).toLocaleString() + '</div><div style="' + lab + '">' + t('profile.credits') + '</div></div>' +
        '<div style="' + cell + '"><div style="' + num + '">' + esc(rating) + '</div><div style="' + lab + '">' + t('profile.rating') + '</div></div>' +
        '<div style="' + cell + '"><div style="' + num + '">' + Number(tokens).toLocaleString() + '</div><div style="' + lab + '">' + t('profile.tokenUsage') + (usageScope === 'global' ? ' <span style="color:#f59e0b" title="该数字为引擎全局统计（所有用户合计），非你个人用量">ⓘ全局</span>' : '') + '</div></div>' +
        '<div style="' + cell + '"><div style="' + num + '">' + Number(calls).toLocaleString() + '</div><div style="' + lab + '">' + t('profile.callCount') + '</div></div>' +
      '</div>' +
      '<div style="font-size:11px;color:var(--text2);margin-bottom:12px">' + t('profile.registeredAt', {time: esc(createdAt)}) + '</div>' +
      (ratingsHtml ? '<div style="font-size:12px;color:var(--accent);margin-bottom:6px">' + t('profile.myRatings') + '</div>' + ratingsHtml : '');
  } catch (e) {
    box.innerHTML = '<div style="text-align:center;color:var(--red);padding:30px 0">' + t('err.loadFail') + ': ' + esc(e.message) + '</div>';
  }
}

// ── 群聊协作模式 ──
async function loadChatMode(chatId) {
  try {
    const d = await api('/api/chats/' + encodeURIComponent(chatId) + '/mode');
    var sel = document.getElementById('chatModeSelect');
    if (d.ok && sel) {
      var valid = Array.prototype.slice.call(sel.options).map(function(o){ return o.value; });
      sel.value = valid.indexOf(d.mode) >= 0 ? d.mode : 'free';
    }
  } catch(e) {}
}
let _modeSwitching = false;
async function setChatMode(mode) {
  if (!currentChat || _modeSwitching) return;
  var sel = document.getElementById('chatModeSelect');
  var prevMode = sel ? sel.value : null;
  _modeSwitching = true;
  if (sel) sel.disabled = true;
  try {
    await api('/api/chats/' + encodeURIComponent(currentChat) + '/mode', 'POST', { mode });
    var names = {free:t('mode.free'),route:t('mode.route'),debate:t('mode.debate'),chain:t('mode.chain'),roundtable:t('mode.roundtable'),vote:t('mode.vote'),brainstorm:t('mode.brainstorm'),auto:t('mode.auto')};
    toast(t('chat.collabMode', {mode: names[mode] || mode}));
  } catch(e) {
    if (sel && prevMode) sel.value = prevMode;
    toast('⚠' + t('err.setFail'));
  } finally {
    _modeSwitching = false;
    if (sel) sel.disabled = false;
  }
}


// ── 找回密码（2026-12-22: 改为 邮箱验证码 流程）──
//   1) 输入邮箱 → POST /api/auth/forgot-password（给已注册邮箱发 6 位码，未注册也回 200 防枚举）
//   2) 输入验证码 + 新密码 → POST /api/auth/reset-password { email, code, new_password }
async function showForgotPassword() {
  var email = document.getElementById('authUsername').value.trim() || prompt(t('auth.enterEmail'));
  if (!email || email.indexOf('@') < 0) return;
  try {
    await api('/api/auth/forgot-password', 'POST', { email: email });
  } catch(e) {
    document.getElementById('authMsg').innerHTML = '<span style="color:#ef4444">' + esc(e.message || t('err.sendFail')) + '</span>';
    return;
  }
  var code = prompt('请输入邮箱收到的 6 位验证码');
  if (!code || !code.trim()) return;
  var np = prompt('请输入新密码（至少 6 位）');
  if (!np || np.length < 6) {
    document.getElementById('authMsg').innerHTML = '<span style="color:#ef4444">密码至少6位</span>';
    return;
  }
  try {
    var r2 = await api('/api/auth/reset-password', 'POST', { email: email, code: code.trim(), new_password: np });
    if (r2 && r2.ok) {
      document.getElementById('authMsg').innerHTML = '<span style="color:#4ade80">' + (t('auth.resetOk') || '密码已重置，请重新登录') + '</span>';
    } else {
      document.getElementById('authMsg').innerHTML = '<span style="color:#ef4444">' + esc((r2 && r2.error) || t('err.fail')) + '</span>';
    }
  } catch(e) {
    document.getElementById('authMsg').innerHTML = '<span style="color:#ef4444">' + esc(e.message || t('err.fail')) + '</span>';
  }
}


// -- Workflow Editor: extracted to js/modules/workflow-editor.js (classic script, loaded before app.js) --

// ── Theme ──
// 页面内 6 套皮肤由 web/index.html / web/chat/index.html 的内联 <style> 用 body.theme-* 实现。
// style.css 里遗留的 [data-theme="light|ocean|warm|forest"] 是上一代主题的残留（配套的切换入口已删除），
// 若继续写 data-theme，root 与 body 两套变量会串味；这里统一走 body class 并主动清掉 data-theme。
const LINGXI_THEMES = ['dark', 'glass', 'light', 'retro', 'minimal', 'pink'];
function normalizeTheme(t) {
  return LINGXI_THEMES.indexOf(t) >= 0 ? t : 'dark';
}
function setTheme(t) {
  const name = normalizeTheme(t);
  document.documentElement.removeAttribute('data-theme');
  const body = document.body;
  if (body) {
    LINGXI_THEMES.forEach(function (n) { body.classList.remove('theme-' + n); });
    body.classList.add('theme-' + name);
  }
  document.querySelectorAll('.theme-switch button[data-theme]').forEach(function (b) {
    b.classList.toggle('active', b.getAttribute('data-theme') === name);
  });
  try { localStorage.setItem('theme', name); } catch (e) { /* 隐私模式/配额满时忽略 */ }
}
function applyTheme(t) {
  setTheme(t);
}
checkAuthStatus();
let savedTheme = 'dark';
try { savedTheme = normalizeTheme(localStorage.getItem('theme')); } catch (e) { /* ignore */ }
applyTheme(savedTheme);

// ── Admin Panel ──
function toggleAdmin(force) {
  const panel = document.getElementById('adminPanel');
  const overlay = document.getElementById('adminOverlay');
  const isOpen = panel.classList.contains('open');
  const show = typeof force === 'boolean' ? force : !isOpen;
  panel.classList.toggle('open', show);
  overlay.classList.toggle('open', show);
  if (show) refreshAllAdmin();
}
async function refreshAllAdmin() {
  adminHealth(); adminAgents(); adminSessions(); adminSubAgents(); adminCron(); adminMCP(); adminPlugins(); loadApprovals(); loadVoiceStatus(); loadPromptAgentSelect();
  refreshStatusBar(); refreshAdminVersion();
}
let _statusRetryTimer = null;
function _cancelStatusRetry() { if (_statusRetryTimer) { clearTimeout(_statusRetryTimer); _statusRetryTimer = null; } }
function _scheduleStatusRetry() {
  if (_statusRetryTimer) return;
  // v2.0.35: 引擎启动中/重启时 API 会短暂不可达；3 秒后自动复查，恢复后红色标记自动消失
  _statusRetryTimer = setTimeout(function () { _statusRetryTimer = null; refreshStatusBar(); }, 3000);
}
async function refreshStatusBar() {
  try {
    const h = await api('/api/health');
    const aEl = document.getElementById('apiHealth');
    if (!aEl) return;
    const healthy = h.status === 'ok';
    aEl.textContent = healthy ? t('status.apiOk') : '⚠' + (h.status || t('admin.abnormal'));
    aEl.className = healthy ? 'ok' : 'err';
    if (healthy) _cancelStatusRetry(); else _scheduleStatusRetry();
  } catch(e) {
    const aEl = document.getElementById('apiHealth');
    if (aEl) { aEl.textContent = t('status.apiDown'); aEl.className = 'err'; aEl.title = e.message || ''; }
    _scheduleStatusRetry();
  }
  try {
    const agents = await api('/api/agents');
    const scEl = document.getElementById('sessionCount'); if (scEl) scEl.textContent = agents.agents ? agents.agents.length : '-';
  } catch(e){}
  try {
    const cron = await api('/api/cron');
    const tcEl = document.getElementById('taskCount'); if (tcEl) tcEl.textContent = (cron.jobs||[]).length;
  } catch(e){}
  try {
    const d = await api('/api/providers');
    const models = d.models || [];
    const mcEl = document.getElementById('modelCount'); if (mcEl) mcEl.textContent = models.length || '-';
    const hSel = document.getElementById('headerModelSelect');
    // 路由开启时显示实际生效的回复模型，避免显示写死的默认模。
    let curModel = hSel && hSel.value ? hSel.value : (models[0]?.id || '');
    if (document.getElementById('routeEnabled')?.checked && document.getElementById('replyModelSelect')?.value) {
      curModel = document.getElementById('replyModelSelect').value;
    }
    const cmdEl = document.getElementById('currentModelDisplay'); if (cmdEl) cmdEl.textContent = curModel ? '🧠 ' + (curModel.split('/').pop() || curModel) : '';
  } catch(e){}
  const wsEl = document.getElementById('wsState');
  if (!wsEl) return;
  if (ws && ws.readyState === 1) { wsEl.textContent = t('status.wsConnected'); wsEl.className = 'ok'; }
  else { wsEl.textContent = t('status.wsNotConnected'); wsEl.className = 'err'; }
}
async function adminHealth() {
  try {
    const d = await api('/api/health');
    document.getElementById('adminHealthOut').textContent = JSON.stringify(d, null, 2);
  } catch(e) { document.getElementById('adminHealthOut').textContent = '⚠' + e.message; }
}

async function loadLogs() {
  const out = document.getElementById('logsOut');
  if (!out) return;
  out.textContent = t('common.loading');
  try {
    const d = await api('/api/logs?limit=200');
    if (!d.ok) { out.textContent = '⚠' + _errMsg(d, t('err.loadFail')); return; }
    const lines = d.lines || [];
    out.textContent = lines.length ? lines.join('\n') : t('admin.noLogs');
    out.scrollTop = out.scrollHeight;
  } catch(e) { out.textContent = '⚠' + (e.message || t('err.networkError')); }
}

// ── 一键升。──
async function doUpdate() {
  const stat = document.getElementById('updateStatus');
  if (!confirm(t('admin.confirmUpdate'))) return;
  if (stat) stat.textContent = t('admin.updating');
  try {
    const d = await api('/api/update', 'POST');
    if (d.ok) {
      if (stat) stat.textContent = t('admin.updateTriggered');
      toast(t('admin.updateStarted'));
      // 10 秒后刷新页面
      setTimeout(function(){ location.reload(); }, 10000);
    } else {
      if (stat) stat.textContent = '⚠' + _errMsg(d, t('admin.updateFail'));
      toast('⚠' + t('admin.updateFail') + ': ' + _errMsg(d, t('err.unknown')));
    }
  } catch(e) {
    if (stat) stat.textContent = '⚠' + (e.message || t('err.networkError'));
  }
}

// 管理面板打开时刷新版本号
function refreshAdminVersion() {
  var v = document.getElementById('adminVerTag');
  var vt = document.getElementById('verTag');
  if (v && vt) v.textContent = vt.textContent;
}

// ── 实例组网 (Instance Mesh) ──
async function loadMesh() {
  const statusEl = document.getElementById('meshStatus');
  const peersEl = document.getElementById('meshPeers');
  const sel = document.getElementById('meshPeerSelect');
  if (!statusEl) return;
  statusEl.textContent = t('common.loading');
  try {
    const st = await api('/api/mesh/status');
    if (!st.enabled) {
      statusEl.innerHTML = '<span style="color:var(--text3)">' + t('admin.meshDisabled') + '</span>';
      peersEl.textContent = '';
      sel.innerHTML = '<option value="">' + t('admin.selectInstance') + '</option>';
      return;
    }
    const dot = st.connected ? '<span style="color:#4ade80">' + t('admin.meshConnected') + '</span>' : '<span style="color:#ef4444">' + t('admin.meshNotConnected') + '</span>';
    statusEl.innerHTML = dot + ' <span style="color:var(--text3)">' + esc(st.instanceId) + '</span><br><span style="color:var(--text3);font-size:10px">' + esc(st.lanIp || '') + ' @ ' + esc(st.platformUrl || '') + '</span>';
    const d = await api('/api/mesh/peers');
    const peers = d.instances || [];
    if (d.disabled) { peersEl.textContent = t('admin.meshNoPlatform'); }
    else if (!peers.length) { peersEl.textContent = t('admin.meshNoPeers'); }
    else {
      peersEl.innerHTML = peers.map(function(p){
        return '<div style="padding:3px 0;border-bottom:1px solid var(--border)">🟢 ' + esc(p.instanceId) + ' <span style="color:var(--text3);font-size:10px">' + esc(p.lanIp||'') + ':' + (p.port||'') + ' · ' + (p.agents?p.agents.length:0) + ' AI</span></div>';
      }).join('');
    }
    sel.innerHTML = '<option value="">' + t('admin.selectInstance') + '</option>' + peers.map(function(p){
      return '<option value="' + esc(p.instanceId) + '">' + esc(p.instanceId) + '</option>';
    }).join('');
  } catch(e) { statusEl.textContent = '⚠' + (e.message || t('err.networkError')); }
}

async function sendMeshMsg() {
  const sel = document.getElementById('meshPeerSelect');
  const input = document.getElementById('meshMsgInput');
  const toInstance = sel.value;
  const content = (input.value || '').trim();
  if (!toInstance) { toast(t('admin.selectInstanceFirst')); return; }
  if (!content) { toast(t('admin.enterMessage')); return; }
  try {
    const d = await api('/api/mesh/send', 'POST', { toInstance: toInstance, content: content });
    if (d.ok) { toast(t('admin.sentTo', {inst: toInstance})); input.value = ''; }
    else toast(t('admin.sendFailOffline'));
  } catch(e) { toast('⚠' + (e.message || t('err.sendFail'))); }
}

// ── Token 时间线渲染（30。24小时 柱状图）──
function renderUsageTimeline(items, keyField, title) {
  var max = Math.max.apply(null, items.map(function(i){ return i.totalTokens; }).concat([1]));
  var bars = items.map(function(i) {
    var h = i.totalTokens > 0 ? Math.max(3, Math.round(i.totalTokens / max * 56)) : 2;
    var label = i[keyField] + ": " + i.totalTokens.toLocaleString() + " tokens / " + i.calls + t('admin.timesUnit');
    var color = i.totalTokens > 0 ? 'var(--accent)' : 'rgba(255,255,255,.08)';
    return '<div title="' + esc(label) + '" style="flex:1;min-width:2px;height:' + h + 'px;background:' + color + ';border-radius:2px 2px 0 0"></div>';
  }).join('');
  var total = items.reduce(function(a, i){ return a + i.totalTokens; }, 0);
  return '<div style="margin-top:8px"><b>' + title + '</b> <span style="color:var(--text3);font-size:10px">共 ' + total.toLocaleString() + ' tokens</span>' +
    '<div style="display:flex;align-items:flex-end;gap:2px;height:60px;padding:6px 4px 2px;background:rgba(0,0,0,.25);border-radius:6px;margin-top:4px">' + bars + '</div></div>';
}
async function loadUsage() {
  try {
    const d = await api('/api/usage');
    if (!d.ok) return;
    const s = d.stats;
    let html = '';
    html += '<div style="margin-bottom:8px;padding:6px;background:rgba(0,0,0,.3);border-radius:6px">';
    html += '<b>' + t('admin.total') + '</b>: ' + s.total.calls + ' ' + t('admin.callsUnit') + ' | ' + s.total.totalTokens.toLocaleString() + ' tokens<br>';
    html += t('admin.input') + ' ' + s.total.promptTokens.toLocaleString() + ' / ' + t('admin.output') + ' ' + s.total.completionTokens.toLocaleString() + '<br>';
    html += t('admin.recent1h') + ': ' + s.recent1h.calls + ' ' + t('admin.timesUnit') + ' / ' + s.recent1h.totalTokens.toLocaleString() + ' tokens<br>';
    html += t('admin.recent24h') + ': ' + s.recent24h.calls + ' ' + t('admin.timesUnit') + ' / ' + s.recent24h.totalTokens.toLocaleString() + ' tokens';
    html += '</div>';
    if (Object.keys(s.byModel).length > 0) {
      html += '<div style="margin-top:6px"><b>' + t('admin.byModel') + '</b></div>';
      for (const [model, m] of Object.entries(s.byModel)) {
        html += '<div>' + model + ': ' + m.calls + t('admin.timesUnit') + ' / ' + m.totalTokens.toLocaleString() + ' tokens</div>';
      }
    }
    if (Object.keys(s.byType).length > 0) {
      html += '<div style="margin-top:6px"><b>' + t('admin.byType') + '</b></div>';
      const typeNames = { tool: t('admin.typeTool'), reply: t('admin.typeReply'), compaction: t('admin.typeCompaction'), summary: t('admin.typeSummary'), reflection: t('admin.typeReflection') };
      for (const [type, item] of Object.entries(s.byType)) {
        html += '<div>' + (typeNames[type]||type) + ': ' + item.calls + t('admin.timesUnit') + ' / ' + item.totalTokens.toLocaleString() + ' tokens</div>';
      }
    }
    // ── 时间线：每日(30。 + 每小。24小时) ──
    if (Array.isArray(s.daily) && s.daily.length) {
      html += renderUsageTimeline(s.daily, 'date', t('admin.dailyTimeline'));
    }
    if (Array.isArray(s.hourly) && s.hourly.length) {
      html += renderUsageTimeline(s.hourly, 'hour', t('admin.hourlyTimeline'));
    }
    document.getElementById('usageStats').innerHTML = html || t('admin.noData');
  } catch(e) { document.getElementById('usageStats').innerHTML = '<span style="color:#f44">Error: ' + esc(e.message) + '</span>'; }
}

// ── 反向提问：AI 针对目标提澄清问题（含多选表。+ 继续反问。──
async function askAIAboutGoal(goalId, title) {
  _currentAskGoalId = goalId;
  if (!currentChat) { toast('⚠' + t('chat.selectChatFirst')); return; }
  try {
    toast(t('admin.aiAnalyzing'));
    const extra = (typeof title === 'string' && (title.includes(';') || title.includes('自定义'))) ? title : '';
    const d = await api('/api/goals/' + encodeURIComponent(goalId) + '/ask', 'POST', { chatId: currentChat, extra: extra });
    if (d.ok) {
      toast(t('admin.aiAskSent'));
    } else {
      toast('⚠' + _errMsg(d, t('err.askFail')));
    }
  } catch(e) { toast('⚠' + e.message); }
}

// 兼容旧调用名

// ── 目标反向提问 -> 选项表单渲染 ──
// AI 回复中包。Q:/A:/B:/C: 格式时，自动在消息下方插入多选表。
function renderGoalQAForm(content, msgEl, chatId) {
  var questions = [];
  var currentQ = null;
  var clines = content.split('\n');
  for (var i = 0; i < clines.length; i++) {
    var line = clines[i].trim();
    var qm = line.match(/^Q:?\s*(.+)/);
    var am = line.match(/^([A-C]):?\s*(.+)/);
    if (qm) { currentQ = { q: qm[1], opts: [] }; questions.push(currentQ); }
    else if (am && currentQ) { currentQ.opts.push({ key: am[1], text: am[2] }); }
  }
  if (questions.length === 0) return;

  var html = '<div style="margin:8px 0 8px 48px;padding:12px;background:var(--bg2);border-radius:8px;border:1px solid var(--border)" data-goal-id="' + esc(_currentAskGoalId || '') + '">';
  html += '<div style="font-weight:bold;margin-bottom:8px;color:var(--accent)">' + t('admin.refineTitle') + '</div>';
  for (var qi = 0; qi < questions.length; qi++) {
    var q = questions[qi];
    html += '<div style="margin-bottom:8px"><div style="font-size:12px;color:var(--text2);margin-bottom:4px">' + esc(q.q) + '</div>';
    for (var oi = 0; oi < q.opts.length; oi++) {
      var o = q.opts[oi];
      var cbId = 'ga-' + qi + '-' + oi + '-' + Date.now();
      html += '<label style="display:block;font-size:12px;cursor:pointer;padding:2px 0"><input type="checkbox" id="' + cbId + '" style="margin-right:4px">' + esc(o.text) + '</label>';
    }
    html += '</div>';
  }
  // 自定义输。
  html += '<div style="margin-bottom:8px"><div style="font-size:12px;color:var(--text2);margin-bottom:4px">' + t('admin.customExtra') + '</div>';
  html += '<input type="text" style="width:90%;font-size:12px;padding:4px 6px;border:1px solid var(--border);border-radius:4px;background:var(--bg3);color:var(--text)" placeholder="' + t('admin.extraPh') + '"></div>';
  html += '<div style="margin-top:10px;display:flex;gap:6px;flex-wrap:wrap">';
  html += '<button class="btn" style="font-size:11px;background:var(--green);color:#fff" onclick="applyGoalRefine(this,\'refine\')">' + t('admin.refineBtn') + '</button>';
  html += '<button class="btn" style="font-size:11px" onclick="applyGoalRefine(this,\'criteria\')">' + t('admin.criteriaBtn') + '</button>';
  html += '<button class="btn" style="font-size:11px" onclick="applyGoalRefine(this,\'create\')">' + t('admin.newGoalBtn') + '</button>';
  html += '</div></div>';
  html += '<button class="btn" style="font-size:11px;margin-left:48px" onclick="continueReverseAsk(this)">' + t('admin.continueAskBtn') + '</button>';

  var wrapper = document.createElement('div');
  wrapper.innerHTML = html;
  msgEl.parentNode.insertBefore(wrapper, msgEl.nextSibling);
}

// ── 多选表单按钮：完善/加入验收/生成新目。──
function applyGoalRefine(btn, action) {
  var form = btn.closest('div');
  while (form && !form.querySelector('input[type=checkbox]')) form = form.parentElement;
  if (!form) return;
  var checks = form.querySelectorAll('input[type=checkbox]:checked');
  if (!checks.length) { toast(t('admin.checkOneAtLeast')); return; }
  var selections = [];
  checks.forEach(function(c) { selections.push(c.parentElement.textContent.trim()); });
  // 也收集自定义输入
  form.querySelectorAll('input[type=text]').forEach(function(inp) { if (inp.value.trim()) selections.push(t('admin.customPrefix') + inp.value.trim()); });

  var goalId = form.getAttribute('data-goal-id') || _currentAskGoalId;
  if (!goalId) { var ri = document.querySelector('#rightGoalsList .goal-item'); if (ri) goalId = ri.getAttribute('data-goal-id'); }
  if (!goalId) { toast(t('admin.goalNotFound')); return; }

  api('/api/goals/' + goalId + '/refine', 'POST', { selections: selections, action: action }).then(function(d) {
    if (d.ok) {
      toast('⚠' + (action === 'create' ? t('admin.goalCreated') : action === 'criteria' ? t('admin.criteriaAdded') : t('admin.goalRefined')));
      if (typeof loadRightGoals === 'function') loadRightGoals();
    } else toast('⚠' + _errMsg(d, t('err.operationFail')));
  }).catch(function(e) { toast('⚠' + e.message); });
}

// ── 继续反问：带已选上下文再次向AI提问 ──
function continueReverseAsk(btn) {
  var form = btn.closest('div');
  while (form && !form.querySelector('input[type=checkbox]')) form = form.parentElement;
  if (!form) return;
  var goalId = form.getAttribute('data-goal-id') || _currentAskGoalId;
  if (!goalId) { toast(t('admin.goalNotFound')); return; }
  var context = [];
  form.querySelectorAll('input[type=checkbox]:checked').forEach(function(c) { context.push(c.parentElement.textContent.trim()); });
  form.querySelectorAll('input[type=text]').forEach(function(inp) { if (inp.value.trim()) context.push(t('admin.customPrefix') + inp.value.trim()); });
  var extra = context.length ? context.join('; ') : '';
  toast(t('admin.askingMore'));
  askAIAboutGoal(goalId, extra);
}
async function adminAgents() {
  try {
    const d = await api('/api/agents');
    const agents = d.agents || [];
    const out = document.getElementById('adminAgentsOut');
    if (!out) return;
    // 20261222: 原实现 JSON.stringify(...).slice(0,600) 只显示第一条，多个 Agent 全被截断。
    // 改成可滚动的渲染列表：每条显示 名称 / 模型 / id，点一下看完整 JSON。
    if (!agents.length) { out.textContent = '(无 Agent)'; return; }
    out.innerHTML = '';
    out.style.cssText = 'max-height:220px;overflow:auto;font-size:11px;line-height:1.5;margin:0;white-space:normal';
    agents.forEach(function(a){
      const row = document.createElement('div');
      row.style.cssText = 'padding:3px 0;border-bottom:1px solid var(--border);cursor:pointer';
      row.title = '点击查看完整配置';
      row.textContent = (a.displayName || a.id) + ' · ' + (a.model || 'default') + ' · ' + a.id;
      row.onclick = function(){
        out.style.whiteSpace = 'pre-wrap';
        out.textContent = JSON.stringify(a, null, 2);
      };
      out.appendChild(row);
    });
  } catch(e) { document.getElementById('adminAgentsOut').textContent = '⚠' + e.message; }
}
async function adminSessions() {
  try {
    const d = await api('/api/sessions');
    document.getElementById('adminSessionsOut').textContent = JSON.stringify(d, null, 2).slice(0, 600);
  } catch(e) { document.getElementById('adminSessionsOut').textContent = '⚠' + e.message; }
}
async function adminSubAgents() {
  try {
    const d = await api('/api/subagents');
    document.getElementById('adminSubOut').textContent = JSON.stringify(d.tasks || d, null, 2).slice(0, 600);
  } catch(e) { document.getElementById('adminSubOut').textContent = '⚠' + e.message; }
}
async function adminCron() {
  try {
    const d = await api('/api/cron');
    const jobs = d.jobs || [];
    const el = document.getElementById('adminCronOut');
    if (!jobs.length) { el.innerHTML = '<span style="color:var(--text3);font-size:12px">' + t('admin.noCronShort') + '</span>'; return; }
    el.innerHTML = jobs.map(j => {
      const name = j.name || j.id || t('common.unnamed');
      const expr = j.schedule?.expr || j.schedule || '-';
      const next = j.nextRun ? new Date(j.nextRun).toLocaleString() : '-';
      return '<div style="padding:6px 0;border-bottom:1px solid var(--border);font-size:12px">' +
        '• <b>' + esc(name) + '</b>' +
        ' <span style="color:var(--text3)">' + esc(String(expr)) + '</span>' +
        ' <span style="color:var(--text3);font-size:10px">' + t('admin.nextRunShort', {time: next}) + '</span>' +
        '<span style="float:right">' +
          '<button class="btn-sm" onclick="removeCron(\'' + esc(j.id) + '\')" style="color:var(--red);border-color:var(--red);padding:1px 6px;font-size:10px">' + t('admin.cronDeleteBtn') + '</button>' +
        '</span></div>';
    }).join('');
  } catch(e) { document.getElementById('adminCronOut').textContent = '⚠' + e.message; }
}
function showAddCron() { document.getElementById('addCronForm').classList.toggle('hidden'); }
async function removeCron(id) {
  if (!confirm(t('admin.confirmDeleteCron'))) return;
  try {
    const d = await api('/api/cron/' + encodeURIComponent(id), 'DELETE');
    if (!d.ok) { toast('⚠' + _errMsg(d, t('err.deleteFail'))); return; }
    toast(t('common.deleted'));
    adminCron();
  } catch(e) { toast('⚠' + e.message); }
}
async function addCron() {
  const name = document.getElementById('cronName').value.trim();
  const expr = document.getElementById('cronExpr').value.trim();
  const tz = document.getElementById('cronTz').value.trim();
  let payload;
  try { payload = JSON.parse(document.getElementById('cronPayload').value); } catch(e) { toast(t('admin.payloadJsonError')); return; }
  if (!name || !expr) { toast(t('admin.nameExprRequired')); return; }
  try {
    const d = await api('/api/cron', 'POST', { name, schedule: { kind: 'cron', expr, tz }, payload });
    toast(t('admin.cronCreated')); document.getElementById('addCronForm').classList.add('hidden'); adminCron();
  } catch(e) { toast('⚠' + t('err.fail') + ': ' + e.message); }
}
async function adminMCP() {
  try {
    const d = await api('/api/mcp/servers');
    document.getElementById('adminMCPOut').textContent = JSON.stringify(d.servers || d, null, 2).slice(0, 600);
  } catch(e) { document.getElementById('adminMCPOut').textContent = '⚠' + e.message; }
}
function showAddMCP() { document.getElementById('addMCPForm').classList.toggle('hidden'); }
async function addMCP() {
  const name = document.getElementById('mcpName').value.trim();
  const cmd = document.getElementById('mcpCmd').value.trim();
  const argsStr = document.getElementById('mcpArgs').value.trim();
  if (!name || !cmd) { toast(t('admin.nameCmdRequired')); return; }
  const args = argsStr ? argsStr.split(',').map(s=>s.trim()) : [];
  try {
    const d = await api('/api/mcp/servers', 'POST', { id: name, name, command: cmd, args });
    toast(t('admin.mcpAdded')); document.getElementById('addMCPForm').classList.add('hidden'); adminMCP();
  } catch(e) { toast('⚠' + t('err.fail') + ': ' + e.message); }
}
async function adminPlugins() {
  try {
    const d = await api('/api/plugins');
    document.getElementById('adminPluginsOut').textContent = JSON.stringify(d.plugins || d, null, 2).slice(0, 600);
  } catch(e) { document.getElementById('adminPluginsOut').textContent = '⚠' + e.message; }
}
// ── Utility ──
// ── V5 语音录制 ──
let mediaRecorder = null, audioChunks = [], recordingStream = null, recordingTimer = null, recordingStart = 0;
function startRecording() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { toast(t('err.recordUnsupported')); return; }
  navigator.mediaDevices.getUserMedia({ audio: true }).then(stream => {
    recordingStream = stream;
    audioChunks = [];
    const mime = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : 'audio/mpeg';
    mediaRecorder = new MediaRecorder(stream, { mimeType: mime });
    mediaRecorder.ondataavailable = e => { if (e.data.size > 0) audioChunks.push(e.data); };
    mediaRecorder.onstop = () => {
      const blob = new Blob(audioChunks, { type: mime });
      const reader = new FileReader();
      reader.onload = async () => {
        const base64 = reader.result.split(',')[1];
        // 上传音频文件
        const fd = new FormData();
        fd.append('file', blob, 'voice.' + (mime.includes('webm') ? 'webm' : 'mp3'));
        try {
          var vToken = localStorage.getItem('authToken');
          var vHeaders = {};
          if (vToken) vHeaders['Authorization'] = 'Bearer ' + vToken;
          const res = await fetch('/api/upload', { method: 'POST', headers: vHeaders, body: fd });
          const data = await res.json();
          if (data.ok && ws && ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'message', chatId: currentChat || 'chat-demo-1', content: data.url, fileType: 'voice', duration: Math.ceil((Date.now() - recordingStart) / 1000) }));
          }
        } catch(e) { toast(t('err.voiceUploadFail')); }
      };
      reader.readAsDataURL(blob);
      stream.getTracks().forEach(tr => tr.stop());
    };
    mediaRecorder.start();
    recordingStart = Date.now();
    const btn = document.getElementById('recordBtn');
    btn.classList.add('recording');
    recordingTimer = setInterval(() => {
      const sec = Math.ceil((Date.now() - recordingStart) / 1000);
      if (sec >= 60) stopRecording();
    }, 1000);
  }).catch(e => { toast(t('err.micFail')); });
}
function stopRecording() {
  if (mediaRecorder && mediaRecorder.state === 'recording') mediaRecorder.stop();
  if (recordingTimer) { clearInterval(recordingTimer); recordingTimer = null; }
  const btn = document.getElementById('recordBtn');
  if (btn) btn.classList.remove('recording');
}

// ── V5 收件。审批/技。渠道面板 ──
function toggleInbox() {
  const p = document.getElementById('inboxPanel');
  if (!p) return;
  p.classList.toggle('open');
  if (p.classList.contains('open')) loadInbox();
}
async function loadInbox() {
  try {
    const d = await api('/api/inbox');
    const items = d.items || [];
    const list = document.getElementById('inboxList');
    if (!list) return;
    list.innerHTML = !items.length ? '<div style="color:#555;font-size:12px;padding:8px">' + t('inbox.none') + '</div>' :
      items.map(i => '<div style="padding:8px;border-bottom:1px solid var(--border);cursor:pointer" onclick="readInbox(\'' + i.id + '\')"><div style="font-size:12px;color:' + (i.read ? 'var(--text3)' : 'var(--text)') + '">' + (i.read ? '⚪' : '🔵') + ' [' + i.type + '] ' + esc(i.title) + '</div><div style="font-size:11px;color:var(--text3)">' + new Date(i.createdAt).toLocaleString('zh-CN') + '</div></div>').join('');
    const badge = document.getElementById('inboxBadge');
    if (badge) { badge.textContent = d.unread || 0; badge.style.display = d.unread ? 'inline-flex' : 'none'; }
  } catch(e) {}
}
async function readInbox(id) {
  try { await api('/api/inbox/' + id + '/read', 'POST'); loadInbox(); } catch(e) {}
}

// 修改 handleMessage 增加通知
const _origHandleMessage = window.handleMessage;
window.handleMessage = function(msg) {
  try { _origHandleMessage(msg); } catch(e) { console.error('[handleMessage]', e); }
  if (msg.type === 'message.new' && msg.chatId !== currentChat && document.hidden) {
    showNotification(t('notify.appName'), (msg.senderName || msg.senderId || t('chat.newMessage')) + ': ' + (msg.content || '').slice(0, 50));
  }
};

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

async function lanShowCreateGroup() {
  const name = prompt(t('social.groupNamePh'), t('social.defaultGroupName'));
  if (!name) return;
  lanResetPickerMode();
  // 动态弹出多选勾选面板：列出邻居用户 + 好友，勾选即可，不用手输数字ID
  showLanMemberPicker(name);
}

// ── LAN 建群成员多选面。──
var _lanPickerName = null;
function showLanMemberPicker(name) {
  _lanPickerName = name;
  var old = document.getElementById('lanPickerWrap');
  if (old) old.remove();
  var wrap = document.createElement('div');
  wrap.id = 'lanPickerWrap';
  wrap.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.6);z-index:9999;display:flex;align-items:center;justify-content:center';
  wrap.innerHTML = '<div style="background:#1e1f26;border:1px solid #333;border-radius:10px;width:480px;max-width:92vw;max-height:80vh;display:flex;flex-direction:column">' +
    '<div style="padding:12px 16px;border-bottom:1px solid #333;font-size:14px;font-weight:600">👥 选择群成员（勾选，可多选）</div>' +
    '<div style="padding:8px 14px;border-bottom:1px solid #2a2a33;display:flex;gap:6px;align-items:center">' +
      '<input id="lanPickerQuery" placeholder="搜昵称或数字 ID，把别人拉进群" ' +
        'onkeydown="if(event.key===\'Enter\'){event.preventDefault();lanPickerSearch();}" ' +
        'style="flex:1;min-width:0;background:#15161c;border:1px solid #333;border-radius:6px;color:#e8eaf6;font-size:12px;padding:6px 9px;outline:none">' +
      '<button class="btn-sm" onclick="lanPickerSearch()">🔍 搜索</button>' +
    '</div>' +
    '<div id="lanPickerSearchResult" style="max-height:180px;overflow-y:auto;border-bottom:1px solid #2a2a33"></div>' +
    '<div id="lanPickerList" style="flex:1;overflow-y:auto;padding:6px 0;min-height:120px"></div>' +
    '<div style="padding:10px 16px;border-top:1px solid #333;display:flex;align-items:center;gap:8px;flex-wrap:wrap">' +
    '<button class="btn-sm" onclick="lanPickerAll(true)">全选</button>' +
    '<button class="btn-sm" onclick="lanPickerAll(false)">' + t('common.clear') + '</button>' +
    '<span id="lanPickerCount" style="flex:1;font-size:12px;color:#999"></span>' +
    '<button class="btn-sm btn-accept" id="lanPickerCreateBtn" onclick="lanPickerSubmit()">＋ 创建群组</button>' +
    '<button class="btn-sm" onclick="hideLanPicker()">' + t('common.cancel') + '</button>' +
    '</div></div>';
  wrap.addEventListener('click', function(e) { if (e.target === wrap) hideLanPicker(); });
  document.body.appendChild(wrap);
  loadLanPickerList();
}
function hideLanPicker() { var w = document.getElementById('lanPickerWrap'); if (w) w.remove(); _lanPickerName = null; _lanPickerMode = 'create'; _lanInviteGroupId = null; }
// 公开部署（单实例几千~几万用户）：除邻居/好友外，还要能搜到本服务器上的任意注册用户，
// 否则「所有人都能建群聊天」只在局域网内成立。
async function lanPickerSearch() {
  var q = (document.getElementById('lanPickerQuery') || {}).value || '';
  q = String(q).trim();
  var c = document.getElementById('lanPickerSearchResult');
  if (!c) return;
  if (!q) { c.innerHTML = ''; return; }
  c.innerHTML = '<div style="padding:6px 14px;color:#888;font-size:11px">' + t('common.loading') + '</div>';
  try {
    var d = await api('/api/lan/search?q=' + encodeURIComponent(q), 'GET');
    var list = (d && d.results) || [];
    var myId = String(lanMyId());
    // FIX-20261220-group-member-alias: 只有本服务器用户才用数字号判自己，远端用户数字号可能与本机相同
    list = list.filter(function(u){ if (u.isSelf) return false; if (u.instanceId) return true; return String(u.numericId) !== myId; });
    if (!list.length) { c.innerHTML = '<div style="padding:6px 14px;color:#888;font-size:11px">没搜到用户（让对方把数字 ID 告诉你再搜）</div>'; return; }
    c.innerHTML = list.slice(0, 30).map(function(u){
      var nid = String(u.numericId);
      // 远端用户用跨实例别名，本服务器用户用数字号
      var sRef = (u.instanceId && u.userId) ? ('xlan:' + u.instanceId + ':' + u.userId) : nid;
      return '<label style="display:flex;align-items:center;gap:8px;padding:7px 16px;border-bottom:1px solid #222;cursor:pointer">' +
        '<input type="checkbox" class="lanPickerCb2" value="' + esc(sRef) + '" onchange="lanPickerSyncSearch(this)">' +
        '<span style="font-size:13px;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">👤 ' + esc(u.displayName || nid) + ' #' + esc(nid) + '</span></label>';
    }).join('');
  } catch (e) { c.innerHTML = '<div style="padding:6px 14px;color:#ef4444;font-size:11px">搜索失败</div>'; }
}
// 搜索勾选 → 同步到上面原有多选列表（同一数字 ID 就勾上原来那一条），避免两套 id 打架
function lanPickerSyncSearch(cb) {
  var nid = String(cb.value);
  var hit = Array.prototype.slice.call(document.querySelectorAll('.lanPickerCb')).filter(function(x){ return String(x.value) === nid; })[0];
  if (hit) hit.checked = cb.checked;
  else {
    // 搜索结果里的人不在原列表里 → 动态补一条隐藏的 lanPickerCb，保持后端入参口径一致
    var box = document.getElementById('lanPickerList');
    if (box) {
      var l = document.createElement('label');
      l.style.display = 'none';
      l.innerHTML = '<input type="checkbox" class="lanPickerCb" value="' + esc(nid) + '" checked>';
      box.appendChild(l);
    }
  }
  lanPickerRefreshCount();
}
async function loadLanPickerList() {
  var c = document.getElementById('lanPickerList');
  if (!c) return;
  c.innerHTML = '<div style="padding:10px;color:#888;font-size:12px">' + t('common.loading') + '</div>';
  var myId = String(lanMyId());
  var rows = [];
  // 邻居引擎的用。
  try {
    var pd = await api('/api/lan/peers', 'GET');
    var peers = (pd && pd.peers) || [];
    for (var pi = 0; pi < peers.length; pi++) {
      var p = peers[pi];
      for (var ui = 0; ui < (p.users || []).length; ui++) {
        var u = p.users[ui];
        // FIX-20261220-group-member-alias: 跨实例数字号会撞号（各实例都自 10000 起自增），
        // 邻居用户一律用跨实例别名 xlan:<instanceId>:<userId> 当勾选值，不能只传数字号。
        var pRef = (p.instanceId && u.id) ? ('xlan:' + p.instanceId + ':' + u.id) : String(u.numericId);
        if (pRef.indexOf('xlan:') !== 0 && String(u.numericId) === myId) continue;
        rows.push({ value: pRef, label: '🖥️ ' + esc(p.lanIp) + ':' + p.port + ' · ' + esc(u.displayName) + ' #' + u.numericId });
      }
    }
  } catch(e) {}
  // 平台好友
  try {
    var fr = await platformApi('/api/lan/friends?userId=' + encodeURIComponent(lanMeId || clientId), 'GET');
    var friends = (fr && fr.friends) || [];
    for (var fi = 0; fi < friends.length; fi++) {
      var f = friends[fi];
      // 好友的 friendId 已是跨实例别名（远端好友 = xlan:<instanceId>:<userId>），优先拿它当勾选值
      var fRef = String(f.friendId || f.numericId);
      if (fRef.indexOf('xlan:') !== 0 && fRef === myId) continue;
      rows.push({ value: fRef, label: '👤 ' + esc(f.displayName) + ' #' + f.numericId + (f.online ? ' 🟢' : ' ⚪') });
    }
  } catch(e) {}
  if (!rows.length) {
    c.innerHTML = '<div style="padding:10px;color:#888;font-size:12px">没有可选的成员（无邻居用户/好友），可直接创建单人群</div>';
    return;
  }
  c.innerHTML = rows.map(function(r) {
    return '<label style="display:flex;align-items:center;gap:8px;padding:8px 16px;border-bottom:1px solid #222;cursor:pointer">' +
      '<input type="checkbox" class="lanPickerCb" value="' + esc(r.value) + '">' +
      '<span style="font-size:13px;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + r.label + '</span></label>';
  }).join('');
  lanPickerRefreshCount();
}
function lanPickerAll(on) { document.querySelectorAll('.lanPickerCb').forEach(function(cb){ cb.checked = on; }); lanPickerRefreshCount(); }
function lanPickerRefreshCount() {
  var n = document.querySelectorAll('.lanPickerCb:checked').length;
  var el = document.getElementById('lanPickerCount');
  if (el) el.textContent = '已选 ' + n + ' 人';
}
async function lanPickerCreate() {
  // FIX-20261220-group-member-alias: 勾选值可能是跨实例别名 xlan:...，不能再 Number() 强转
  var refs = [];
  document.querySelectorAll('.lanPickerCb:checked').forEach(function(cb){ refs.push(String(cb.value)); });
  try {
    const r = await api('/api/lan/group-create', 'POST', { ownerUserId: lanMyId(), name: _lanPickerName, memberIds: refs, memberNumericIds: refs.filter(function(x){ return String(x).indexOf('xlan:') !== 0 && !isNaN(Number(x)); }).map(Number), chatMode: 'free' });
    hideLanPicker();
    if (r && r.ok) { toast(t('social.groupCreated')); lanSwitchTab('groups'); lanOpenGroup(r.groupId); }
    else toast('⚠' + (r.error || t('err.createFail')));
  } catch (e) { toast('⚠' + e.message); }
}

// ── 20261222: 群组管理（邀请成员 / 退出群组 / 删除群组）──
// 复用成员多选面板 showLanMemberPicker：_lanPickerMode = 'create' | 'invite'
var _lanPickerMode = 'create';
var _lanInviteGroupId = null;
async function lanShowGroupInvite() {
  if (!lanCurrentGroup) { toast('请先选择群组'); return; }
  _lanPickerMode = 'invite';
  _lanInviteGroupId = lanCurrentGroup.id;
  _lanPickerName = null;
  showLanMemberPicker(lanCurrentGroup.name || '');
  var btn = document.getElementById('lanPickerCreateBtn');
  if (btn) btn.textContent = '＋ ' + t('social.groupInvite');
}
async function lanPickerInvite() {
  var refs = [];
  document.querySelectorAll('.lanPickerCb:checked').forEach(function(cb){ refs.push(String(cb.value)); });
  if (!refs.length) { toast('请先勾选要邀请的成员'); return; }
  try {
    const r = await api('/api/lan/group-invite-member', 'POST', {
      groupId: _lanInviteGroupId,
      userId: lanMyId(),
      memberIds: refs,
      memberNumericIds: refs.filter(function(x){ return String(x).indexOf('xlan:') !== 0 && !isNaN(Number(x)); }).map(Number),
    });
    hideLanPicker();
    if (r && r.ok) { toast(r.added ? ('✅ 已邀请 ' + r.added + ' 人入群') : (r.note || '所选用户均已在群中')); lanOpenGroup(_lanInviteGroupId); }
    else toast('⚠' + (r.error || t('err.createFail')));
  } catch (e) { toast('⚠' + e.message); }
}
function lanGroupResetView() {
  lanCurrentGroup = null;
  try { localStorage.removeItem('lingxi-lan-group'); } catch (e) {}
  var gv = document.getElementById('lanGroupView'); if (gv) gv.style.display = 'none';
  var ge = document.getElementById('lanGroupEmpty'); if (ge) ge.style.display = 'flex';
}
async function lanLeaveCurrentGroup() {
  if (!lanCurrentGroup) return;
  var g = lanCurrentGroup;
  if (!confirm(t('social.groupConfirmAct', { act: t('social.groupLeave'), name: g.name || '' }))) return;
  try {
    const r = await api('/api/lan/leave-group', 'POST', { groupId: g.id, userId: lanMyId() });
    if (r && r.ok) { toast('✅ ' + t('social.groupLeave')); lanGroupResetView(); lanRenderGroups(await api('/api/lan/groups', 'GET').then(x => x.groups || [])); }
    else toast('⚠' + (r.error || t('err.operationFail')));
  } catch (e) { toast('⚠' + e.message); }
}
async function lanDeleteCurrentGroup() {
  if (!lanCurrentGroup) return;
  var g = lanCurrentGroup;
  if (!confirm(t('social.groupConfirmAct', { act: t('social.groupDelete'), name: g.name || '' }))) return;
  try {
    const r = await api('/api/lan/delete-group', 'POST', { groupId: g.id, userId: lanMyId() });
    if (r && r.ok) { toast('✅ ' + t('social.groupDelete')); lanGroupResetView(); lanRenderGroups(await api('/api/lan/groups', 'GET').then(x => x.groups || [])); }
    else toast('⚠' + (r.error || t('err.operationFail')));
  } catch (e) { toast('⚠' + e.message); }
}
// 打开面板时重置模式（新建默认），避免上一次邀请模式残留
function lanResetPickerMode() { _lanPickerMode = 'create'; _lanInviteGroupId = null; }
function lanPickerSubmit() { return _lanPickerMode === 'invite' ? lanPickerInvite() : lanPickerCreate(); }

async function lanOpenGroup(groupId) {
  try {
    const d = await api('/api/lan/group?groupId=' + encodeURIComponent(groupId), 'GET');
    if (!d || !d.group) { toast(t('social.groupNotExist')); return; }
    lanCurrentGroup = d.group; try { localStorage.setItem('lingxi-lan-group', JSON.stringify({ humanChatId: d.group.humanChatId, agentChatId: d.group.agentChatId, name: d.group.name })); } catch(e) {};
    // 订阅这个群的两个聊天，接收实时消。
    try {
      if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'subscribe', chatId: d.group.humanChatId }));
        ws.send(JSON.stringify({ type: 'subscribe', chatId: d.group.agentChatId }));
      }
    } catch(_e) {}
    document.getElementById('lanGroupEmpty').style.display = 'none';
    document.getElementById('lanGroupView').style.display = 'flex';
    document.getElementById('lanGroupTitle').textContent = '👥 ' + d.group.name;
    const modeSel = document.getElementById('lanGroupMode');
    if (modeSel) modeSel.value = d.group.chatMode || 'free';
    document.getElementById('lanGroupMembers').textContent = (d.group.members || []).map(m => m.displayName + (m.online ? '🟢' : '⚪')).join(' · ');
    // 高亮左侧
    lanRenderGroups(await api('/api/lan/groups', 'GET').then(x => x.groups || []));
    // 载入两个聊天历史
    lanLoadHistory(d.group.humanChatId, document.getElementById('lanHumanMessages'));
    lanLoadHistory(d.group.agentChatId, document.getElementById('lanAgentMessages'));
    lanRestoreGroupTab();
  } catch (e) { toast('⚠' + e.message); }
}

async function lanLoadHistory(chatId, container) {
  try {
    const d = await api('/api/chats/' + encodeURIComponent(chatId) + '/messages', 'GET');
    container.innerHTML = '';
    const msgs = (d && d.messages) || [];
    if (!msgs.length) { container.innerHTML = '<div class="empty">' + t('social.noMsg') + '</div>'; return; }
    // 历史消息 DB 不存 senderName，从群成员表解析显示。
    const nameByAgent = {}, nameByUser = {};
    for (const m of (typeof lanCurrentGroup !== 'undefined' && lanCurrentGroup && lanCurrentGroup.members) || []) {
      if (m.agentId) nameByAgent[m.agentId] = m.displayName;
      if (m.userId) {
        nameByUser[m.userId] = m.displayName;
        // FIX-20261220-xlan-name: 跨实例群里别人的 senderId 是 xlan:<instance>:<uid>，这里补上别名键
        if (m.instanceId) nameByUser['xlan:' + m.instanceId + ':' + m.userId] = m.displayName;
        nameByUser['remote-' + m.userId] = m.displayName;
      }
    }
    for (const m of msgs) {
      const isAgentMsg = m.sender_type === 'agent';
      // FIX-20261220-xlan-name: 远端消息优先用 metadata 里的 senderName（两台电脑同名/同号也能显示对）
      let _mdName = '';
      try {
        const _mdObj = typeof m.metadata === 'string' ? JSON.parse(m.metadata || '{}') : (m.metadata || {});
        _mdName = (_mdObj && _mdObj.senderName) || '';
      } catch (_e) {}
      lanAppendMessage({
        chatId, msgId: m.id,
        senderId: m.sender_id, senderType: m.sender_type,
        senderName: _mdName || (isAgentMsg ? nameByAgent[m.sender_id] : nameByUser[m.sender_id]),
        content: m.content, timestamp: m.timestamp, metadata: m.metadata,
      }, container);
    }
    container.scrollTop = container.scrollHeight;
  } catch (e) { container.innerHTML = '<div class="empty">' + t('err.loadFail') + '</div>'; }
}

// ── P2: 群聊天视图切换（双栏 / 成员聊天 / 智能体交互） ──
let lanGroupTab = 'split';
function lanSwitchGroupTab(mode) {
  if (['split', 'human', 'agent'].indexOf(mode) < 0) mode = 'split';
  lanGroupTab = mode;
  const hp = document.getElementById('lanHumanPane');
  const ap = document.getElementById('lanAgentPane');
  if (hp) hp.style.display = (mode === 'agent') ? 'none' : 'flex';
  if (ap) ap.style.display = (mode === 'human') ? 'none' : 'flex';
  ['split', 'human', 'agent'].forEach(function(k) {
    const b = document.getElementById('lanGTab' + k.charAt(0).toUpperCase() + k.slice(1));
    if (b) { b.style.background = k === mode ? 'var(--accent)' : 'var(--bg3)'; b.style.color = k === mode ? '#fff' : 'var(--text2)'; }
  });
  try { localStorage.setItem('lingxi-lan-gtab', mode); } catch (e) {}
}
function lanRestoreGroupTab() {
  let saved = 'split';
  try { saved = localStorage.getItem('lingxi-lan-gtab') || 'split'; } catch (e) {}
  lanSwitchGroupTab(saved);
}

async function lanSetGroupMode(mode) {
  if (!lanCurrentGroup) return;
  try {
    const r = await api('/api/lan/group-mode', 'POST', { groupId: lanCurrentGroup.id, mode, userId: lanMyId() }); // [安全 2026-12-28 P1] 带上调用者身份：服务端按群主鉴权
    if (r && r.ok) toast(t('social.agentMode', {mode: mode}));
    else toast('⚠' + (r.error || t('err.setFail')));
  } catch (e) { toast('⚠' + e.message); }
}

function lanInputKey(e, kind) {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); kind === 'human' ? lanSendHuman() : lanSendAgent(); }
}

async function lanSendHuman() {
  if (!lanCurrentGroup) return;
  const input = document.getElementById('lanHumanInput');
  const content = input.value.trim();
  if (!content) return;
  input.value = '';
  try {
    const r = await api('/api/lan/group-message', 'POST', { senderUserId: lanMyId(), groupId: lanCurrentGroup.id, content });
    if (r && r.error) toast('⚠' + r.error);
  } catch (e) { toast('⚠' + e.message); }
}

async function lanSendAgent() {
  if (!lanCurrentGroup) return;
  const input = document.getElementById('lanAgentInput');
  const topic = input.value.trim();
  if (!topic) return;
  input.value = '';
  try {
    const r = await api('/api/lan/group-agent-topic', 'POST', { senderUserId: lanMyId(), groupId: lanCurrentGroup.id, topic });
    if (r && r.error) toast('⚠' + r.error);
  } catch (e) { toast('⚠' + e.message); }
}

// 渲染一。LAN 消息到指定容。
function lanAppendMessage(msg, container) {
  if (!container) return;
  // 去重：同一 msgId 已渲染则跳过（防重连重放 / 历史与实。echo 重叠。
  if (msg.msgId) {
    const dup = container.querySelector('[data-msgid="' + msg.msgId + '"]');
    if (dup) return dup;
  }
  const empty = container.querySelector('.empty'); if (empty) empty.remove();
  const senderId = msg.senderId || msg.sender_id || '';
  const content = msg.content || '';
  const isAgent = (msg.senderType || msg.sender_type) === 'agent' || senderId.startsWith('agent-');
  const isMe = senderId === lanMyId();
  const time = new Date(msg.timestamp || Date.now()).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  let name = msg.senderName;
  if (!name) name = isAgent ? '🤖 ' + senderId.replace(/^agent-/, '').slice(0, 16) : senderId.replace(/^user-/, '');
  const el = document.createElement('div');
  el.className = 'msg-row ' + (isMe ? 'me' : (isAgent ? 'ai' : 'other'));
  if (msg.msgId) el.dataset.msgid = msg.msgId;
  // LAN 推理过程：支持直接 reasoning（实时广播）或 metadata（历史回读；双键兼容）
  let _lanThinkText = msg.reasoning || '';
  if (!_lanThinkText && msg.metadata) {
    try { const _md = typeof msg.metadata === 'string' ? JSON.parse(msg.metadata || '{}') : msg.metadata; _lanThinkText = _md.reasoning || _md.reasoning_content || ''; } catch (e) {}
  }
  const _lanThink = _lanThinkText ? '<div class="msg-think" style="cursor:pointer;font-size:12px;color:#8b949e;font-style:italic;padding-bottom:6px;border-bottom:1px solid #30363d;margin-bottom:6px;max-height:3em;overflow:hidden;white-space:pre-wrap" onclick="var m=this.style.maxHeight;this.style.maxHeight=(m===' + "'none'" + '?' + "'3em'" + ':' + "'none'" + ');this.style.overflow=(m===' + "'none'" + '?' + "'hidden'" + ':' + "'visible'" + ')">' + esc(_lanThinkText) + '</div>' : '';
  const bubble = isAgent ? '<div class="msg-content">' + markdownToHtml(content) + '</div>' : '<div class="msg-content">' + esc(content) + '</div>';
  const avatar = isAgent ? '🤖' : (isMe ? '🙂' : '👤');
  // v2.1.4: 智能体消息显示「命。+ 模型」徽。
  const senderLine = isAgent ? _agentNameLine(senderId) : '<div class="msg-sender" style="font-size:10px;color:var(--text3);margin-bottom:2px">' + esc(name) + '</div>';
  el.innerHTML = '<div class="msg-avatar ' + (isAgent ? 'ai' : 'human') + '">' + avatar + '</div>' +
    '<div class="msg-col">' + senderLine +
    '<div class="msg-bubble">' + _lanThink + bubble + '</div><div class="msg-meta">' + time + '</div></div>';
  container.appendChild(el);
  container.scrollTop = container.scrollHeight;
  return el;
}

// 智能体打字气泡（LAN 智能体交互框。
function lanStreamingStart(msg) {
  const container = document.getElementById('lanAgentMessages');
  if (!container) return;
  const empty = container.querySelector('.empty'); if (empty) empty.remove();
  const el = document.createElement('div');
  el.className = 'msg-row ai';
  const name = (msg.senderName || (msg.from || '').replace(/^agent:/, '')).toString();
  const senderLine = _agentNameLine(msg.senderId || msg.from || '');
  el.innerHTML = '<div class="msg-avatar ai">🤖</div><div class="msg-col">' + senderLine +
    '<div class="msg-bubble"><div class="msg-think" style="display:none;font-size:12px;color:#8b949e;font-style:italic;padding-bottom:6px;border-bottom:1px solid #30363d;margin-bottom:6px"></div><div class="msg-content"><span class="typing-dot">' + t('chat.thinking') + '</span></div></div></div>';
  container.appendChild(el);
  container.scrollTop = container.scrollHeight;
  lanStreaming[msg.msgId] = { el, content: '', think: '', thinkEl: el.querySelector('.msg-think'), containerId: 'lanAgentMessages', _dead: false, senderId: msg.senderId || msg.from || '' };
}
function lanStreamingChunk(msg) {
  const s = lanStreaming[msg.msgId];
  if (!s) return;
  s.content += msg.chunk || '';
  streamScheduleRender(s);
}
function lanStreamingThink(msg) {
  const s = lanStreaming[msg.msgId];
  if (!s || !s.thinkEl) return;
  s.think = (s.think || '') + (msg.think || '');
  streamScheduleThink(s);
}
function lanStreamingEnd(msg) {
  const s = lanStreaming[msg.msgId];
  if (s) {
    if (s.el && s.el.parentNode) s.el.parentNode.removeChild(s.el);
    delete lanStreaming[msg.msgId];
  }
}

// WS 局域网消息路由
function handleLanMessage(msg) {
  const type = msg.type;
  if (type === 'message.new') {
    const chatId = msg.chatId;
    if (!lanCurrentGroup) return;
    if (chatId === lanCurrentGroup.humanChatId) {
      lanAppendMessage(msg, document.getElementById('lanHumanMessages'));
    } else if (chatId === lanCurrentGroup.agentChatId) {
      // 清除。agent 残留的打字气泡（流式 bubbleId 与终。msgId 不同，按 senderId 匹配），避免重复
      if (msg.senderId) {
        for (const k in lanStreaming) {
          const s = lanStreaming[k];
          if (s && s.senderId === msg.senderId) {
            if (s.el && s.el.parentNode) s.el.parentNode.removeChild(s.el);
            delete lanStreaming[k];
          }
        }
      }
      lanAppendMessage(msg, document.getElementById('lanAgentMessages'));
    }
  } else if (type === 'agent.streaming.start') {
    if (lanCurrentGroup && msg.chatId === lanCurrentGroup.agentChatId) lanStreamingStart(msg);
  } else if (type === 'agent.streaming.think') {
    lanStreamingThink(msg);
  } else if (type === 'agent.streaming.chunk') {
    lanStreamingChunk(msg);
  } else if (type === 'agent.streaming.end') {
    lanStreamingEnd(msg);
  } else if (type === 'lan.agent.note') {
    if (lanCurrentGroup && msg.chatId === lanCurrentGroup.agentChatId) {
      const c = document.getElementById('lanAgentMessages');
      if (c) { const empty = c.querySelector('.empty'); if (empty) empty.remove(); c.insertAdjacentHTML('beforeend', '<div style="text-align:center;font-size:11px;color:var(--text3);margin:4px 0">ℹ️ ' + esc(msg.message || '') + '</div>'); c.scrollTop = c.scrollHeight; }
    }
  } else if (type === 'lan.friend.request') {
    toast(t('social.lanFriendRequest', {name: (msg.from && msg.from.displayName) || ''}));
    loadRequests().catch(()=>{});   // 刷新主界面好友请求列。+ 红点
    if (lanTab === 'friends') lanRefresh();
  } else if (type === 'lan.friend.accepted') {
    toast(t('social.friendAccepted'));
    loadFriends().catch(()=>{});     // 刷新主界面好友列。
    loadRequests().catch(()=>{});   // 刷新主界面请求列。
    if (lanTab === 'friends') lanRefresh();
  } else if (type === 'lan.group.invite.pending') {
    // 收到群邀请：不再自动入群，提示用户到「群组」tab 的待确认列表里接受/拒绝
    toast('👥 ' + t('social.groupInvitePending', { inviter: msg.inviterName || '?', group: msg.groupName || '' }));
    if (lanTab === 'groups') lanRefresh();
  } else if (type === 'lan.group.invite.accepted') {
    // 本机用户已接受（带 groupName）/ 对方已接受我的邀请（带 joinedUserId）
    if (msg.groupName) toast(t('social.inviteAccepted', { name: msg.groupName }));
    else toast(t('social.inviteAcceptedBy', { name: msg.joinedUserId ? '#' + msg.joinedUserId : '' }));
    if (lanTab === 'groups') lanRefresh();
    if (lanCurrentGroup && msg.groupId === lanCurrentGroup.id) lanOpenGroup(lanCurrentGroup.id);
  } else if (type === 'lan.group.invite.rejected') {
    if (lanTab === 'groups') lanRefresh();
  } else if (type === 'lan.group.invited') {
    toast(t('social.groupInvited', {name: msg.name || ''}));
    if (lanTab === 'groups') lanRefresh();
  } else if (type === 'lan.group.member.added') {
    if (lanTab === 'groups') lanRefresh();
    if (lanCurrentGroup && msg.groupId === lanCurrentGroup.id) { lanOpenGroup(lanCurrentGroup.id); }
  } else if (type === 'lan.group.created') {
    if (lanTab === 'groups') lanRefresh();
  } else if (type === 'error') {
    if (lanCurrentGroup && msg.chatId === lanCurrentGroup.agentChatId) {
      toast('⚠' + (msg.message || t('social.orchestrateFail')));
      const c = document.getElementById('lanAgentMessages');
      if (c) { const empty = c.querySelector('.empty'); if (empty) empty.remove(); c.insertAdjacentHTML('beforeend', '<div style="text-align:center;font-size:11px;color:var(--red);margin:4px 0">⚠ ' + esc(msg.message || t('social.orchestrateFailShort')) + '</div>'); c.scrollTop = c.scrollHeight; }
    }
  }
}

// ── 右侧栏：任务监控（Cron 定时任务）──
// ── 实时任务拆解进度渲染 ──
var _taskDecompState = {}; // msgId -> { steps: [], status, total }
function handleTaskProgress(msg) {
  if (!msg.msgId) return;
  var panel = document.getElementById('taskDecompPanel');
  if (!panel) return;
  
  var state = _taskDecompState[msg.msgId] || { steps: [], status: 'planning', total: 0 };
  
  switch (msg.phase) {
    case 'planning':
      panel.style.display = 'block';
      state.status = 'planning';
      state.total = 0;
      document.getElementById('taskDecompTitle').textContent = '\u{1F4CB} ' + (msg.message || '正在分析任务...');
      document.getElementById('taskDecompSteps').innerHTML = '<div style="color:var(--text3)">\u23F3 ' + esc(msg.message || '正在分析任务...') + '</div>';
      document.getElementById('taskDecompSummary').textContent = '';
      break;
    
    case 'plan_ready':
      panel.style.display = 'block';
      state.status = 'executing';
      state.total = msg.total || 0;
      state.steps = (msg.steps || []).map(function(s) {
        return { id: s.id, name: s.name, status: 'pending' };
      });
      document.getElementById('taskDecompTitle').textContent = '\u{1F4CB} ' + esc(msg.message || ('任务已拆分为 ' + state.total + ' 个步骤'));
      renderTaskDecompSteps(msg.msgId);
      break;
    
    case 'step_start':
      state.status = 'executing';
      for (var i = 0; i < state.steps.length; i++) {
        if (state.steps[i].id === msg.stepId) {
          state.steps[i].status = 'running';
          break;
        }
      }
      renderTaskDecompSteps(msg.msgId);
      break;

    // v2.0.24: 子代理进度 — 与父 Agent 步骤做视觉区分
    case 'subagent_progress':
      state.status = 'executing';
      for (var si = 0; si < state.steps.length; si++) {
        if (state.steps[si].id === msg.stepId) {
          state.steps[si].status = 'running';
          state.steps[si].executor = 'subagent';
          state.steps[si].detail = msg.output || msg.message || '';
          break;
        }
      }
      renderTaskDecompSteps(msg.msgId);
      break;
    
    case 'step_done':
      for (var di = 0; di < state.steps.length; di++) {
        if (state.steps[di].id === msg.stepId) {
          state.steps[di].status = msg.skipped ? 'skipped' : ((msg.success === false) ? 'failed' : 'done');
          if (/^子代理/.test(msg.message || '')) state.steps[di].executor = 'subagent';
          if (msg.output) state.steps[di].detail = msg.output;
          break;
        }
      }
      renderTaskDecompSteps(msg.msgId);
      break;
    
    case 'completed':
      state.status = 'completed';
      var finalStatus = (msg.success === false) ? 'failed' : 'done';
      for (var i = 0; i < state.steps.length; i++) {
        if (state.steps[i].status === 'running') state.steps[i].status = finalStatus;
      }
      renderTaskDecompSteps(msg.msgId);
      var dur = msg.duration ? (msg.duration / 1000).toFixed(1) + 's' : '';
      document.getElementById('taskDecompSummary').textContent = 
        (msg.success ? '\u2705 全部完成' : '\u26A0\uFE0F 部分失败') + (dur ? ' · 耗时 ' + dur : '');
      (function(mid) {
        setTimeout(function() {
          if (_taskDecompState[mid] && _taskDecompState[mid].status === 'completed') {
            var p = document.getElementById('taskDecompPanel');
            if (p) p.style.display = 'none';
            delete _taskDecompState[mid];
          }
        }, 10000);
      })(msg.msgId);
      break;
    
    case 'failed':
      state.status = 'failed';
      renderTaskDecompSteps(msg.msgId);
      document.getElementById('taskDecompSummary').textContent = '\u274C ' + esc(msg.message || '任务失败');
      break;
  }
  
  _taskDecompState[msg.msgId] = state;
}

function renderTaskDecompSteps(msgId) {
  var state = _taskDecompState[msgId];
  if (!state) return;
  var el = document.getElementById('taskDecompSteps');
  if (!el) return;
  
  var icons = { pending: '\u23F3', running: '\u{1F504}', done: '\u2705', failed: '\u274C', skipped: '\u23ED\uFE0F' };
  var colors = { pending: 'var(--text3)', running: 'var(--accent)', done: 'var(--green)', failed: 'var(--red)', skipped: 'var(--text3)' };
  
  if (state.status === 'planning' || state.steps.length === 0) {
    el.innerHTML = '<div style="color:var(--text3)">\u23F3 正在分析任务...</div>';
    return;
  }
  
  var html = state.steps.map(function(s, i) {
    var icon = icons[s.status] || '\u23F3';
    var color = colors[s.status] || 'var(--text3)';
    var anim = s.status === 'running' ? ' style="animation:blink 1s infinite"' : '';
    // v2.0.24: 子代理执行的步骤加 🤖 标识，与父 Agent 步骤区分
    var badge = s.executor === 'subagent' ? ' \u{1F916}' : '';
    var detail = (s.executor === 'subagent' && s.detail)
      ? '<div style="color:var(--text3);font-size:11px;margin-left:1.6em">\u2514 ' + esc(String(s.detail).slice(0, 120)) + '</div>'
      : '';
    return '<div' + anim + ' style="color:' + color + '">' + icon + badge + ' 步骤 ' + (i + 1) + '/' + state.total + ': ' + esc(s.name) + '</div>' + detail;
  }).join('');
  
  el.innerHTML = html;
}

let _taskRetryTimer = null;
async function loadTaskMonitor() {
  const el = document.getElementById('taskMonitorList');
  if (!el) return;
  try {
    const d = await api('/api/cron');
    const jobs = d.jobs || [];
    if (!jobs.length) {
      el.innerHTML = '<span style="color:var(--text3)">' + t('task.empty') + '</span>';
      return;
    }
    el.innerHTML = jobs.map(j => {
      const name = esc(j.name || j.id || t('common.unnamed'));
      const expr = esc(String(j.schedule?.expr || j.schedule || '-'));
      const enabled = j.enabled !== false;
      const pill = enabled ? '<span class="status-pill pill-on">' + t('task.running') + '</span>' : '<span class="status-pill pill-off">' + t('task.paused') + '</span>';
      const next = j.nextRun ? new Date(j.nextRun).toLocaleString() : '-';
      const lastRun = j.lastRun ? new Date(j.lastRun).toLocaleString() : '-';
      const runCount = j.runCount || 0;
      const jid = esc(j.id);
      const runBtn = enabled
        ? '<button class="run" onclick="runTaskMonitor(\'' + jid + '\')">' + t('task.run') + '</button><button onclick="toggleTaskMonitor(\'' + jid + '\',false)">' + t('task.pause') + '</button>'
        : '<button class="run" onclick="runTaskMonitor(\'' + jid + '\')">' + t('task.run') + '</button><button style="color:var(--green)" onclick="toggleTaskMonitor(\'' + jid + '\',true)">' + t('task.enable') + '</button>';
      return '<div class="task-card">' +
        '<div class="task-name">' + name + ' ' + pill + '</div>' +
        '<div class="task-meta">' + t('task.expr') + '<code>' + expr + '</code><br>' + t('task.nextRun') + esc(next) + '<br>' + t('task.lastRun') + esc(lastRun) + ' · ' + t('task.runCount', {n: runCount}) + '</div>' +
        '<div class="task-actions">' + runBtn +
          '<button class="del" onclick="removeTaskMonitor(\'' + jid + '\')">' + t('common.delete') + '</button>' +
        '</div></div>';
    }).join('');
  } catch(e) {
    // v2.0.35: 不再把浏览器原始的 "Failed to fetch" 直接贴给用户
    el.innerHTML = '<div style="color:var(--red)">\u26A0 任务列表加载失败：' + esc(e.message || t('err.loadFail')) + '</div>'
      + '<button type="button" onclick="loadTaskMonitor()" style="margin-top:6px;font-size:11px;padding:2px 10px;border-radius:4px;border:1px solid var(--border);background:var(--bg3);color:var(--text2);cursor:pointer">重试</button>';
    if (!_taskRetryTimer) {
      _taskRetryTimer = setTimeout(function () { _taskRetryTimer = null; loadTaskMonitor(); }, 4000);
    }
  }
}
async function runTaskMonitor(id) {
  try {
    const d = await api('/api/cron/' + encodeURIComponent(id) + '/run', 'POST');
    if (d.ok) { toast(t('task.triggered')); loadTaskMonitor(); }
    else toast('⚠' + t('err.runFail'));
  } catch(e) { toast('⚠' + e.message); }
}
async function toggleTaskMonitor(id, enabled) {
  try {
    const d = await api('/api/cron/' + encodeURIComponent(id), 'PATCH', { enabled });
    if (d.ok) { toast(enabled ? t('task.enabled') : t('task.paused')); loadTaskMonitor(); }
    else toast('⚠' + t('err.operationFail'));
  } catch(e) { toast('⚠' + e.message); }
}
async function removeTaskMonitor(id) {
  if (!confirm(t('admin.confirmDeleteCron'))) return;
  try {
    const d = await api('/api/cron/' + encodeURIComponent(id), 'DELETE');
    if (d.ok) { toast(t('common.deleted')); loadTaskMonitor(); }
    else toast('⚠' + t('err.deleteFail'));
  } catch(e) { toast('⚠' + e.message); }
}

// ── 右侧栏：目标任务（GoalTracker）──
const RIGHT_GOAL_EMOJI = { pending: '⏳', in_progress: '🔄', done: '✅', cancelled: '❌' };
function rightGoalLabel(st) {
  var m = { pending: t('right.goalPending'), in_progress: t('right.goalProgress'), done: t('right.goalDone'), cancelled: t('right.goalCancelled') };
  return m[st] || st;
}
const RIGHT_GOAL_COLOR = { pending: 'var(--text3)', in_progress: 'var(--accent)', done: 'var(--green)', cancelled: 'var(--text3)' };
async function loadRightGoals() {
  const el = document.getElementById('rightGoalsList');
  if (!el) return;
  try {
    const project = currentChat ? ('project-' + currentChat) : 'default';
    const d = await api('/api/goals?project=' + encodeURIComponent(project));
    if (!d.ok) { el.innerHTML = '<span style="color:var(--red)">⚠ ' + esc(_errMsg(d, t('err.loadFail'))) + '</span>'; return; }
    const goals = d.goals || [];
    // v2.4.4: 「目标进度」原由已下线的 admin 卡片目标列表函数写入，活页面恒为 "-"，改由右侧面板写入
    const _gp = document.getElementById('goalProgress');
    if (_gp) _gp.textContent = goals.length ? (goals.filter(g => g.status === 'done').length + '/' + goals.length) : '-';
    if (!goals.length) {
      el.innerHTML = '<span style="color:var(--text3)">' + t('right.noGoals') + '</span>';
      return;
    }
    el.innerHTML = goals.map(g => {
      const st = g.status || 'pending';
      const emoji = RIGHT_GOAL_EMOJI[st] || '🔊';
      const label = rightGoalLabel(st);
      const color = RIGHT_GOAL_COLOR[st] || 'var(--text3)';
      const style = st === 'done' ? 'text-decoration:line-through;color:var(--text3)' : (st === 'cancelled' ? 'color:var(--text3)' : '');
      const gid = esc(g.id);
      let acts = '';
      if (st === 'pending') acts += '<a onclick="setRightGoalStatus(\'' + gid + '\',\'in_progress\')" title="' + t('admin.goalStart') + '" style="cursor:pointer;font-size:16px">▶️</a> ';
      if (st !== 'done' && st !== 'cancelled') acts += '<a onclick="setRightGoalStatus(\'' + gid + '\',\'done\')" title="' + t('admin.goalDone') + '" style="cursor:pointer;font-size:16px">✅</a> ';
      if (st === 'done' || st === 'cancelled') acts += '<a onclick="setRightGoalStatus(\'' + gid + '\',\'pending\')" title="' + t('admin.goalRestore') + '" style="cursor:pointer;font-size:16px">↩️</a> ';
      acts += '<a onclick="askAIAboutGoal(\'' + gid + '\',\'' + esc(g.title).replace(/'/g, "\\'") + '\')" title="' + t('admin.aiAskTitle') + '" style="cursor:pointer;font-size:16px">🤖</a> ';
      acts += '<a onclick="deleteRightGoal(\'' + gid + '\')" title="' + t('common.delete') + '" style="cursor:pointer;font-size:16px">🗑</a>';
      const criteria = g.acceptanceCriteria ? '<div style="font-size:10px;color:var(--text3);margin-top:3px">' + esc(g.acceptanceCriteria) + '</div>' : '';
      const barColor = st === 'done' ? 'var(--green)' : 'var(--accent)';
      const barWidth = st === 'done' ? 100 : (st === 'in_progress' ? 50 : 0);
      return '<div class="goal-item">' +
        '<div class="goal-head"><span class="g-status">' + emoji + '</span>' +
        '<b style="' + style + '">' + esc(g.title) + '</b>' +
        '<span style="margin-left:auto;font-size:11px;color:' + color + '">' + label + '</span></div>' +
        '<div class="goal-bar"><i style="width:' + barWidth + '%;background:' + barColor + '"></i></div>' +
        '<div class="goal-foot"><span>' + t('right.progress', {n: barWidth}) + '</span>' +
        '<span style="float:right">' + acts + '</span></div>' +
        criteria + '</div>';
    }).join('');
  } catch(e) {
    el.innerHTML = '<span style="color:var(--red)">⚠ ' + esc(e.message || t('err.networkError')) + '</span>';
  }
}
async function addRightGoal() {
  const title = prompt(t('right.goalNamePh'));
  if (!title) return;
  const desc = prompt(t('right.goalDescPh'));
  try {
    const project = currentChat ? ('project-' + currentChat) : 'default';
    const d = await api('/api/goals', 'POST', { title: title.trim(), acceptanceCriteria: desc || '', project: project });
    if (d.ok) { toast(t('admin.goalAdded')); loadRightGoals(); }
    else toast('⚠' + _errMsg(d, t('err.addFail')));
  } catch(e) { toast('⚠' + e.message); }
}
async function setRightGoalStatus(id, status) {
  try {
    const d = await api('/api/goals/' + encodeURIComponent(id), 'PATCH', { status });
    if (d.ok) loadRightGoals();
    else toast('⚠' + _errMsg(d, t('err.operationFail')));
  } catch(e) { toast('⚠' + e.message); }
}
async function deleteRightGoal(id) {
  if (!confirm(t('right.confirmDeleteGoal'))) return;
  try {
    const d = await api('/api/goals/' + encodeURIComponent(id), 'DELETE');
    if (d.ok) { toast(t('common.deleted')); loadRightGoals(); }
    else toast('⚠' + _errMsg(d, t('err.deleteFail')));
  } catch(e) { toast('⚠' + e.message); }
}

// ── 运行日志面板 ──
async function loadLogBody() {
  var el = document.getElementById('logBody');
  if (!el) return;
  try {
    var d = await api('/api/logs?limit=100');
    var logs = d.logs || d || [];
    if (!Array.isArray(logs)) logs = [];
    el.innerHTML = logs.map(function(l) {
      var level = (l.level || 'info').toLowerCase();
      var color = level === 'error' ? 'var(--red)' : level === 'warn' ? 'var(--yellow)' : 'var(--green)';
      var time = l.timestamp ? new Date(l.timestamp).toLocaleTimeString() : '';
      return '<div class="log-line"><span style="color:' + color + '">[' + level.toUpperCase() + ']</span> <span style="color:var(--text3)">' + time + '</span> ' + esc(l.message || l.msg || '') + '</div>';
    }).join('');
    el.scrollTop = el.scrollHeight;
  } catch(e) {
    el.innerHTML = '<div class="log-line"><span style="color:var(--red)">⚠ ' + esc(e.message || '') + '</span></div>';
  }
}
var _autoLogTimer = null;
function toggleAutoLog() {
  if (_autoLogTimer) {
    clearInterval(_autoLogTimer);
    _autoLogTimer = null;
    toast('自动刷新已关闭');
  } else {
    loadLogBody();
    _autoLogTimer = setInterval(loadLogBody, 3000);
    toast('自动刷新已开启 · 3s');
  }
}
function clearLogBody() {
  var el = document.getElementById('logBody');
  if (el) el.innerHTML = '<div class="log-line"><span class="info">日志已清空</span></div>';
}

// ── 子任务面板（右侧。SubAgents）──
function loadSubAgents(){
  fetch('/api/subagents').then(function(r){return r.json()}).then(function(d){
    var el=document.getElementById('subAgentList');
    if(!el) return;
    if(!d.ok||!d.tasks||!d.tasks.length){ el.innerHTML='<span style="color:var(--text3)">' + (typeof t==='function'?t('common.noData','暂无数据'):'暂无子任务') + '</span>'; return; }
    var esc=function(s){return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');};
    // v2.8.x: 签名去重——15s 轮询内容没变就不重绘，否则用户刚展开的思考块会被收起
    var _sig=JSON.stringify(d.tasks)+JSON.stringify(subagentThink)+JSON.stringify(subagentOpen);
    if(_sig===_subAgentLastSig) return;
    _subAgentLastSig=_sig;
    el.innerHTML=d.tasks.map(function(t){
      var st=t.status==='completed'?'✅':t.status==='failed'?'❌':t.status==='timeout'?'⏱':(t.status==='running'?'🔄':'❓');
      var stc=t.status==='completed'?'#2e7d32':(t.status==='failed'||t.status==='timeout')?'#c62828':'#1565c0';
      // v2.8.x: 思考块——运行中用本地实时缓冲，完成后用服务端持久化的 reasoning，取较长者
      var _local=subagentThink[t.id]||'';var _srv=t.reasoning||'';var _think=_srv.length>=_local.length?_srv:_local;
      return '<div style="border:1px solid var(--border);border-radius:8px;padding:8px;margin-bottom:8px">'+
        '<div style="font-weight:600;font-size:12px">'+st+' '+esc((t.taskName||'').slice(0,30))+'</div>'+
        '<div style="font-size:11px;color:var(--text3);margin:2px 0">目标: '+esc((t.objective||'').slice(0,100))+'</div>'+
        '<div style="font-size:11px;color:'+stc+'">状态 '+t.status+(t.model?' · '+esc(t.model):'')+'</div>'+
        (_think?'<div class="msg-think sub-think" data-subagent-id="'+esc(t.id)+'" onclick="toggleThinkEl(this)" title="点击展开/收起思考过程" style="cursor:pointer;font-size:11px;color:#8b949e;font-style:italic;padding:4px 0;border-bottom:1px solid var(--border);margin-bottom:4px;max-height:'+(subagentOpen[t.id]?'none':'3em')+';overflow:'+(subagentOpen[t.id]?'visible':'hidden')+';white-space:pre-wrap;word-break:break-all">'+esc(_think.slice(0,4000))+'</div>':'')+
        (t.result?'<div style="font-size:11px;color:var(--text3);margin-top:4px;word-break:break-all">'+esc(t.result.slice(0,300))+'</div>':'')+
        (t.error?'<div style="font-size:11px;color:#c62828;margin-top:2px">'+esc(t.error)+'</div>':'')+
        '</div>';
    }).join('');
  }).catch(function(){});
}
// v2.8.x: 实时刷新某个子代理卡片里的思考块；卡片不存在时节流重载列表（≤ 1 次/2s）
var _subThinkReloadAt = 0;
function renderSubAgentThink(id){
  var safe = String(id||'').replace(/[^a-zA-Z0-9_-]/g,'');
  var el = document.querySelector('.sub-think[data-subagent-id="'+safe+'"]');
  if(!el){
    var now = Date.now();
    if(now - _subThinkReloadAt > 2000){ _subThinkReloadAt = now; loadSubAgents(); }
    return;
  }
  el.innerHTML = esc(subagentThink[id] || '').replace(/\n/g,'<br>');
}
function toggleThinkEl(el){
  if(!el) return;
  var open = el.style.maxHeight === 'none';
  el.style.maxHeight = open ? '3em' : 'none';
  el.style.overflow = open ? 'hidden' : 'visible';
  // v2.8.x: 记住展开状态，轮询重绘时保持
  var id = el.getAttribute('data-subagent-id');
  if(id){ if(open) delete subagentOpen[id]; else subagentOpen[id]=1; }
}
var _subAgentLastSig = '';
var subagentOpen = {};

// ── 多智能体协作面板（右侧 SubAgents 页签内）──
// v2.8.x FIX-COLAB-PANEL: 之前 collab.* 事件根本没人接、面板也没有；现在 live 事件驱动 + 15s 轮询兜底
var collabSessions = [];      // 最近一次拉到 / 事件合并后的会话快照
var collabLiveThink = {};     // 'sessionId|model|role|round' -> 正在流式输出的思考文本（transcript 落盘后释放）
var collabOpen = {};          // 展开状态：'sessionId|turnIdx' -> 1
var _collabLastSig = '';
function collabModeName(m){ return t('collab.mode.'+m, m); }
function collabThinkKey(s, tn){ return s.id+'|'+tn.model+'|'+tn.role+'|'+tn.round; }
function onCollabEvent(msg){
  if(!msg || !msg.sessionId) return;
  var sid = msg.sessionId;
  if(msg.type === 'collab.think'){
    var k = sid+'|'+msg.model+'|'+msg.role+'|'+msg.round;
    collabLiveThink[k] = (collabLiveThink[k]||'') + (msg.think||'');
  } else if(msg.type === 'collab.turn'){
    // 该轮已落 transcript（含 reasoning），只释放这一个 key——并行发言时别误清其他模型的
    delete collabLiveThink[sid+'|'+msg.model+'|'+msg.role+'|'+msg.round];
  } else {
    Object.keys(collabLiveThink).forEach(function(k){ if(k.indexOf(sid+'|')===0) delete collabLiveThink[k]; });
  }
  var s = null;
  for(var i=0;i<collabSessions.length;i++){ if(collabSessions[i].id===sid){ s=collabSessions[i]; break; } }
  if(!s){ loadCollabs(); return; }   // 首个事件先于首次轮询到达：拉一次
  if(msg.transcript) s.transcript = msg.transcript;
  if(msg.conclusion) s.conclusion = msg.conclusion;
  if(msg.status) s.status = msg.status;
  if(msg.error) s.error = msg.error;
  renderCollabs(collabSessions);
}
async function loadCollabs(){
  if(!document.getElementById('collabList')) return;
  try{
    var d = await api('/api/subagents/collab');
    var list = (d && d.sessions) || [];
    collabSessions = list;
    renderCollabs(list);
  }catch(e){ /* 面板静默失败 */ }
}
function renderCollabs(list){
  var el = document.getElementById('collabList');
  if(!el) return;
  if(!list || !list.length){
    el.innerHTML = '<span style="color:var(--text3)">' + esc(t('collab.empty')) + '</span>';
    _collabLastSig = '';
    return;
  }
  // 签名去重：内容没变就不重绘，避免轮询把展开状态冲掉
  var sig = JSON.stringify(list) + JSON.stringify(collabLiveThink) + JSON.stringify(collabOpen);
  if(sig === _collabLastSig) return;
  _collabLastSig = sig;
  el.innerHTML = list.map(function(s){
    var st = s.status==='completed'?'✅':s.status==='failed'?'❌':s.status==='cancelled'?'⏹':'🔄';
    var running = s.status==='running';
    var head = '<div style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;flex-wrap:wrap">'+st+
      '<span style="color:var(--accent)">'+esc(collabModeName(s.mode))+'</span>'+
      (s.requestedMode==='auto' && s.autoReason ? '<span style="font-weight:400;color:var(--text3);font-size:10px" title="'+esc(s.autoReason)+'">('+esc(t('collab.auto'))+')</span>' : '')+
      '<span style="font-weight:400;color:var(--text3);font-size:10px">'+esc((s.models||[]).join(' · '))+'</span>'+
      (running?'<button style="margin-left:auto;font-size:10px;padding:1px 6px;cursor:pointer" onclick="cancelCollab(\''+esc(s.id)+'\')">'+esc(t('collab.cancel'))+'</button>':'')+
      '</div>';
    var body = '<div style="font-size:11px;margin:4px 0">❓ '+esc((s.question||'').slice(0,160))+'</div>';
    body += (s.transcript||[]).map(function(tn, i){
      var k = s.id+'|'+i; var open = !!collabOpen[k];
      var think = tn.reasoning || collabLiveThink[collabThinkKey(s, tn)] || '';
      var roleTag = tn.role==='judge'?' 👨‍⚖️':(tn.role==='summary'?' 📝':'');
      return '<div style="border-left:2px solid var(--border);padding:2px 6px;margin:4px 0'+(tn.failed?';opacity:.6':'')+'">'+
        '<div style="font-size:10px;color:var(--text3)">R'+tn.round+' · '+esc(tn.model)+roleTag+(tn.failed?' · '+esc(t('collab.failed')):'')+'</div>'+
        (think?'<div class="msg-think sub-think" onclick="toggleCollabThink(\''+esc(k)+'\')" title="'+esc(t('chat.thinkToggle'))+'" style="cursor:pointer;font-size:10px;color:#8b949e;font-style:italic;padding:2px 0;white-space:pre-wrap;word-break:break-all;max-height:'+(open?'none':'2.6em')+';overflow:'+(open?'visible':'hidden')+'">'+esc(think.slice(0,6000)).replace(/\n/g,'<br>')+'</div>':'')+
        '<div style="font-size:11px;white-space:pre-wrap;word-break:break-word">'+esc(tn.content)+'</div>'+
        '</div>';
    }).join('');
    if(s.conclusion) body += '<div style="border-top:1px dashed var(--border);margin-top:6px;padding-top:6px;font-size:11px"><b>🏁 '+esc(t('collab.conclusion'))+'</b><div style="white-space:pre-wrap;word-break:break-word;margin-top:2px">'+esc(s.conclusion)+'</div></div>';
    if(s.error) body += '<div style="font-size:11px;color:#c62828;margin-top:4px">⚠ '+esc(s.error)+'</div>';
    return '<div style="border:1px solid var(--border);border-radius:8px;padding:8px;margin-bottom:8px">'+head+body+'</div>';
  }).join('');
}
function toggleCollabThink(k){ if(collabOpen[k]) delete collabOpen[k]; else collabOpen[k]=1; _collabLastSig=''; renderCollabs(collabSessions); }
async function cancelCollab(id){
  try{
    var d = await api('/api/subagents/collab/'+encodeURIComponent(id)+'/cancel', 'POST');
    if(d && d.ok) toast(t('collab.cancelled')); else toast('⚠ '+_errMsg(d, t('collab.cancel')));
  }catch(e){ toast('⚠ '+e.message); }
}
if (typeof window !== 'undefined') { window.cancelCollab = cancelCollab; window.toggleCollabThink = toggleCollabThink; }
setInterval(function(){ loadSubAgents(); loadCollabs(); }, 15000);
loadCollabs();
