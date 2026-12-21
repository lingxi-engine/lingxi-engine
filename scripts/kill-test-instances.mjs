/**
 * 清理本机残留的测试实例（只杀指定端口上的监听进程，默认保留 3456 主引擎）
 * 用法: node scripts/kill-test-instances.mjs [端口...]
 *   默认端口: 3461 3462 3463 3471 3472 3481 3482 3491 3492 3501 3502 3511 3512
 */
import { execSync } from 'node:child_process';

const DEFAULT_PORTS = [3461, 3462, 3463, 3471, 3472, 3481, 3482, 3491, 3492, 3501, 3502, 3511, 3512];
const PROTECTED = new Set([3456]);
const ports = process.argv.slice(2).map(Number).filter(Boolean);
const targets = (ports.length ? ports : DEFAULT_PORTS).filter(p => !PROTECTED.has(p));

function listenersOn(port) {
  try {
    const out = execSync('netstat -ano', { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    const pids = new Set();
    for (const line of out.split(/\r?\n/)) {
      if (!/LISTENING/i.test(line)) continue;
      const m = line.match(/^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)/i);
      if (m && Number(m[1]) === port) pids.add(Number(m[2]));
    }
    return [...pids];
  } catch (e) {
    console.log('  netstat 失败: ' + e.message);
    return [];
  }
}

let killed = 0, left = 0;
for (const port of targets) {
  const pids = listenersOn(port);
  if (!pids.length) { console.log('port ' + port + ': 没有监听（已清理）'); continue; }
  for (const pid of pids) {
    try {
      execSync('taskkill /F /T /PID ' + pid, { stdio: 'ignore' });
      console.log('port ' + port + ': 已结束 pid ' + pid + ' 及其进程树');
      killed++;
    } catch (e) {
      console.log('port ' + port + ': 结束 pid ' + pid + ' 失败 -> ' + String(e.message).slice(0, 120));
      left++;
    }
  }
}

console.log('\n---- 清理后仍在监听的 34xx/35xx 端口 ----');
try {
  const out = execSync('netstat -ano', { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  const lines = out.split(/\r?\n/).filter(l => /LISTENING/i.test(l) && /:3[45]\d\d\b/.test(l));
  if (!lines.length) console.log('(无)');
  else lines.forEach(l => console.log(l.trim()));
} catch {}
console.log('\n已结束进程数: ' + killed + (left ? '，失败: ' + left : ''));
