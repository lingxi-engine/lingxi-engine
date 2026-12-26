// Workflow Editor -- extracted verbatim from web/js/app.js (original lines 4147-4445).
// Classic script loaded before app.js via a script tag. Defines wf* state/functions,
// renderWF, openWorkflowEditor, loadWFAgents; registers canvas + keyboard listeners.
// Shared globals resolve at call time: api/toast/esc from app.js, t from i18n.js (loaded earlier). Behavior unchanged.
// ── Workflow Editor ──
let wfNodes = [];
let wfConnections = [];
let wfDragging = null;
let wfConnecting = null;
let wfOffset = {x:0,y:0};
let wfSelectedNode = null;
let wfZoom = 1;
let wfPanX = 0, wfPanY = 0;
let wfPanning = false;
let wfDragStartState = null;
let wfPanStart = {x:0,y:0};
let wfUndoStack = [];
let wfRedoStack = [];

function openWorkflowEditor() {
  document.getElementById('wfOverlay').style.display = 'block';
  document.getElementById('wfEditor').style.display = 'flex';
  loadWFAgents();
  renderWF();
}
function closeWorkflowEditor() {
  document.getElementById('wfOverlay').style.display = 'none';
  document.getElementById('wfEditor').style.display = 'none';
}
async function loadWFAgents() {
  try {
    const d = await api('/api/agents');
    const agents = d.agents || [];
    document.getElementById('wfAgentList').innerHTML = agents.map((a,i) => 
      '<div class="wf-agent-item" draggable="true" ' +
      'ondragstart="wfDragAgent(event,'+i+')" ' +
      'data-agent-id="'+esc(a.id)+'" ' +
      'data-agent-name="'+esc(a.displayName||a.id)+'" ' +
      'data-agent-model="'+esc(a.model||'default')+'">' +
      esc(a.displayName||a.id)+'<br><span style="color:#666;font-size:9px">'+esc(a.model||'default')+'</span></div>'
    ).join('');
  } catch(e) {}
}
function wfDragAgent(e, idx) {
  e.dataTransfer.setData('text/plain', document.getElementById('wfAgentList').children[idx]?.textContent||'Agent');
  e.dataTransfer.setData('application/json', JSON.stringify({
    agentId: document.getElementById('wfAgentList').children[idx]?.dataset.agentId,
    agentName: document.getElementById('wfAgentList').children[idx]?.dataset.agentName,
    model: document.getElementById('wfAgentList').children[idx]?.dataset.agentModel
  }));
}
function wfAddStartNode() {
  wfPushUndo();
  wfNodes.push({id:'node-'+Date.now(), type:'start', label:t('wf.startLabel'), x:100, y:100 + wfNodes.filter(n=>n.type==='start').length*80, config:{}});
  renderWF(true);
}
function wfAddAgentNode() {
  const name = prompt(t('wf.nodeNamePh')) || 'Agent';
  wfPushUndo();
  wfNodes.push({id:'node-'+Date.now(), type:'agent', label:name, x:350, y:100 + wfNodes.filter(n=>n.type==='agent').length*120, config:{prompt:t('wf.defaultPrompt'), model:'default'}});
  renderWF(true);
}

// Drag node
document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('wfCanvas')?.addEventListener('dragover', e => e.preventDefault());
  document.getElementById('wfCanvas')?.addEventListener('drop', wfHandleDrop);
});
function wfHandleDrop(e) {
  e.preventDefault();
  const rect = document.getElementById('wfCanvas').getBoundingClientRect();
  const x = e.clientX - rect.left;
  const y = e.clientY - rect.top;
  try {
    const data = JSON.parse(e.dataTransfer.getData('application/json'));
    wfPushUndo();
    wfNodes.push({id:'node-'+Date.now(), type:'agent', label:data.agentName||'Agent', x:x-80, y:y-20, config:{agentId:data.agentId, prompt:'', model:data.model||'default'}});
    renderWF(true);
  } catch(e2) {}
}
// Node drag
document.addEventListener('mousedown', wfMouseDown);
function wfMouseDown(e) {
  // 画布空白区拖。。平移
  const canvasEl = document.getElementById('wfCanvas');
  if (e.target === canvasEl || e.target.id === 'wfNodes' || e.target.id === 'wfConnections') {
    wfPanning = true;
    wfPanStart = {x: e.clientX - wfPanX, y: e.clientY - wfPanY};
    canvasEl.style.cursor = 'grabbing';
    return;
  }
  const nodeEl = e.target.closest('.wf-node');
  if (!nodeEl || e.target.classList.contains('wf-delete') || e.target.classList.contains('wf-connector')) return;
  wfDragStartState = JSON.parse(JSON.stringify(wfNodes)); // 保存移动前状。
  wfDragging = nodeEl.dataset.nodeId;
  const node = wfNodes.find(n => n.id === wfDragging);
  if (!node) return;
  wfOffset = {x: e.clientX - node.x, y: e.clientY - node.y};
  wfSelectedNode = wfDragging;
  e.preventDefault();
}
document.addEventListener('mousemove', e => {
  if (wfPanning) {
    wfPanX = e.clientX - wfPanStart.x;
    wfPanY = e.clientY - wfPanStart.y;
    renderWF();
    return;
  }
  if (!wfDragging) return;
  const node = wfNodes.find(n => n.id === wfDragging);
  if (!node) return;
  node.x = Math.max(0, e.clientX - wfOffset.x);
  node.y = Math.max(0, e.clientY - wfOffset.y);
  renderWF();
});
document.addEventListener('wheel', e => {
  if (!document.getElementById('wfEditor') || document.getElementById('wfEditor').style.display === 'none') return;
  e.preventDefault();
  const zoomDelta = e.deltaY > 0 ? 0.95 : 1.05;
  wfZoom = Math.max(0.2, Math.min(3, wfZoom * zoomDelta));
  renderWF();
}, {passive: false});
document.addEventListener('dblclick', wfDblClick);

function wfDblClick(e) {
  const nodeEl = e.target.closest('.wf-node');
  if (!nodeEl) return;
  const nodeId = nodeEl.dataset.nodeId;
  const node = wfNodes.find(n => n.id === nodeId);
  if (!node || node.type !== 'agent') return;
  const newPrompt = prompt(t('wf.editPrompt'), node.config.prompt || t('wf.defaultPrompt'));
  if (newPrompt !== null) {
    node.config.prompt = newPrompt;
    const newModel = prompt(t('wf.editModel'), node.config.model || 'default');
    if (newModel !== null) node.config.model = newModel;
    renderWF();
  }
}

function wfDeleteNode(nodeId) {
  wfPushUndo();
  wfNodes = wfNodes.filter(n => n.id !== nodeId);
  wfConnections = wfConnections.filter(c => c.from !== nodeId && c.to !== nodeId);
  renderWF(true);
}
function wfStartConnection(nodeId, port) {
  if (port === 'out') wfConnecting = {from: nodeId, x:0, y:0};
}
function wfEndConnection(targetNodeId) {
  if (!wfConnecting) return;
  if (wfConnecting.from !== targetNodeId) {
    wfPushUndo();
    wfConnections.push({from: wfConnecting.from, to: targetNodeId});
    renderWF(true);
  }
  wfConnecting = null;
}
function wfDeleteConnection(from, to) {
  wfPushUndo();
  wfConnections = wfConnections.filter(c => !(c.from === from && c.to === to));
  renderWF(true);
}

document.addEventListener('mouseup', () => { 
  if (wfDragging && wfDragStartState) {
    wfPushUndo(); wfDragStartState = null;
  }
  wfDragging = null; 
  wfPanning = false;
  const canvasEl = document.getElementById('wfCanvas');
  if (canvasEl) canvasEl.style.cursor = '';
});

function renderWF() {
  const container = document.getElementById('wfNodes');
  const svg = document.getElementById('wfConnections');
  if (!container) return;
  container.innerHTML = wfNodes.map(n => 
    '<div class="wf-node'+(n.id===wfSelectedNode?' wf-selected':'')+'" data-node-id="'+n.id+'" style="left:'+n.x+'px;top:'+n.y+'px">' +
    '<div class="wf-header">'+(n.type==='start'?'🟢':'🤖')+' '+esc(n.label)+'</div>' +
    '<div class="wf-body">'+(n.type==='agent'?t('wf.instructionPrefix')+((n.config&&n.config.prompt)||'').slice(0,30):t('wf.flowStart'))+'</div>' +
    '<button class="wf-delete" onclick="event.stopPropagation();wfDeleteNode(\''+n.id+'\')\">×</button>' +
    (n.type!=='start'?'<div class="wf-connector wf-in" title="'+t('wf.inputTitle')+'" onclick="event.stopPropagation();wfEndConnection(\''+n.id+'\')\"></div>':'') +
    '<div class="wf-connector wf-out" title="'+t('wf.outputTitle')+'" onmousedown="event.stopPropagation();wfStartConnection(\''+n.id+'\',\'out\')"></div>' +
    '</div>'
  ).join('');

  // Draw connections
  // 更新缩放标签
  const zoomLabel = document.getElementById('wfZoomLabel');
  if (zoomLabel) zoomLabel.textContent = Math.round(wfZoom*100)+'%';
  svg.innerHTML = '<defs><marker id="wfArrow" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0 L10,5 L0,10 Z" fill="#4a9eff"/></marker></defs>' +
    wfConnections.map(c => {
      const from = wfNodes.find(n=>n.id===c.from);
      const to = wfNodes.find(n=>n.id===c.to);
      if (!from || !to) return '';
      const x1 = from.x + 80, y1 = from.y + 50, x2 = to.x + 80, y2 = to.y;
      return '<line x1="'+x1+'" y1="'+y1+'" x2="'+x2+'" y2="'+y2+'" onclick="wfDeleteConnection(\''+c.from+'\',\''+c.to+'\')" style="pointer-events:all;cursor:pointer" title="'+t('wf.deleteConnTitle')+'"/>';
    }).join('');
}
// ── 撤销/重做 ──
function wfPushUndo() {
  wfUndoStack.push({nodes: JSON.parse(JSON.stringify(wfNodes)), connections: JSON.parse(JSON.stringify(wfConnections))});
  if (wfUndoStack.length > 50) wfUndoStack.shift(); // 最。0。
  wfRedoStack = []; // 新操作清空重做栈
}
function wfUndo() {
  if (wfUndoStack.length === 0) return;
  wfRedoStack.push({nodes: JSON.parse(JSON.stringify(wfNodes)), connections: JSON.parse(JSON.stringify(wfConnections))});
  const prev = wfUndoStack.pop();
  wfNodes = prev.nodes;
  wfConnections = prev.connections;
  renderWF(true); // skip push
}
function wfRedo() {
  if (wfRedoStack.length === 0) return;
  wfUndoStack.push({nodes: JSON.parse(JSON.stringify(wfNodes)), connections: JSON.parse(JSON.stringify(wfConnections))});
  const next = wfRedoStack.pop();
  wfNodes = next.nodes;
  wfConnections = next.connections;
  renderWF(true);
}
document.addEventListener('keydown', e => {
  if (!document.getElementById('wfEditor') || document.getElementById('wfEditor').style.display === 'none') return;
  if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.shiftKey) { e.preventDefault(); wfUndo(); }
  if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || (e.key === 'z' && e.shiftKey))) { e.preventDefault(); wfRedo(); }
});

async function wfSaveToCloud() {
  const name = document.getElementById('wfName').value || t('wf.unnamed');
  const id = 'wf-' + Date.now();
  const data = { nodes: wfNodes, connections: wfConnections };
  try {
    await api('/api/workflows', 'POST', { id, name, data });
    toast(t('wf.saved', {name: name}));
  } catch(e) { toast('⚠' + t('err.saveFail') + ': ' + e.message); }
}
async function wfLoadFromCloud() {
  try {
    const d = await api('/api/workflows');
    if (!d.ok || !d.workflows.length) { toast(t('wf.noSaved')); return; }
    const name = prompt(t('wf.selectWf') + '\n' + d.workflows.map((w,i) => (i+1)+'. '+w.name+' ('+new Date(w.updated_at).toLocaleDateString()+')').join('\n'));
    if (!name) return;
    const idx = parseInt(name) - 1;
    if (idx < 0 || idx >= d.workflows.length) return;
    const detail = await api('/api/workflows/' + d.workflows[idx].id);
    if (detail.ok && detail.workflow) {
      const dd = detail.workflow.data;
      const norm = wfNormalize(dd.nodes, dd.connections);
      wfNodes = norm.nodes;
      wfConnections = norm.connections;
      document.getElementById('wfName').value = detail.workflow.name;
      renderWF();
      toast(t('wf.loaded', {name: detail.workflow.name}));
    }
  } catch(e) { toast('⚠' + t('err.loadFail') + ': ' + e.message); }
}

function wfExportJSON() {
  const name = document.getElementById('wfName').value || t('wf.defaultName');
  const json = {name, nodes:wfNodes, connections:wfConnections, exportedAt:Date.now()};
  const blob = new Blob([JSON.stringify(json,null,2)], {type:'application/json'});
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name+'.json';
  a.click();
  toast(t('wf.exported', {name: name}));
}
// 归一化外部导入的工作流数据（云端/JSON 文件可能来自旧版本或手改，节点缺字段会让 renderWF 崩）
function wfNormalize(nodes, connections) {
  const ok = t => t === 'start' || t === 'agent', num = (v, d) => Number.isFinite(Number(v)) ? Number(v) : d;
  const out = [];
  (Array.isArray(nodes) ? nodes : []).forEach((n, i) => {
    if (!n || typeof n !== 'object' || Array.isArray(n)) return;
    const type = ok(n.type) ? n.type : 'agent';
    out.push({ id: (typeof n.id === 'string' && n.id) || ('node-' + Date.now() + i), type,
      label: typeof n.label === 'string' ? n.label : (type === 'start' ? 'Start' : 'Agent'),
      x: num(n.x, 100), y: num(n.y, 100 + i * 100),
      config: (n.config && typeof n.config === 'object') ? n.config : {} });
  });
  const ids = new Set(out.map(n => n.id));
  // 丢弃指向不存在节点的连线（SVG 里画不出来的幽灵线）与自连线
  const conns = (Array.isArray(connections) ? connections : []).filter(c => c && typeof c === 'object'
    && !Array.isArray(c) && ids.has(c.from) && ids.has(c.to) && c.from !== c.to).map(c => ({ from: c.from, to: c.to }));
  return { nodes: out, connections: conns };
}
function wfImportJSON(e) {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const json = JSON.parse(reader.result);
      const norm = wfNormalize(json.nodes, json.connections);
      wfNodes = norm.nodes;
      wfConnections = norm.connections;
      document.getElementById('wfName').value = json.name || '';
      renderWF();
      toast(t('wf.imported', {n: json.nodes?.length||0}));
    } catch(e2) { toast(t('wf.importFail', {msg: e2.message})); }
  };
  reader.readAsText(file);
}

