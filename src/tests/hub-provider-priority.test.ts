/**
 * v2.0.46 回归：同名模型多 provider 命中时的择优顺序
 *
 * 背景（2026-11-30 实测 401 根因）：
 *   内置 provider（由 .env 的 DEEPSEEK_API_KEY 注入，KEY 已失效）先注册，
 *   用户随后在 UI 里添加了同名的第二个 deepseek provider（KEY 有效）。
 *   `updateModelIndexForProvider()` 的排序只比较 isLocal，同优先级 `return 0`，
 *   而 `Array.prototype.sort` 稳定 → 后 push 的新 provider 永远排在末尾，
 *   `exactList[0]` 永远选中失效的那个 → 聊天链路 100% 401。
 *
 * 期望：非本地优先 → 有 API Key 优先 → 注册顺序靠后优先（用户新加的覆盖内置占位）。
 */
import { describe, it, expect } from 'vitest';
import { AIHub } from '../ai/hub.js';

/** 取出 hub 内部 modelIndex 中某模型的候选 pid 顺序（用于断言择优结果） */
function candidatePids(hub: AIHub, model: string): string[] {
  const idx = (hub as any).modelIndex as Map<string, Array<{ pid: string }>>;
  return (idx.get(model) || []).map((x) => x.pid);
}

describe('AIHub 同名模型择优顺序', () => {
  it('后注册的同名 provider 优先（用户新加的覆盖内置占位）', () => {
    const hub = new AIHub();
    // 模拟：内置 deepseek 先注册（KEY 已失效）
    hub.addProvider({
      id: 'deepseek', type: 'deepseek', baseUrl: 'https://api.deepseek.com',
      apiKey: 'old-invalid-key', models: ['deepseek-flash'],
    } as any);
    // 模拟：用户后添加的同名 provider（KEY 有效）
    hub.addProvider({
      id: 'deepseek-1796008372191', type: 'deepseek', baseUrl: 'https://api.deepseek.com',
      apiKey: 'new-valid-key', models: ['deepseek-flash'],
    } as any);

    const pids = candidatePids(hub, 'deepseek-flash');
    expect(pids[0]).toBe('deepseek-1796008372191');
    expect(pids).toHaveLength(2);
  });

  it('没有 API Key 的云端 provider 根本不会进入模型索引（addProvider 直接拒绝）', () => {
    const hub = new AIHub();
    hub.addProvider({
      id: 'no-key', type: 'openai', baseUrl: 'https://api.openai.com/v1',
      apiKey: '', models: ['orphan-model'],
    } as any);

    // 前提：没有 key 的云端 provider 被 addProvider 丢弃 → 索引里查不到
    expect(candidatePids(hub, 'orphan-model')).toHaveLength(0);
  });

  it('非本地 provider 永远优先于本地 provider（原有语义不回归）', () => {
    const hub = new AIHub();
    hub.addProvider({
      id: 'cloud', type: 'custom', baseUrl: 'https://api.example.com/v1',
      apiKey: 'k', models: ['dup-model'], isLocal: false,
    } as any);
    hub.addProvider({
      id: 'local', type: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: 'local', models: ['dup-model'], isLocal: true,
    } as any);

    const pids = candidatePids(hub, 'dup-model');
    expect(pids[0]).toBe('cloud');
    expect(pids[pids.length - 1]).toBe('local');
  });

  it('removeProvider 后再添加，顺序按新注册重算', () => {
    const hub = new AIHub();
    hub.addProvider({
      id: 'a', type: 'custom', baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'k', models: ['m'], isLocal: false,
    } as any);
    hub.addProvider({
      id: 'b', type: 'custom', baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'k', models: ['m'], isLocal: false,
    } as any);
    expect(candidatePids(hub, 'm')[0]).toBe('b');

    hub.removeProvider('b');
    hub.addProvider({
      id: 'b', type: 'custom', baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'k', models: ['m'], isLocal: false,
    } as any);
    // 重新注册后仍应排在前面（最新）
    expect(candidatePids(hub, 'm')[0]).toBe('b');
  });
});
