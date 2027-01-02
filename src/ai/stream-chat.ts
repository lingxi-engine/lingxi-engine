/**
 * stream-chat.ts — 统一流式请求层（FIX-TIMEOUT 2027-01）
 *
 * 解决「思考型模型 / 复杂任务必然超时」的根因：
 *   旧实现里 SDK client 统一 timeout=120s，且该超时对流式请求同样生效
 *   （openai-node 用 AbortSignal.timeout 包住整个 fetch，含 body 流读取）。
 *   思考模型光 reasoning 就可能超过 2 分钟 → 无论流式与否都被掐断。
 *
 * 本层提供三层保护，全部可用环境变量调节：
 *   1) 永远 stream:true —— 部分网关（NIM 等）非流式会挂起；流式边生成边收，
 *      思考过程通过 onThink 实时上抛，不再是「黑盒等待」。
 *   2) 空闲超时（AI_STREAM_IDLE_TIMEOUT_MS，默认 90s）—— 只有「长时间没有任何
 *      chunk」才算挂死。模型思考 10 分钟但持续吐 reasoning chunk 就不会被杀。
 *      首 chunk 前更宽松（AI_STREAM_FIRST_CHUNK_TIMEOUT_MS，默认 180s），
 *      容忍排队 / prefill 慢的供应商。
 *   3) 总时长上限（AI_STREAM_HARD_TIMEOUT_MS，默认 30min）—— 防无限挂死，
 *      并以 per-request timeout 覆盖 SDK client 的默认值。
 *
 * 外部 signal（用户停止 / 任务级超时）优先透传：外部 abort 时抛 name='AbortError'，
 * 与既有上层判断兼容。
 *
 * 兼容性兜底：
 *   - 网关不认识 stream_options → 去掉后重试一次；
 *   - 供应商完全不支持流式（400/404/422 且提到 stream）→ 回退非流式，
 *     同样带 per-request 大超时。
 *   - 网关忽略 stream:true 直接返回完整响应对象（非异步可迭代）→ 按完整响应解析，
 *     不强行 for-await（否则 TypeError；也兼容非流式测试 mock）。
 */

export interface StreamChatOptions {
  /** OpenAI 兼容 client（任意 provider） */
  client: any;
  /** 完整请求体（model/messages/temperature/max_tokens/tools/...），stream 字段由本层接管 */
  params: Record<string, any>;
  /** 外部取消信号（用户停止 / 任务超时） */
  signal?: AbortSignal;
  /** 空闲超时 ms（默认 env AI_STREAM_IDLE_TIMEOUT_MS || 90000） */
  idleTimeoutMs?: number;
  /** 首 chunk 前的空闲超时 ms（默认 env AI_STREAM_FIRST_CHUNK_TIMEOUT_MS || 180000） */
  firstChunkTimeoutMs?: number;
  /** 总时长硬上限 ms（默认 env AI_STREAM_HARD_TIMEOUT_MS || 1800000） */
  hardTimeoutMs?: number;
  /** 正文增量回调（实时流式） */
  onChunk?: (c: string) => void;
  /** 思考增量回调（reasoning_content / reasoning，实时流式） */
  onThink?: (t: string) => void;
}

export interface StreamChatToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface StreamChatResult {
  content: string;
  reasoning: string;
  /** 流里是否出现过 reasoning 字段（哪怕空串）——DeepSeek thinking 回传历史时需要 */
  sawReasoningField: boolean;
  toolCalls: StreamChatToolCall[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  finishReason: string;
}

export function streamTimeoutDefaults(): { idleMs: number; firstChunkMs: number; hardMs: number } {
  return {
    idleMs: parseInt(process.env.AI_STREAM_IDLE_TIMEOUT_MS || '90000', 10),
    firstChunkMs: parseInt(process.env.AI_STREAM_FIRST_CHUNK_TIMEOUT_MS || '180000', 10),
    hardMs: parseInt(process.env.AI_STREAM_HARD_TIMEOUT_MS || '1800000', 10),
  };
}

function unref(t: ReturnType<typeof setTimeout> | undefined): void {
  if (t && typeof (t as unknown as { unref?: unknown }).unref === 'function') (t as unknown as { unref: () => void }).unref();
}

export async function streamChat(opts: StreamChatOptions): Promise<StreamChatResult> {
  const d = streamTimeoutDefaults();
  const idleMs = Math.max(5000, opts.idleTimeoutMs ?? d.idleMs);
  const firstChunkMs = Math.max(idleMs, opts.firstChunkTimeoutMs ?? d.firstChunkMs);
  const hardMs = Math.max(10000, opts.hardTimeoutMs ?? d.hardMs);

  const ctrl = new AbortController();
  let abortReason: 'idle' | 'hard' | 'outer' | null = null;
  const onOuterAbort = () => { abortReason = 'outer'; try { ctrl.abort(); } catch { /* ignore */ } };
  if (opts.signal) {
    if (opts.signal.aborted) { abortReason = 'outer'; ctrl.abort(); }
    else opts.signal.addEventListener('abort', onOuterAbort, { once: true });
  }

  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let gotAnyChunk = false;
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    const wait = gotAnyChunk ? idleMs : firstChunkMs;
    idleTimer = setTimeout(() => { abortReason = 'idle'; try { ctrl.abort(); } catch { /* ignore */ } }, wait);
    unref(idleTimer);
  };
  const hardTimer = setTimeout(() => { abortReason = 'hard'; try { ctrl.abort(); } catch { /* ignore */ } }, hardMs);
  unref(hardTimer);
  armIdle();

  let content = '';
  let reasoning = '';
  let sawReasoningField = false;
  let usage: StreamChatResult['usage'];
  let finishReason = '';
  const toolAcc: StreamChatToolCall[] = [];
  const callIdx = new Map<number, number>();

  // 完整（非流式）响应解析：网关忽略 stream:true 直接回完整对象，或非流式 mock 时走这里
  const consumeComplete = (resp: any): void => {
    const m = resp?.choices?.[0]?.message;
    const fr = resp?.choices?.[0]?.finish_reason;
    if (fr) finishReason = String(fr);
    if (resp?.usage) usage = resp.usage;
    const r = m?.reasoning_content ?? m?.reasoning;
    if (r !== undefined && r !== null) {
      sawReasoningField = true;
      reasoning = String(r);
      if (opts.onThink && r) { try { opts.onThink(String(r)); } catch { /* ignore */ } }
    }
    const c = typeof m?.content === 'string' ? m.content : '';
    if (c) { content += c; if (opts.onChunk) { try { opts.onChunk(c); } catch { /* ignore */ } } }
    if (Array.isArray(m?.tool_calls)) {
      for (const tc of m.tool_calls) {
        toolAcc.push({ id: tc.id || `call-${toolAcc.length}`, type: 'function', function: { name: tc.function?.name || '', arguments: tc.function?.arguments || '' } });
      }
    }
  };

  const consume = async (stream: any): Promise<void> => {
    // 兼容：返回值不是异步可迭代（完整响应对象 / 非流式 mock）→ 按完整响应解析，不强行 for-await
    if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
      gotAnyChunk = true;
      consumeComplete(stream);
      return;
    }
    for await (const chunk of stream) {
      gotAnyChunk = true;
      armIdle();
      const delta = chunk?.choices?.[0]?.delta;
      const fr = chunk?.choices?.[0]?.finish_reason;
      if (fr) finishReason = String(fr);
      if (chunk?.usage) usage = chunk.usage;
      if (!delta) continue;
      const r = delta.reasoning_content ?? delta.reasoning;
      if (r !== undefined && r !== null) sawReasoningField = true;
      if (r) { reasoning += r; if (opts.onThink) { try { opts.onThink(String(r)); } catch { /* ignore */ } } }
      if (delta.content) { content += delta.content; if (opts.onChunk) { try { opts.onChunk(delta.content); } catch { /* ignore */ } } }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = typeof tc.index === 'number' ? tc.index : 0;
          if (!callIdx.has(idx)) {
            callIdx.set(idx, toolAcc.length);
            toolAcc.push({ id: tc.id || `call-${idx}-${Math.random().toString(36).slice(2)}`, type: 'function', function: { name: '', arguments: '' } });
          }
          const slot = toolAcc[callIdx.get(idx)!];
          if (tc.id) slot.id = tc.id;
          if (tc.function?.name) slot.function.name += tc.function.name;
          if (tc.function?.arguments) slot.function.arguments += tc.function.arguments;
        }
      }
    }
  };

  // per-request timeout 覆盖 SDK client 默认值（关键：否则 client 的 120s 会掐断长流）
  const reqOpts = { signal: ctrl.signal, timeout: hardMs + 15000 };
  const body: Record<string, any> = { ...opts.params, stream: true, stream_options: { include_usage: true } };

  try {
    try {
      const stream = await opts.client.chat.completions.create(body, reqOpts);
      await consume(stream);
    } catch (e: any) {
      const msg = String(e?.message || e);
      const status = e?.status ?? e?.response?.status;
      if (abortReason === 'outer' || opts.signal?.aborted) throw e;
      if (!gotAnyChunk && status === 400 && /stream_options/i.test(msg)) {
        // a) 网关不认识 stream_options → 去掉重试一次
        const { stream_options: _so, ...rest } = body;
        armIdle();
        const stream = await opts.client.chat.completions.create(rest, reqOpts);
        await consume(stream);
      } else if (!gotAnyChunk && (status === 400 || status === 404 || status === 422) && /stream/i.test(msg)) {
        // b) 供应商不支持流式 → 回退非流式（同样带大超时）
        const { stream: _s, stream_options: _so, ...rest } = body;
        const resp: any = await opts.client.chat.completions.create(rest, { signal: ctrl.signal, timeout: hardMs + 15000 });
        consumeComplete(resp);
      } else {
        throw e;
      }
    }
    return { content, reasoning, sawReasoningField, toolCalls: toolAcc, usage, finishReason };
  } catch (e: any) {
    if (abortReason === 'outer' || opts.signal?.aborted) {
      const err: any = new Error('Request was aborted.');
      err.name = 'AbortError';
      throw err;
    }
    if (abortReason === 'idle') {
      throw new Error(`流式响应空闲超时：${Math.round((gotAnyChunk ? idleMs : firstChunkMs) / 1000)}s 无任何数据返回 (model=${opts.params?.model || '?'})`);
    }
    if (abortReason === 'hard') {
      throw new Error(`流式响应总时长超过 ${Math.round(hardMs / 1000)}s 上限 (model=${opts.params?.model || '?'})`);
    }
    throw e;
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    if (hardTimer) clearTimeout(hardTimer);
    if (opts.signal) opts.signal.removeEventListener('abort', onOuterAbort);
  }
}
