/**
 * tool-log.ts — 工具调用参数取证日志（2026-12-30）
 *
 * 事故背景：executor.ts 原日志 `JSON.stringify(toolArgs).slice(0, 200)` 把长命令
 * 切断在 JSON 中间（12-29 20:23 部署取证时，scp && ssh 复合命令被切在 && 之后，
 * 只看日志无法还原到底执行了什么、卡在哪一步，只能猜）。
 * 现在：控制台保留 200 字预览（含剩余字符数提示），超长参数完整落旁路文件
 * data/logs/tool-args.log，既不刷屏也不丢取证信息。
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'fs';
import { dirname, join } from 'path';
import { getDataDir } from '../storage/db.js';

/** 控制台预览上限（字符）。短于该值原样输出，与旧版日志逐字一致 */
export const TOOL_ARGS_PREVIEW_LIMIT = 200;
/** 旁路文件体积上限，超过即滚存为 tool-args.old.log */
const MAX_SIDECAR_BYTES = 8 * 1024 * 1024;
const HINT = '完整参数见 data/logs/tool-args.log';

/** 控制台预览：超长时截断并标注剩余字符数（截断点不再是「看起来像坏 JSON」的裸切片） */
export function previewToolArgs(argsJson: string, limit: number = TOOL_ARGS_PREVIEW_LIMIT): string {
  const s = typeof argsJson === 'string' ? argsJson : String(argsJson ?? '');
  if (s.length <= limit) return s;
  return `${s.slice(0, limit)}…(+${s.length - limit} 字符，${HINT})`;
}

/** 旁路文件路径：与主日志同目录 data/logs/ */
export function toolArgsSidecarPath(): string {
  return join(getDataDir(), 'logs', 'tool-args.log');
}

/** 追加一行完整参数。任何异常都吞掉——取证日志失败绝不能影响工具执行 */
export function writeToolArgsSidecar(line: string, file: string = toolArgsSidecarPath()): boolean {
  try {
    const dir = dirname(file);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    try {
      if (statSync(file).size > MAX_SIDECAR_BYTES) {
        const old = file.replace(/\.log$/, '.old.log');
        try { unlinkSync(old); } catch { /* 旧滚存文件不存在 */ }
        renameSync(file, old);
      }
    } catch { /* 文件尚不存在，直接追加 */ }
    appendFileSync(file, line.endsWith('\n') ? line : `${line}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** 一行完整参数记录的格式化：时间戳 + 调用 ID + 工具名 + 原始 JSON */
export function formatToolArgsRecord(
  callId: string,
  toolName: string,
  argsJson: string,
  now: Date = new Date(),
): string {
  return `${now.toISOString()} [${callId || 'no-id'}] ${toolName} ${argsJson}\n`;
}
