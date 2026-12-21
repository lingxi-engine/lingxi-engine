/**
 * 可靠地杀掉子进程树（跨平台）
 *
 * 背景：e2e 脚本 spawn 出来的是 `tsx dist/cli.mjs index.ts`，tsx 自己还会再
 * spawn 一个真正的 node 进程（--require tsx preflight）。只调 child.kill()
 * 只能杀掉包装层，内层真正的引擎进程会变成孤儿继续占着端口 —— 这就是
 * 之前"开了一堆实例"的根因。
 *
 * Windows: 用 taskkill /F /T /PID 按进程树整棵杀。
 * POSIX:   spawn 时用 detached:true 建独立进程组，再 kill(-pid)。
 */
import { spawnSync } from 'node:child_process';

export function spawnInOwnGroup(proc, args, opts = {}) {
  const isWin = process.platform === 'win32';
  return proc.spawn(args[0], args.slice(1), {
    ...opts,
    // Windows 下 taskkill /T 靠父子关系，detached 不需要；POSIX 需要进程组
    detached: !isWin,
  });
}

export function killTree(child, label = '') {
  if (!child) return;
  const pid = child.pid;
  if (!pid) return;
  // 已退出就跳过，避免误杀被复用的 pid
  if (child.exitCode !== null && child.exitCode !== undefined) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', timeout: 15000 });
    } else {
      try { process.kill(-pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }
  } catch (e) {
    if (label) console.log('[killTree] ' + label + ' pid=' + pid + ' 清理失败: ' + ((e && e.message) || e));
  }
}

export function killAll(children, labels = []) {
  children.forEach((c, i) => killTree(c, labels[i] || ('child#' + i)));
}
