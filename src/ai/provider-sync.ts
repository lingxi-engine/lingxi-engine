/**
 * providers.json ⇄ AIHub 启动同步 · 2026-12-20 从根 index.ts 抽出（Monolith line ratchet）
 *
 * 行为逐字不变，仅把 main() 里的内联循环搬到这里，并以参数接收 providerRegistry / aiHub。
 * 抽出的另一层好处：这段「用户编辑优先、自动发现模型并集」的规则终于有了名字，
 * 以后讨论「模型为什么会自己回来/消失」时可以指到具体函数。
 */
import type { ProviderRegistry } from './provider-registry.js';
import type { AIHub } from './hub.js';

export function syncProviderRegistryToHub(providerRegistry: ProviderRegistry, aiHub: AIHub): void {
  // ── 启动同步：providers.json ⇄ AIHub 双向对齐 ──
  // ★ FIX-MODEL-PERSIST(2026-12-17): 旧实现只在 !hubIds.has(p.id) 时同步 →
  //   内置 provider（nvidia-nim / local-ollama / deepseek / zhipu …）在 providers.json 里的
  //   用户编辑永远进不了 AIHub；而 /api/providers 优先展示 AIHub 那份 →
  //   症状就是「删掉的模型重启后又出现、新加的模型过阵子又消失」。
  //   现在：providers.json 的 models/apiKey/baseUrl 无条件覆盖 AIHub（用户编辑优先）；
  //   自动发现到的新模型（用户没删过、未被健康黑名单拉黑）再并集回 providers.json。
  const LOCAL_TYPES = ['ollama', 'llama-cpp', 'vllm', 'lm-studio', 'tgi', 'custom'];
  for (const p of providerRegistry.list()) {
    if (p.enabled === false) continue;
    try {
      const hubEntry = ((aiHub.listProviders?.() || []) as any[]).find((h: any) => h.id === p.id);
      const hubModels: string[] = Array.isArray(hubEntry?.models) ? hubEntry.models : [];
      const regModels: string[] = Array.isArray(p.models) ? [...p.models] : [];

      // 1) 自动发现到的新模型（hub 有、providers.json 没有）→ 用户没删过、没被拉黑才补进来
      const discovered = hubModels.filter(m =>
        !!m && !regModels.includes(m) &&
        !aiHub.isModelUserDeleted?.(p.id, m) &&
        !aiHub.isModelBlacklisted?.(m));
      if (discovered.length) {
        for (const dm of discovered) providerRegistry.addModel(p.id, dm);
        console.log(`[ProviderSync] ${p.id} 自动发现 ${discovered.length} 个新模型: ${discovered.join(', ')}`);
      }

      // 2) providers.json → AIHub（无条件覆盖，以用户编辑为准）
      const canAdd = !!(p.apiKey && p.apiKey.length > 0) || p.isLocal === true || LOCAL_TYPES.includes(String(p.type));
      if (!canAdd) { console.warn(`[ProviderSync] ${p.id} 缺 API Key，跳过覆盖 AIHub（保留现有配置）`); continue; }
      const finalModels = [...((providerRegistry.get(p.id)?.models) || regModels)];
      aiHub.removeProvider?.(p.id);
      aiHub.addProvider({
        id: p.id, type: p.type as any,
        apiKey: p.apiKey || '', baseUrl: p.baseUrl,
        models: finalModels, isLocal: p.isLocal,
      } as any);
      console.log(`[ProviderSync] ${p.id} 已对齐 providers.json（${finalModels.length} 模型）`);
    } catch (e) { console.warn(`[ProviderSync] ${p.id} 同步失败:`, (e as Error).message); }
  }
}
