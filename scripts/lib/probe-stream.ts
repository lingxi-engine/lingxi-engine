/**
 * probe-stream.ts —— 统一活体探针核心：真流式验收（生产 executor 链路 / 裸 SDK 对照）
 * 归口自 scripts/regression/live-stream-check.ts（--executor，默认）
 *        + scripts/regression/raw-stream-probe.ts（--raw）。
 * 配置来源（按优先级）：--base-url/--api-key/--model → 环境变量 PROBE_BASE_URL/PROBE_API_KEY/PROBE_MODEL
 *        → --providers <json> 或 data/providers.json（取 nvidia- 前缀，否则第一个有 key 的）。
 * 不依赖任何测试临时库；干净环境缺配置时退出码 4。
 *
 * 退出码：0=判定通过  1=判定失败  2=运行异常  4=配置缺失
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import OpenAI from 'openai';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const argv = process.argv.slice(2);
const has = (k: string) => argv.includes('--' + k);
const get = (k: string, d = '') => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d; };
const AS_JSON = has('json');
const RAW = has('raw');
const TIMEOUT = Number(get('timeout', '60000'));
const RETRIES = Number(get('retries', '0'));

const log = (...a: unknown[]) => { if (!AS_JSON) console.log(...a); };
function bail(code: number, msg: string): never {
  if (AS_JSON) console.log(JSON.stringify({ ok: false, mode: 'stream', code, verdict: msg }));
  else console.error(`✗ ${msg}`);
  process.exit(code);
}

function resolveConfig(): { baseURL: string; apiKey: string; model: string } {
  const envBase = get('base-url', '') || process.env.PROBE_BASE_URL || '';
  const envKey = get('api-key', '') || process.env.PROBE_API_KEY || '';
  const envModel = get('model', '') || process.env.PROBE_MODEL || '';
  if (envBase && envKey) return { baseURL: envBase, apiKey: envKey, model: envModel || 'nvidia/nemotron-3-super-120b-a12b' };
  const file = get('providers', '') || path.join(ROOT, 'data/providers.json');
  if (!fs.existsSync(file)) bail(4, `缺少 provider 配置：${file} 不存在，且未提供 PROBE_BASE_URL/PROBE_API_KEY（或 --base-url/--api-key）`);
  let list: any[] = [];
  try {
    const providers = JSON.parse(fs.readFileSync(file, 'utf8'));
    list = Array.isArray(providers) ? providers : (providers.providers || []);
  } catch (e: any) { bail(2, `providers 配置解析失败: ${e?.message || e}`); }
  const p = list.find((x: any) => String(x.id || '').startsWith('nvidia-') && (x.apiKey || x.api_key))
    || list.find((x: any) => x.apiKey || x.api_key);
  if (!p) bail(4, 'providers 配置里没有带 apiKey 的 provider');
  return {
    baseURL: p.baseUrl || p.base_url,
    apiKey: p.apiKey || p.api_key,
    model: envModel || 'nvidia/nemotron-3-super-120b-a12b',
  };
}

const cfg = resolveConfig();
const client = new OpenAI({ apiKey: cfg.apiKey, baseURL: cfg.baseURL, timeout: TIMEOUT, maxRetries: RETRIES });

const PROMPT_EXECUTOR = [
  '用中文写一篇 200 字左右的短文，含：',
  '1. 一个二级标题（用 ##）',
  '2. 一个三项无序列表',
  '3. 一个 Markdown 表格（两列三行）',
  '4. 最后一句加粗结论',
  '直接输出 Markdown，不要任何解释。',
].join('\n');
const PROMPT_RAW = '用中文写 150 字短文，含一个 ## 标题和一个三项列表。直接输出 Markdown。';
const DEFAULT_RAW_MODELS = [
  'openai/gpt-oss-20b',
  'z-ai/glm-5.3-flash',
  'nvidia/nemotron-3-super-120b-a12b',
  'deepseek-ai/deepseek-v4-flash-0731',
];

async function runExecutor() {
  const { runToolsLoop } = await import('../../src/tools/executor.js');
  const registryStub: any = { listToolsForAgent: () => [] };
  const t0 = Date.now();
  let firstChunkAt = 0, chunks = 0, chars = 0;
  const result = await runToolsLoop({
    client,
    model: cfg.model,
    messages: [
      { role: 'system', content: '你是中文写作助手。' },
      { role: 'user', content: PROMPT_EXECUTOR },
    ] as any,
    registry: registryStub,
    agentId: 'probe-live',
    maxIterations: 2,
    temperature: 0.7,
    maxTokens: 1200,
    onChunk: (ck: string) => {
      if (!firstChunkAt) firstChunkAt = Date.now();
      chunks++;
      chars += ck.length;
    },
  });
  const total = Date.now() - t0;
  const final = result.finalContent || '';
  const cache = result.messages?.[result.messages.length - 1] as any;
  const streamed = cache?.__streamed === true;
  const checks: [string, boolean][] = [
    ['首块延迟 > 0', firstChunkAt > 0],
    ['chunk 次数 > 5（真增量而非一次性）', chunks > 5],
    ['首块延迟 < 总耗时的 50%（边生成边吐）', firstChunkAt - t0 < total * 0.5],
    ['重组后带 __streamed 标记（走了流式分支）', streamed],
    ['finalContent 非空', final.length > 0],
  ];
  const pass = checks.filter(([, ok]) => ok).length;
  const code = pass === checks.length ? 0 : 1;
  const metrics = { model: cfg.model, firstChunkMs: firstChunkAt ? firstChunkAt - t0 : null, totalMs: total, chunks, chars, streamed, finalLen: final.length };
  if (AS_JSON) {
    console.log(JSON.stringify({ ok: code === 0, mode: 'stream', variant: 'executor', code, metrics, checks: checks.map(([name, ok]) => ({ name, ok })) }, null, 2));
  } else {
    log('─── 活体流式验收（executor 链路）───');
    log('模型            :', cfg.model);
    log('首块延迟(ms)    :', metrics.firstChunkMs ?? 'N/A');
    log('总耗时(ms)      :', total);
    log('chunk 次数      :', chunks);
    log('累计字符数      :', chars);
    log('消息 __streamed :', streamed);
    log('finalContent 长 :', final.length);
    log('正文片段        :', JSON.stringify(final.slice(0, 60)));
    log('\n判定：');
    for (const [name, ok] of checks) log(`  ${ok ? '✓' : '✗'} ${name}`);
    log(`\n通过 ${pass} / ${checks.length}`);
  }
  process.exit(code);
}

async function probeRaw(model: string) {
  const t0 = Date.now();
  let first = 0, chunks = 0, chars = 0, think = 0;
  try {
    const stream: any = await client.chat.completions.create({
      model,
      stream: true,
      max_tokens: 800,
      messages: [
        { role: 'system', content: '你是中文写作助手。' },
        { role: 'user', content: PROMPT_RAW },
      ],
    });
    for await (const c of stream) {
      const d: any = c?.choices?.[0]?.delta || {};
      const txt = d.content || '';
      if (d.reasoning_content) think += String(d.reasoning_content).length;
      if (txt) {
        if (!first) first = Date.now();
        chunks++; chars += txt.length;
      }
    }
    const total = Date.now() - t0;
    log(`${model.padEnd(42)} 首块 ${String(first ? first - t0 : -1).padStart(6)}ms  总 ${String(total).padStart(6)}ms  chunks ${String(chunks).padStart(4)}  content ${String(chars).padStart(5)}字符  reasoning ${think}字符`);
    return { model, firstMs: first ? first - t0 : null, totalMs: total, chunks, chars, ok: true };
  } catch (e: any) {
    const total = Date.now() - t0;
    log(`${model.padEnd(42)} ✗ ${total}ms  ${String(e?.status || '')} ${String(e?.message || e).slice(0, 90)}`);
    return { model, ok: false, error: String(e?.message || e).slice(0, 120) };
  }
}

async function runRaw() {
  const models = get('models', '') ? get('models', '').split(',').map((s) => s.trim()).filter(Boolean) : DEFAULT_RAW_MODELS;
  const out: any[] = [];
  for (const m of models) out.push(await probeRaw(m));
  const viable = out.filter((r) => r.ok && r.chunks > 3);
  const code = viable.length > 0 ? 0 : 1;
  const verdict = viable.length
    ? 'provider 侧流式正常 → 问题若存在就在我们的封装层'
    : '该 provider 端有缓冲/或全在 reasoning，需换模型或改判定口径';
  if (AS_JSON) {
    console.log(JSON.stringify({ ok: code === 0, mode: 'stream', variant: 'raw', code, viable: viable.length, total: models.length, verdict, results: out }, null, 2));
  } else {
    log(`\n真·增量流式的模型数： ${viable.length} / ${models.length}`);
    log(`结论：${verdict}`);
  }
  process.exit(code);
}

(RAW ? runRaw() : runExecutor()).catch((e: any) => bail(2, `活体测试失败: ${e?.message || e}`));
