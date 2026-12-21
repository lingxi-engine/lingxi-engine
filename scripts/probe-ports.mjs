/**
 * 扫一遍本机可能开着的灵犀实例（只读 health 探测）
 * 用法: node scripts/probe-ports.mjs 3456 3461 3462 ...
 */
const ports = process.argv.slice(2).map(Number);
const list = ports.length ? ports : [3456, 3461, 3462, 3463, 3471, 3472, 3481, 3482, 3491, 3492];

const pad = (s, n) => String(s).padEnd(n, ' ');
console.log('\n' + pad('端口', 8) + pad('版本', 10) + pad('commit', 10) + pad('实例/身份', 30) + 'peers');
console.log('-'.repeat(80));

for (const port of list) {
  const base = 'http://127.0.0.1:' + port;
  let ver = '-', commit = '-', id = '-', peers = '-';
  try {
    const r = await fetch(base + '/api/health', { signal: AbortSignal.timeout(3000) });
    const h = await r.json();
    ver = h.version || '-';
    commit = (h.commit || '-').slice(0, 8);
    id = 'agents=' + (h.agents ?? '?') + ' up=' + (h.uptime ?? '?') + 's';
  } catch {
    console.log(pad(String(port), 8) + pad('DOWN', 10) + pad('-', 10) + pad('(无响应/非灵犀)', 30) + '-');
    continue;
  }
  try {
    const r2 = await fetch(base + '/api/lan/peers', { signal: AbortSignal.timeout(3000) });
    const j2 = await r2.json();
    peers = String(j2.count ?? (j2.peers ? j2.peers.length : '?'));
  } catch {}
  console.log(pad(String(port), 8) + pad(ver, 10) + pad(commit, 10) + pad(id, 30) + peers);
}
console.log('-'.repeat(80));
