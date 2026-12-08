/**
 * AI 调用统一埋点（2026-12-04 新增）
 *
 * 背景：工程里有 25+ 处直接 `client.chat.completions.create(...)`（router / executor /
 * compaction / critic / debate / dreamer / subagent / vision / rag ...），此前没有任何
 * 统一的耗时 / token / 失败率观测，"哪个模型慢、哪个场景烧钱、失败集中在哪"全靠猜。
 * 逐个调用点加埋点要改 20 多个文件、还容易漏；这里改为在 **OpenAI SDK 原型** 上打
 * 一个补丁（Completions.prototype.create），一处生效、覆盖所有客户端与调用点，
 * 且不需要改动任何业务代码。
 *
 * 关键设计：
 *  1) 顺序无关：hub 的 ensureKimiTempCompat() 会在实例上挂一层自己的 create 包装。
 *     这里用「原型 accessor + setter」把实例级包装也纳入埋点，并用 options 上的
 *     不可枚举 Symbol 标记做去重，保证同一请求只记一条、不会重复计数。
 *  2) 永不抛错、绝不改写请求体（除已有 kimi temperature 兼容外不做任何 body 变更），
 *     观测失败只打 warn。
 *  3) 流式：包装 stream 的 [Symbol.asyncIterator]，统计 chunk 数 / TTFB / 结束状态；
 *     提前 break 记为 aborted。不改 stream_options（避免部分 provider 400）。
 *  4) 场景识别：优先 options.__scene，其次调用栈里第一个业务模块（src/...），
 *     例如 core/compaction、tools/executor、ai/hub 会被跳过（它是包装层）。
 *  5) 健康探针（model-health 的 1 条 ping + max_tokens<=8）标记为 scene=probe，
 *     统计默认排除，避免污染业务指标。
 *
 * 开关：环境变量 AI_METRICS=0 可整体关闭。
 */
import { randomUUID } from 'crypto';
import OpenAI from 'openai';
import { recordAiCall, type AiCallRecord, type AiCallStatus } from '../storage/ai-calls.js';

/** 标记「本次请求已被埋点」，用于去重（不可枚举，不会进入请求头/请求体） */
const MARK = Symbol.for('lingxi.aiMetrics.inflight');

/** 需要跳过的包装层模块（它们不是真实业务场景） */
const SCENE_SKIP = ['ai-metrics', 'ai/hub', 'node_modules', 'internal/'];

let installed = false;
let enabled = process.env.AI_METRICS !== '0';

export function setAiMetricsEnabled(v: boolean): void {
  enabled = !!v;
}

export function isAiMetricsInstalled(): boolean {
  return installed;
}

/** 从调用栈推断业务场景：第一个属于 src/ 且不在包装层里的模块 */
function sceneFromStack(): string {
  try {
    const stack = new Error().stack || '';
    for (const line of stack.split('\n').slice(1)) {
      const lower = line.toLowerCase();
      if (SCENE_SKIP.some(s => lower.includes(s))) continue;
      const m = line.match(/[\\/](src[\\/][^\s():]+?\.(?:ts|tsx|js|mjs|cjs))/);
      if (m) {
        return m[1]
          .replace(/\\/g, '/')
          .replace(/^src\//, '')
          .replace(/\.(ts|tsx|js|mjs|cjs)$/, '');
      }
    }
  } catch { /* ignore */ }
  return 'unknown';
}

function isProbeBody(body: any): boolean {
  try {
    if (!body || !Array.isArray(body.messages) || body.messages.length !== 1) return false;
    const m = body.messages[0];
    const content = typeof m?.content === 'string' ? m.content : '';
    const maxTokens = Number(body.max_tokens ?? body.max_completion_tokens ?? 0);
    return content.trim().toLowerCase() === 'ping' && maxTokens > 0 && maxTokens <= 8;
  } catch {
    return false;
  }
}

function providerOf(self: any): string | undefined {
  try {
    const baseUrl = self?._client?.baseURL || self?._client?.baseUrl || self?.baseURL;
    if (!baseUrl) return undefined;
    return new URL(String(baseUrl)).hostname;
  } catch {
    return undefined;
  }
}

function usageOf(resp: any): { prompt?: number; completion?: number; total?: number } {
  const u = resp?.usage;
  if (!u) return {};
  const prompt = Number(u.prompt_tokens ?? u.input_tokens ?? NaN);
  const completion = Number(u.completion_tokens ?? u.output_tokens ?? NaN);
  const total = Number(u.total_tokens ?? NaN);
  return {
    prompt: Number.isFinite(prompt) ? prompt : undefined,
    completion: Number.isFinite(completion) ? completion : undefined,
    total: Number.isFinite(total) ? total : undefined,
  };
}

interface CallCtx {
  requestId: string;
  scene: string;
  model: string;
  provider?: string;
  streaming: boolean;
  start: number;
}

function emit(ctx: CallCtx, status: AiCallStatus, extra: Partial<AiCallRecord> = {}): void {
  try {
    recordAiCall({
      requestId: ctx.requestId,
      scene: ctx.scene,
      model: ctx.model,
      provider: ctx.provider,
      streaming: ctx.streaming,
      status,
      durationMs: Date.now() - ctx.start,
      createdAt: ctx.start,
      ...extra,
    });
  } catch { /* 观测永不影响主链路 */ }
}

function errorInfo(err: any): { httpStatus?: number; error: string } {
  const httpStatus = typeof err?.status === 'number' ? err.status : undefined;
  const name = err?.name ? String(err.name) : '';
  const msg = err?.message ? String(err.message) : String(err ?? 'unknown');
  const text = name && !msg.startsWith(name) ? `${name}: ${msg}` : msg;
  return { httpStatus, error: text.slice(0, 500) };
}

/** 包装流式响应：只在真正迭代时统计，结束/异常/提前退出都会落一条记录 */
function instrumentStream(stream: any, ctx: CallCtx): any {
  try {
    const sym = Symbol.asyncIterator;
    const orig = stream?.[sym];
    if (typeof orig !== 'function') return stream;
    let recorded = false;
    const finish = (status: AiCallStatus, extra: Partial<AiCallRecord>) => {
      if (recorded) return;
      recorded = true;
      emit(ctx, status, extra);
    };
    Object.defineProperty(stream, sym, {
      configurable: true,
      enumerable: false,
      writable: true,
      value (this: any) {
        const it = orig.call(this);
        return (async function* () {
          let chunks = 0;
          let ttfbMs: number | undefined;
          let usage: any;
          try {
            for await (const chunk of it as any) {
              chunks++;
              if (ttfbMs === undefined) ttfbMs = Date.now() - ctx.start;
              if ((chunk as any)?.usage) usage = (chunk as any).usage;
              yield chunk;
            }
            finish('ok', { chunks, ttfbMs, ...tokenFields(usage) });
          } catch (e: any) {
            finish('error', { chunks, ttfbMs, ...tokenFields(usage), ...errorInfo(e) });
            throw e;
          } finally {
            // 提前 break / return / throw 之后走到这里：只补记 aborted，不会覆盖已记录的结果
            finish('aborted', { chunks, ttfbMs, ...tokenFields(usage) });
          }
        })();
      },
    });
  } catch { /* 包装失败就当没埋点 */ }
  return stream;
}

function tokenFields(usage: any): Partial<AiCallRecord> {
  if (!usage) return {};
  const u = usageOf({ usage });
  return { promptTokens: u.prompt, completionTokens: u.completion, totalTokens: u.total };
}

/** 生成包装函数（real 可以是 SDK 原型方法，也可以是 hub 挂的实例级包装） */
function wrapCreate(real: (...args: any[]) => any): (...args: any[]) => any {
  const wrapped = function (this: any, body: any, options?: any) {
    if (!enabled) return real.call(this, body, options);
    // 已被上层埋点接管（同一请求链），直接透传，避免重复计数
    if (options && typeof options === 'object' && (options as any)[MARK]) {
      return real.call(this, body, options);
    }

    const opts: any = options && typeof options === 'object' ? options : {};
    try {
      Object.defineProperty(opts, MARK, { value: true, enumerable: false, configurable: true });
    } catch { /* options 被冻结：退化为可能重复计数，不影响主链路 */ }

    const ctx: CallCtx = {
      requestId: randomUUID(),
      scene: String(opts.__scene || body?.__scene || (isProbeBody(body) ? 'probe' : sceneFromStack())),
      model: String(body?.model || 'unknown'),
      provider: providerOf(this),
      streaming: body?.stream === true,
      start: Date.now(),
    };

    let p: any;
    try {
      p = real.call(this, body, opts);
    } catch (e: any) {
      emit(ctx, 'error', errorInfo(e));
      throw e;
    }
    if (!p || typeof p.then !== 'function') return p;

    return p.then(
      (resp: any) => {
        if (ctx.streaming && resp && typeof resp[Symbol.asyncIterator] === 'function') {
          return instrumentStream(resp, ctx);
        }
        const u = usageOf(resp);
        emit(ctx, 'ok', { promptTokens: u.prompt, completionTokens: u.completion, totalTokens: u.total });
        return resp;
      },
      (err: any) => {
        emit(ctx, 'error', errorInfo(err));
        throw err;
      },
    );
  };
  try {
    Object.defineProperty(wrapped, '__aiMetrics', { value: true, enumerable: false });
    Object.defineProperty(wrapped, 'name', { value: 'create', configurable: true });
  } catch { /* ignore */ }
  return wrapped;
}

/**
 * 安装埋点（幂等）。用原型 accessor：
 *   - 未被实例覆盖时，读到的就是埋点版；
 *   - 业务代码往实例上挂 create 包装时（hub 的 kimi 兼容层），setter 把它也包一层，
 *     因此与安装顺序无关。
 */
export function installAiMetrics(): boolean {
  if (installed) return true;
  try {
    const Completions: any = (OpenAI as any)?.Chat?.Completions;
    const proto = Completions?.prototype;
    if (!proto || typeof proto.create !== 'function') {
      console.warn('[AI-Metrics] OpenAI SDK 结构不符合预期（Chat.Completions.prototype.create 缺失），观测未启用');
      return false;
    }
    const real = proto.create;
    const wrapped = wrapCreate(real);
    installed = true;
    Object.defineProperty(proto, 'create', {
      configurable: true,
      enumerable: false,
      get() { return wrapped; },
      set(v: any) {
        if (typeof v !== 'function') return;
        const next = (v as any).__aiMetrics ? v : wrapCreate(v);
        Object.defineProperty(this, 'create', {
          value: next, writable: true, configurable: true, enumerable: false,
        });
      },
    });
    console.log('[AI-Metrics] 已安装全局 AI 调用观测（AI_METRICS=0 可关闭）');
    return true;
  } catch (e: any) {
    console.warn('[AI-Metrics] 安装失败，观测未启用:', e?.message || e);
    return false;
  }
}

// 顶层副作用：任何 import 本模块的入口都会尽早安装（早于 hub 首次 getClient 包装）
installAiMetrics();
