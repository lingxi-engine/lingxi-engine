/**
 * context-offload-20270101.test.ts — 上下文卸载 + node_id 回钻 回归测试 (2027-01-01 P0)
 *
 * 痛点：shell_exec / read_file / list_dir / patch_file 这几个「大户」原本绕过 AI 摘要，
 * 超长输出原样塞进上下文，一次报错刷几千 token，长任务上下文很快被垃圾日志撑爆。
 *
 * 做法：全文落盘 data/context-refs/<nodeId>.md（无损），上下文只留符号摘要 + node_id，
 * AI 用 context_recall(node_id) / context_recall(node_id, grep=...) 回钻。
 *
 * 本测试锁定：短文本不动、长文本卸载且无损可回钻、grep 按行号定位、
 * 开关 LINGXI_CONTEXT_OFFLOAD=0 能整体关闭、context_recall 工具确实注册且可用。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

let tmpDir: string;
let offload: any;
let recallTool: any;

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-offload-'));
  process.env.LINGXI_DATA_DIR = tmpDir;
  process.env.LINGXI_DB_PATH = path.join(tmpDir, 'test.db');
  const db = await import('../storage/db.js');
  await db.initDB(path.join(tmpDir, 'test.db'));
  offload = await import('../memory/context-offload.js');
  const builtin = await import('../tools/builtin.js');
  recallTool = builtin.BUILTIN_TOOLS.find((t: any) => t.tool.name === 'context_recall');
});

describe('上下文卸载 context-offload (2027-01-01 P0)', () => {
  it('短文本原样返回，不落盘', () => {
    const short = 'hello 灵犀';
    expect(offload.maybeOffloadToolResult('shell_exec', short)).toBe(short);
  });

  it('超长文本被卸载：返回符号摘要且含 node_id，全文无损落盘', () => {
    const big = Array.from({ length: 400 }, (_, i) => `line ${i} payload_${i}_xxxxxxxx`).join('\n');
    expect(big.length).toBeGreaterThan(offload.DEFAULT_OFFLOAD_THRESHOLD);

    const digest = offload.maybeOffloadToolResult('shell_exec', big);
    expect(digest.length).toBeLessThan(big.length);
    const m = digest.match(/n[0-9a-f]{8}/);
    expect(m, '摘要必须给出 node_id').toBeTruthy();
    const nodeId = m![0];

    // 落盘文件存在且全文无损
    const file = path.join(offload.offloadRoot(), `${nodeId}.md`);
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toContain('line 399 payload_399_xxxxxxxx');

    // 回钻拿到全文
    const full = offload.recallNode(nodeId);
    expect(full.found).toBe(true);
    expect(full.chars).toBe(big.length);
    expect(full.content).toContain('line 0 payload_0_xxxxxxxx');
    expect(full.content).toContain('line 399 payload_399_xxxxxxxx');
  });

  it('grep 按行号精确定位，不返回全文', () => {
    const big = Array.from({ length: 500 }, (_, i) => `row ${i} some filler text here`).join('\n');
    const digest = offload.maybeOffloadToolResult('read_file', big);
    const nodeId = digest.match(/n[0-9a-f]{8}/)![0];

    const hit = offload.recallNode(nodeId, { grep: 'row 421' });
    expect(hit.found).toBe(true);
    expect(hit.content).toBeUndefined();
    expect(hit.matches.length).toBeGreaterThan(0);
    expect(hit.matches[0]).toContain('L422:'); // 行号从 1 开始
    expect(hit.matches[0]).toContain('row 421');

    const miss = offload.recallNode(nodeId, { grep: 'zz_never_appears' });
    expect(miss.found).toBe(true);
    expect(miss.matches).toEqual([]);
    expect(String(miss.error)).toContain('没有匹配');
  });

  it('listRecent / buildCanvas 能看到刚卸载的节点', () => {
    const big = 'x'.repeat(offload.DEFAULT_OFFLOAD_THRESHOLD + 10);
    const digest = offload.maybeOffloadToolResult('patch_file', big);
    const nodeId = digest.match(/n[0-9a-f]{8}/)![0];

    expect(offload.listRecent(50).some((e: any) => e.nodeId === nodeId)).toBe(true);
    expect(offload.buildCanvas(20)).toContain('graph LR');
  });

  it('不存在的 node_id 报错并提示最近可用节点', () => {
    const r = offload.recallNode('nffffffff');
    expect(r.found).toBe(false);
    expect(String(r.error)).toContain('未找到节点');
  });

  it('LINGXI_CONTEXT_OFFLOAD=0 时整体关闭，长文本原样返回', () => {
    const big = 'y'.repeat(offload.DEFAULT_OFFLOAD_THRESHOLD + 100);
    process.env.LINGXI_CONTEXT_OFFLOAD = '0';
    try {
      expect(offload.isOffloadEnabled()).toBe(false);
      expect(offload.maybeOffloadToolResult('shell_exec', big)).toBe(big);
    } finally {
      delete process.env.LINGXI_CONTEXT_OFFLOAD;
    }
    expect(offload.isOffloadEnabled()).toBe(true);
  });
});

describe('context_recall 工具注册与调用', () => {
  it('已注册到 BUILTIN_TOOLS，且有参数 schema', () => {
    expect(recallTool, 'context_recall 必须注册').toBeTruthy();
    expect(recallTool.tool.name).toBe('context_recall');
    expect(recallTool.tool.parameters.properties.node_id).toBeTruthy();
    expect(recallTool.tool.parameters.properties.grep).toBeTruthy();
  });

  it('handler 回钻全文 / grep / 列最近节点 三种用法都通', async () => {
    const big = Array.from({ length: 600 }, (_, i) => `entry #${i} ==============================`).join('\n');
    const digest = offload.maybeOffloadToolResult('shell_exec', big);
    const nodeId = digest.match(/n[0-9a-f]{8}/)![0];

    const full = await recallTool.handler({ node_id: nodeId, max_chars: 50000 });
    expect(full.found).toBe(true);
    expect(full.content).toContain('entry #599');

    const grep = await recallTool.handler({ node_id: nodeId, grep: 'entry #42 ' });
    expect(grep.matches.length).toBeGreaterThan(0);

    const recent = await recallTool.handler({ list_recent: true, limit: 5 });
    expect(Array.isArray(recent.recent)).toBe(true);
    expect(recent.recent.length).toBeGreaterThan(0);
  });
});
