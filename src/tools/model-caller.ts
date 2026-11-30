/**
 * 多模态模型调用工具
 * 供 browser_visual_click / task_plan / task_summary 使用
 * 支持 OpenAI GPT-4o、Claude 3.5 Sonnet、Gemini 等视觉模型
 * 增强:
 *   - VISION_API_KEY / VISION_BASE_URL 可指向任意 OpenAI 兼容端点
 *   - 按模型名自动路由到已配置的厂商 Key（DeepSeek / NVIDIA NIM），无需额外配置
 */

export interface ModelCallOptions {
  model: string;
  messages: Array<{
    role: 'user' | 'assistant' | 'system';
    content: string | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;
  }>;
  max_tokens?: number;
  temperature?: number;
}

export interface ModelCallResult {
  content: string;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

/**
 * 调用多模态模型
 * 路由优先级：显式 VISION_* 端点 > claude-* > gemini-* > OpenAI 兼容（按模型名自动选厂商 Key）
 */
export async function callModel(options: ModelCallOptions): Promise<ModelCallResult> {
  const { model, messages, max_tokens = 500, temperature = 0.1 } = options;

  // 显式指定视觉专用端点时，一律走 OpenAI 兼容协议
  if (process.env.VISION_API_KEY || process.env.VISION_BASE_URL) {
    return callOpenAICompatible(model, messages, max_tokens, temperature);
  }

  // Anthropic Claude
  if (model.startsWith('claude-')) {
    return callAnthropic(model, messages, max_tokens, temperature);
  }

  // Google Gemini
  if (model.startsWith('gemini-')) {
    return callGemini(model, messages, max_tokens, temperature);
  }

  // 默认尝试 OpenAI 兼容
  return callOpenAICompatible(model, messages, max_tokens, temperature);
}

/** 按模型名解析 OpenAI 兼容端点的 key/base（跟随引擎已配置的厂商） */
function resolveOpenAICompatible(model: string): { apiKey: string; baseUrl: string } {
  // 1. 显式视觉端点
  if (process.env.VISION_API_KEY || process.env.VISION_BASE_URL) {
    return {
      apiKey: process.env.VISION_API_KEY || process.env.OPENAI_API_KEY || '',
      baseUrl: process.env.VISION_BASE_URL || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
    };
  }
  // 2. DeepSeek 官方模型
  if (/^deepseek[-/]/i.test(model) && process.env.DEEPSEEK_API_KEY) {
    return { apiKey: process.env.DEEPSEEK_API_KEY, baseUrl: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com' };
  }
  // 3. NVIDIA NIM 目录模型（vendor/model 形式）
  if (/^(nvidia|meta|z-ai|moonshotai|minimaxai|stepfun-ai|deepseek-ai|openai\/gpt-oss|mistralai|google|qwen)\//i.test(model) && process.env.NVIDIA_API_KEY) {
    return { apiKey: process.env.NVIDIA_API_KEY, baseUrl: process.env.NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1' };
  }
  // 4. OpenAI 官方 / 通用兼容
  return {
    apiKey: process.env.OPENAI_API_KEY || process.env.DEEPSEEK_API_KEY || process.env.NVIDIA_API_KEY || '',
    baseUrl: process.env.OPENAI_BASE_URL
      || (process.env.DEEPSEEK_API_KEY && !process.env.OPENAI_API_KEY ? (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com') : '')
      || (process.env.NVIDIA_API_KEY && !process.env.OPENAI_API_KEY && !process.env.DEEPSEEK_API_KEY ? (process.env.NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1') : '')
      || 'https://api.openai.com/v1',
  };
}

async function callOpenAICompatible(model: string, messages: any[], max_tokens: number, temperature: number): Promise<ModelCallResult> {
  const { apiKey, baseUrl } = resolveOpenAICompatible(model);
  if (!apiKey) throw new Error('未配置任何模型 API Key（OPENAI_API_KEY / DEEPSEEK_API_KEY / NVIDIA_API_KEY / VISION_API_KEY 至少设一个）');

  const res = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model, messages, max_tokens, temperature, stream: false }),
    signal: AbortSignal.timeout(90000),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`OpenAI 兼容 API 错误: ${res.status} ${err.slice(0, 300)}`);
  }

  const data = await res.json() as any;
  return {
    content: data.choices?.[0]?.message?.content || '',
    usage: data.usage,
  };
}

async function callAnthropic(model: string, messages: any[], max_tokens: number, temperature: number): Promise<ModelCallResult> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY 未设置');

  // 转换消息格式（保留图片块）
  const systemPrompt = messages.find(m => m.role === 'system')?.content || '';
  const userMessages = messages.filter(m => m.role !== 'system').map(m => ({
    role: m.role,
    content: typeof m.content === 'string'
      ? m.content
      : m.content.map((c: any) => c.type === 'text'
          ? { type: 'text', text: c.text }
          : { type: 'image', source: { type: 'base64', media_type: 'image/png', data: (c.image_url?.url || '').split(',')[1] || '' } }),
  }));

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      system: typeof systemPrompt === 'string' ? systemPrompt : undefined,
      messages: userMessages,
      max_tokens,
      temperature,
    }),
    signal: AbortSignal.timeout(90000),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Anthropic API 错误: ${res.status} ${err.slice(0, 300)}`);
  }

  const data = await res.json() as any;
  return {
    content: data.content?.[0]?.text || '',
    usage: data.usage,
  };
}

async function callGemini(model: string, messages: any[], max_tokens: number, temperature: number): Promise<ModelCallResult> {
  const apiKey = process.env.GOOGLE_API_KEY;
  if (!apiKey) throw new Error('GOOGLE_API_KEY 未设置');

  // 转换为 Gemini 格式
  const contents = messages.filter(m => m.role !== 'system').map(m => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: typeof m.content === 'string'
      ? [{ text: m.content }]
      : m.content.map((c: any) => c.type === 'text' ? { text: c.text } : { inline_data: { mime_type: 'image/png', data: (c.image_url?.url || '').split(',')[1] || '' } }),
  }));

  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents,
      generationConfig: { maxOutputTokens: max_tokens, temperature },
    }),
    signal: AbortSignal.timeout(90000),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Gemini API 错误: ${res.status} ${err.slice(0, 300)}`);
  }

  const data = await res.json() as any;
  return {
    content: data.candidates?.[0]?.content?.parts?.[0]?.text || '',
    usage: data.usageMetadata,
  };
}

/**
 * 便捷函数：视觉定位专用调用
 */
export async function callVisionModel(
  screenshotBase64: string,
  description: string,
  model?: string
): Promise<{ ok: boolean; x?: number; y?: number; selector?: string; error?: string }> {
  const visionModel = model || process.env.VISION_MODEL || 'gpt-4o';

  const prompt = `You are a web automation assistant. Given a screenshot of a web page and a natural language description, locate the element to click.

Description: "${description}"

Return ONLY a JSON object with one of:
- {"selector": "css_selector_string"}  -- preferred, use a unique CSS selector
- {"x": number, "y": number}           -- fallback, viewport coordinates (0,0 at top-left)

Do not include any explanation, only the JSON.`;

  try {
    const result = await callModel({
      model: visionModel,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${screenshotBase64}` } },
          ],
        },
      ],
      max_tokens: 300,
      temperature: 0.1,
    });

    const content = result.content;
    // 提取 JSON 部分
    const jsonMatch = content.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return { ok: false, error: '模型未返回有效 JSON' };
    }

    const parsed = JSON.parse(jsonMatch[0]);
    if (parsed.selector && typeof parsed.selector === 'string') {
      return { ok: true, selector: parsed.selector };
    }
    if (typeof parsed.x === 'number' && typeof parsed.y === 'number') {
      return { ok: true, x: parsed.x, y: parsed.y };
    }
    return { ok: false, error: '模型未返回有效的 selector 或坐标' };
  } catch (err: any) {
    return { ok: false, error: `视觉模型调用失败: ${err.message}` };
  }
}
