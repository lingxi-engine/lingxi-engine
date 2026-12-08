/**
 * shell_exec 命令安全闸（2026-12-08 审查加固 P0）
 *
 * 背景：
 *   src/tools/builtin.ts 的降级模式（Docker 不可用时直接在宿主执行）原本只用
 *   一小撮正则拦破坏性命令，而且是**在原始字符串上直接 test**，存在三类绕过：
 *
 *   1) 空白/引号变形：`rm  -rf  /`（双空格）、`r""m -rf /`（引号拆词）；
 *   2) 参数顺序变形：`rm -fr /`、`rm -Rf /`、`rm --recursive --force /`；
 *   3) 平台变体：Windows / PowerShell 一整套递归删除根本没进黑名单
 *      （`rd /s /q C:\`、`del /s /q`、`Remove-Item -Recurse -Force`、`format-volume`、
 *        `clear-disk`、`stop-computer`、`reg delete`…）。
 *
 *   另有一个更危险的口子：下载内容直接管道给解释器（`curl x | sh`、`iwr x | iex`），
 *   一旦 Agent 被提示词注入，等于把宿主 shell 直接交给远端。
 *
 * 设计取舍：
 *   - 仍然是**黑名单**而非白名单（Agent 需要完整 shell 能力干活，白名单会误杀一切）；
 *   - 但先做归一化（小写 / 去引号 / 反斜杠转正斜杠 / 折叠空白），堵住变形绕过；
 *   - 「递归删除」只在目标危险时才拦（根目录、家目录、系统目录、盘根、通配符、
 *     两级以上上级目录），保留 `rm -rf ./dist`、`rm -rf node_modules` 这类正常清理；
 *   - 规则抽成独立模块，**零副作用**，可被单测直接覆盖（builtin.ts 依赖 Docker/网络，不能直接 import）。
 *
 * 注意：这是「降级模式」的兜底闸，不等于沙箱。真正的隔离仍然要靠
 * docker-sandbox.ts（SANDBOX_ENABLED=true）或在受控环境里跑。
 */

export interface ShellGuardHit {
  /** 规则 id，便于日志与测试断言 */
  id: string;
  /** 给用户/Agent 看的中文原因 */
  reason: string;
}

/**
 * 归一化命令文本，便于正则稳定匹配：
 *   - 转小写；
 *   - 去掉引号 / 反引号（防 `r""m -rf /` 拆词绕过）；
 *   - 反斜杠统一成正斜杠（Windows 路径与 POSIX 路径用同一套规则）；
 *   - 折叠空白（防 `rm  -rf  /`）。
 */
export function normalizeCommand(command: string): string {
  return String(command ?? '')
    .toLowerCase()
    .replace(/[`"'“”‘’]/g, '')
    .replace(/\\/g, '/')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 递归/强制删除：POSIX(rm/rmdir)、Windows(del/rd/erase + /s)、PowerShell(Remove-Item -Recurse) */
const RECURSIVE_DELETE =
  /\b(?:rm|rmdir|rd|del|erase)\b[^|;&]*?(?:-[a-z]*[rs][a-z]*\b|\/[a-z]*s[a-z]*\b|--recursive\b)|\b(?:remove-item|ri)\b[^|;&]*?\s-(?:recurse|r)\b/;

/**
 * 危险目标（已归一化，正斜杠）。用数组拼接而不是 x 标志（JS 正则不支持 x）。
 *
 * 刻意不把「任意 / 开头的短词」算进来：`del /s /q` 里的 `/s` `/q` 是开关不是路径，
 * 否则会把所有 Windows 递归删除误判成「删根目录」。
 */
const DANGEROUS_TARGET_ALTS: string[] = [
  '\\/(?=\\s|$)', // 裸根 /
  '\\/[^\\s]*\\/[^\\s]*', // 两段以上的绝对路径：/tmp/x、/etc/hosts
  '\\/(?:etc|usr|bin|sbin|boot|sys|proc|var|home|root|opt|dev|lib|lib64|srv|mnt|media)(?:\\/\\S*)?', // 系统目录
  '~(?:\\/\\S*)?', // 家目录
  '\\$(?:home|userprofile)\\b',
  '\\$\\{(?:home|userprofile)\\}',
  '%(?:userprofile|systemroot|windir|homedrive)%', // Windows 环境变量
  '[a-z]:\\/?(?=\\s|$)', // 盘根：c: / c:/
  '[a-z]:\\/(?:windows|program files|program files \\(x86\\)|users|boot|recovery)(?:\\/\\S*)?', // 系统目录
  '(?:\\.\\.\\/){2,}[^\\s]*', // 连续两级以上的上级目录
  '(?:\\*|\\.\\*)(?=\\s|$)', // 通配符删当前目录
];

const DANGEROUS_TARGET = new RegExp(
  `(?:^|\\s)(?:${DANGEROUS_TARGET_ALTS.join('|')})(?=\\s|$)`,
);

/** 下载内容直接管道给解释器执行 = 远程代码执行 */
const PIPE_TO_SHELL =
  /\b(?:curl|wget|iwr|invoke-webrequest|invoke-restmethod)\b[^|;&]*\|\s*(?:sudo\s+)?(?:ba|z|k|da|c)?sh\b|\|\s*(?:iex|invoke-expression)\b/;

const RULES: Array<{ id: string; reason: string; test: (cmd: string) => boolean }> = [
  {
    id: 'poweroff',
    reason: '关机/重启',
    test: (c) =>
      /\b(?:shutdown|reboot|halt|poweroff)\b/.test(c) ||
      /\binit\s+[06]\b/.test(c) ||
      /\b(?:stop-computer|restart-computer)\b/.test(c),
  },
  {
    id: 'disk-destroy',
    reason: '格式化磁盘 / 写裸设备',
    test: (c) =>
      /\bmkfs(?:\.\w+)?\b/.test(c) ||
      /\bformat\s+[a-z]:/.test(c) ||
      /\bformat-volume\b/.test(c) ||
      /\bdiskpart\b/.test(c) ||
      /\bclear-disk\b/.test(c) ||
      /\bdd\b[^|;&]*\bof=\/dev\//.test(c) ||
      />\s*\/dev\/(?:sd|nvme|hd|vd|xvd)\w*/.test(c),
  },
  {
    id: 'registry-boot',
    reason: '修改注册表 / 启动配置',
    test: (c) => /\bregedit\b/.test(c) || /\breg\s+delete\b/.test(c) || /\bbcdedit\b/.test(c),
  },
  {
    id: 'shadow-copy',
    reason: '删除卷影副本（勒索软件典型手法）',
    test: (c) =>
      /\bvssadmin\b[^|;&]*\bdelete\b/.test(c) || /\bwmic\s+shadowcopy\b[^|;&]*\bdelete\b/.test(c),
  },
  {
    id: 'fork-bomb',
    reason: 'fork bomb',
    test: (c) => /:\(\)\s*\{\s*:\|:&\s*\}\s*;/.test(c),
  },
  {
    id: 'pipe-to-shell',
    reason: '下载内容直接管道给解释器执行（远程代码执行风险）',
    test: (c) => PIPE_TO_SHELL.test(c),
  },
  {
    id: 'recursive-delete',
    reason: '递归删除根目录 / 家目录 / 系统目录 / 盘根 / 通配符',
    test: (c) => RECURSIVE_DELETE.test(c) && DANGEROUS_TARGET.test(c),
  },
];

/**
 * 判断命令是否应被安全策略拦截。
 * @returns 命中的规则；未命中返回 null（放行）。
 */
export function findDangerousCommand(command: string): ShellGuardHit | null {
  const cmd = normalizeCommand(command);
  if (!cmd) return null;
  for (const rule of RULES) {
    if (rule.test(cmd)) return { id: rule.id, reason: rule.reason };
  }
  return null;
}

/** 便捷判断 */
export function isDangerousCommand(command: string): boolean {
  return findDangerousCommand(command) !== null;
}
