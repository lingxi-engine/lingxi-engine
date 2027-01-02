/**
 * context-offload.ts — 上下文卸载 + 符号记忆 + node_id 回钻（2027-01-01 P0）
 *
 * 灵感来源：TencentCloud/TencentDB-Agent-Memory（GitHub 31.8k star）的「分层短期记忆」
 * 与「符号化记忆」范式，见 workspace/github-learn-next-20270101.md 第 1 节。
 *
 * 解决的具体痛点：shell_exec / read_file / list_dir / patch_file 这几个大户原本
 * 绕过了 AI 摘要（executor.ts 里有白名单豁免），超长输出原样塞进上下文，
 * 一次 shell 报错刷几千 token，长任务上下文很快被垃圾日志撑爆。
 *
 * 做法（不叫 AI 摘要，零额外模型成本、零信息丢失）：
 *   1. 全文落盘 data/context-refs/<nodeId>.md（无损，可回钻）
 *   2. 上下文只留一段「符号摘要」：尺寸 + 退出码 + 关键信号行 + 首段预览 + node_id
 *   3. AI 需要细节时调 context_recall(node_id)，或 context_recall(node_id, grep="关键词")
 *      按行号精确定位 —— 想读多少读多少，自主权仍在 AI 手里。
 *
 * 刻意「不设硬闸」：只换载体，不删信息、不拦调用、不改工具语义。
 * 可用 LINGXI_CONTEXT_OFFLOAD=0 整体关闭，LINGXI_OFFLOAD_THRESHOLD 调阈值。
 */
import { createHash } from 'crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { getDataDir } from '../storage/db.js';

/** 触发卸载的字符阈值（默认 8000 字符 ≈ 2k~3k token） */
export const DEFAULT_OFFLOAD_THRESHOLD = 8000;
/** 摘要里保留的首段预览字符数 */
const PREVIEW_CHARS = 500;
/** 摘要里最多列举的关键信号行数 */
const MAX_SIGNAL_LINES = 4;
/** grep 定位最多返回的匹配行数 */
const MAX_GREP_MATCHES = 40;

/** 开关：默认开启，LINGXI_CONTEXT_OFFLOAD=0 可整体关闭 */
export function isOffloadEnabled(): boolean {
  return String(process.env.LINGXI_CONTEXT_OFFLOAD ?? '1') !== '0';
}

/** 阈值：环境变量可调，非法值回退默认 */
export function offloadThreshold(): number {
  const raw = Number(process.env.LINGXI_OFFLOAD_THRESHOLD);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_OFFLOAD_THRESHOLD;
}

/** 卸载根目录：data/context-refs/ */
export function offloadRoot(): string {
  return join(getDataDir(), 'context-refs');
}

function sha8(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 8);
}

/** 节点 ID：n + 8 位哈希，可 grep、可去重（同工具+同时间+同内容前缀 → 同 ID） */
export function makeNodeId(toolName: string, text: string, now: number = Date.now()): string {
  return `n${sha8(`${toolName}|${now}|${text.length}|${text.slice(0, 64)}`)}`;
}

/** 摘要文本里的 Mermaid 标签：去引号、压换行、截断，保证语法不破 */
function mermaidLabel(raw: string, limit: number = 90): string {
  const s = raw
    .replace(/\r/g, '')
    .replace(/\n/g, ' ⏎ ')
    .replace(/"/g, "'")
    .replace(/</g, '‹')
    .replace(/>/g, '›')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > limit ? `${s.slice(0, limit)}…` : s;
}

/** 关键信号行：报错/失败/找不到/超时这类一行顶一千字的行 */
const SIGNAL_RE =
  /(error|exception|fail(?:ed|ure)?|cannot|can't|denied|not found|timed?\s?out|traceback|✗|❌|错误|失败|异常)/i;

interface SignalHit {
  lineNo: number;
  text: string;
}

/** 抽取信号行（带行号，便于回钻定位） */
export function extractSignalLines(text: string, max: number = MAX_SIGNAL_LINES): SignalHit[] {
  const hits: SignalHit[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length && hits.length < max; i++) {
    const line = lines[i].trim();
    if (line.length < 4) continue;
    if (!SIGNAL_RE.test(line)) continue;
    hits.push({ lineNo: i + 1, text: line.slice(0, 140) });
  }
  return hits;
}

interface JsonFacts {
  keys: string[];
  exitCode?: string;
  stderrHead?: string;
  stdoutBytes?: number;
}

/** 若文本是 JSON 对象，抽结构化事实（shell_exec 的 {stdout, stderr, exitCode} 就靠这个） */
export function extractJsonFacts(text: string): JsonFacts | null {
  const s = text.trim();
  if (!s.startsWith('{') || !s.endsWith('}')) return null;
  try {
    const obj = JSON.parse(s) as Record<string, unknown>;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const facts: JsonFacts = { keys: Object.keys(obj).slice(0, 12) };
    if (obj.exitCode !== undefined && obj.exitCode !== null) facts.exitCode = String(obj.exitCode);
    if (typeof obj.stderr === 'string' && obj.stderr.trim()) facts.stderrHead = obj.stderr.trim().slice(0, 140);
    if (typeof obj.stdout === 'string') facts.stdoutBytes = obj.stdout.length;
    return facts;
  } catch {
    return null;
  }
}

/** 数字千分位，纯粹为了人/模型读数舒服 */
function n(x: number): string {
  return x.toLocaleString('en-US');
}

/**
 * 构造符号摘要（注入上下文的替代品）。
 * 确定性生成，不调模型 —— 同样的输入永远同样的输出，方便测试与复现。
 */
export function buildDigest(toolName: string, nodeId: string, text: string, refRel: string): string {
  const lineCount = text.split(/\r?\n/).length;
  const facts = extractJsonFacts(text);
  const hits = extractSignalLines(text);

  const headBits = [`${toolName}`, `${n(text.length)} 字符`, `${n(lineCount)} 行`];
  if (facts?.exitCode !== undefined) headBits.push(`exitCode=${facts.exitCode}`);
  if (facts?.stdoutBytes !== undefined) headBits.push(`stdout ${n(facts.stdoutBytes)} 字符`);
  if (facts?.keys.length) headBits.push(`字段 ${facts.keys.join('/')}`);

  const graph: string[] = [];
  graph.push('```mermaid');
  graph.push('graph LR');
  graph.push(`  ${nodeId}["${mermaidLabel(headBits.join(' · '))}"]`);
  graph.push(`  ${nodeId} --> FULL["全文 ${n(text.length)} 字符<br/>ref=${mermaidLabel(refRel, 60)}"]`);
  if (facts?.stderrHead) {
    graph.push(`  ${nodeId} --> ERR["stderr: ${mermaidLabel(facts.stderrHead, 80)}"]`);
  }
  hits.forEach((h, i) => {
    graph.push(`  ${nodeId} --> S${i + 1}["L${h.lineNo}: ${mermaidLabel(h.text, 80)}"]`);
  });
  graph.push('```');

  const preview = text.slice(0, PREVIEW_CHARS).replace(/\s+/g, ' ').trim();
  const parts = [
    `[上下文卸载] ${toolName} 输出 ${n(text.length)} 字符 / ${n(lineCount)} 行，全文已落盘（无损）。`,
    graph.join('\n'),
    `预览（前 ${PREVIEW_CHARS} 字符）：${preview}${text.length > PREVIEW_CHARS ? '…' : ''}`,
    `取全文 → context_recall(node_id="${nodeId}")；定位关键行 → context_recall(node_id="${nodeId}", grep="关键词")`,
  ];
  return parts.join('\n');
}

interface IndexEntry {
  nodeId: string;
  tool: string;
  chars: number;
  lines: number;
  ref: string;
  at: string;
}

function indexPath(): string {
  return join(offloadRoot(), 'index.jsonl');
}

function appendIndex(entry: IndexEntry): void {
  try {
    appendFileSync(indexPath(), `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    /* 索引追加失败不影响卸载主流程 */
  }
}

/**
 * 执行卸载：超阈值则落盘并返回符号摘要，否则原样返回。
 * 任何 IO 异常都回退为原文 —— 卸载失败绝不能吃掉工具结果。
 */
export function maybeOffloadToolResult(
  toolName: string,
  text: string,
  opts: { threshold?: number; now?: number } = {},
): string {
  if (!isOffloadEnabled()) return text;
  const threshold = opts.threshold ?? offloadThreshold();
  if (typeof text !== 'string' || text.length <= threshold) return text;
  try {
    const nodeId = makeNodeId(toolName, text, opts.now ?? Date.now());
    const root = offloadRoot();
    if (!existsSync(root)) mkdirSync(root, { recursive: true });
    const refRel = `context-refs/${nodeId}.md`;
    const head = `<!-- node_id: ${nodeId} tool: ${toolName} chars: ${text.length} at: ${new Date(opts.now ?? Date.now()).toISOString()} -->\n`;
    writeFileSync(join(root, `${nodeId}.md`), head + text, 'utf8');
    appendIndex({
      nodeId,
      tool: toolName,
      chars: text.length,
      lines: text.split(/\r?\n/).length,
      ref: refRel,
      at: new Date(opts.now ?? Date.now()).toISOString(),
    });
    return buildDigest(toolName, nodeId, text, refRel);
  } catch {
    return text;
  }
}

export interface RecallResult {
  nodeId: string;
  found: boolean;
  chars?: number;
  lines?: number;
  ref?: string;
  matches?: string[];
  content?: string;
  truncated?: boolean;
  error?: string;
}

/** 回钻：取全文，或用 grep 按行号定位 */
export function recallNode(
  nodeId: string,
  opts: { grep?: string; maxChars?: number } = {},
): RecallResult {
  const id = String(nodeId || '').trim();
  if (!id) return { nodeId: id, found: false, error: '缺少 node_id' };
  const file = join(offloadRoot(), `${id}.md`);
  if (!existsSync(file)) {
    const recent = listRecent(5).map((e) => e.nodeId);
    return {
      nodeId: id,
      found: false,
      error: `未找到节点 ${id}${recent.length ? `（最近可用的：${recent.join(', ')}）` : ''}`,
    };
  }
  try {
    const raw = readFileSync(file, 'utf8');
    const body = raw.startsWith('<!--') ? raw.slice(raw.indexOf('-->') + 3).replace(/^\r?\n/, '') : raw;
    const allLines = body.split(/\r?\n/);
    const ref = `context-refs/${id}.md`;

    const grep = String(opts.grep ?? '').trim();
    if (grep) {
      const needle = grep.toLowerCase();
      const matches: string[] = [];
      for (let i = 0; i < allLines.length && matches.length < MAX_GREP_MATCHES; i++) {
        if (allLines[i].toLowerCase().includes(needle)) {
          matches.push(`L${i + 1}: ${allLines[i].trim().slice(0, 200)}`);
        }
      }
      return {
        nodeId: id,
        found: true,
        ref,
        chars: body.length,
        lines: allLines.length,
        matches,
        error: matches.length ? undefined : `全文里没有匹配「${grep}」的行`,
      };
    }

    const maxChars = opts.maxChars && opts.maxChars > 0 ? opts.maxChars : 20000;
    const truncated = body.length > maxChars;
    return {
      nodeId: id,
      found: true,
      ref,
      chars: body.length,
      lines: allLines.length,
      content: truncated
        ? `${body.slice(0, maxChars)}\n…[共 ${n(body.length)} 字符，已返回前 ${n(maxChars)}；需要更多请调大 max_chars 或用 grep 定位]`
        : body,
      truncated,
    };
  } catch (e) {
    return { nodeId: id, found: false, error: `读取失败: ${(e as Error).message}` };
  }
}

/** 最近卸载节点（从索引尾部读，索引损坏时返回空数组而不是抛错） */
export function listRecent(limit: number = 20): IndexEntry[] {
  try {
    const file = indexPath();
    if (!existsSync(file)) return [];
    const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim());
    const out: IndexEntry[] = [];
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      try {
        out.push(JSON.parse(lines[i]) as IndexEntry);
      } catch {
        /* 跳过坏行 */
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** 紧凑画布：把最近卸载节点串成一张 Mermaid 图（给 AI 一眼看全局） */
export function buildCanvas(limit: number = 20): string {
  const nodes = listRecent(limit).reverse();
  if (!nodes.length) return '（暂无卸载节点）';
  const out = ['```mermaid', 'graph LR'];
  nodes.forEach((e) => {
    out.push(`  ${e.nodeId}["${mermaidLabel(`${e.tool} · ${n(e.chars)} 字符 · ${n(e.lines)} 行`, 70)}"]`);
  });
  for (let i = 1; i < nodes.length; i++) {
    out.push(`  ${nodes[i - 1].nodeId} --> ${nodes[i].nodeId}`);
  }
  out.push('```');
  return out.join('\n');
}
