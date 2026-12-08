/**
 * UsageTracker 容量与性能加固回归测试（2026-12-05）
 *
 * 锁定 4 个修复：
 *   1. 加载截断：超大/脏 usage.json 不会把内存打爆（与 saveUsage 的截断对称）
 *   2. totals 死数据已删除：外部无任何读取点，删掉不影响 getStats
 *   3. 批量裁剪：超额 20% 才一次性截断，而非每条 O(n) 拷贝
 *   4. 脏标记：无新记录时不写盘；写盘失败会补回脏标记以便下次重试
 *
 * ⚠️ 绝不调用 UsageTracker.reset()：它会 writeFileSync 覆写线上 data/usage.json。
 *    清空内存一律用 _hydrate([])（纯内存操作，不落盘）。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { UsageTracker } from '../core/usage-tracker.js';

const MAX = 10000;

beforeEach(() => {
  UsageTracker._hydrate([]);
});

describe('UsageTracker 容量加固', () => {
  it('_hydrate 过滤脏记录：非数组 / 缺字段 / 类型错误一律丢弃', () => {
    const n = UsageTracker._hydrate([
      { timestamp: 1, model: 'm', promptTokens: 1, completionTokens: 1, totalTokens: 2, type: 'reply' },
      null,
      undefined,
      { model: 'no-timestamp' },
      { timestamp: 'not-a-number', model: 'm' },
      { timestamp: 2 }, // 缺 model
      { timestamp: 3, model: 'ok2', promptTokens: 0, completionTokens: 0, totalTokens: 0, type: 'tool' },
    ] as any);

    expect(n).toBe(2);
    expect(UsageTracker.size()).toBe(2);
    const recent = UsageTracker.getRecentRecords(10);
    expect(recent.map(r => r.model).sort()).toEqual(['m', 'ok2']);
  });

  it('_hydrate 截断到上限：超大文件只保留最近 MAX 条', () => {
    const big = Array.from({ length: MAX + 2500 }, (_, i) => ({
      timestamp: 1000 + i,
      model: 'big',
      promptTokens: 1,
      completionTokens: 1,
      totalTokens: 2,
      type: 'reply' as const,
    }));
    const n = UsageTracker._hydrate(big);

    expect(n).toBe(MAX);
    expect(UsageTracker.size()).toBe(MAX);
    // 保留的是「最近」的那批：最后一条 timestamp 应为 1000 + MAX + 2499
    const newest = UsageTracker.getRecentRecords(1)[0];
    expect(newest.timestamp).toBe(1000 + MAX + 2499);
    // 最老的一条应是 1000 + 2500
    const oldest = UsageTracker.getRecentRecords(MAX)[MAX - 1];
    expect(oldest.timestamp).toBe(1000 + 2500);
  });

  it('批量裁剪：超过 MAX×1.2 才截断，不是每条都拷贝', () => {
    // 先灌到 MAX
    const base = Array.from({ length: MAX }, (_, i) => ({
      timestamp: i,
      model: 'm',
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      type: 'reply' as const,
    }));
    UsageTracker._hydrate(base);
    expect(UsageTracker.size()).toBe(MAX);

    // 再加 1000 条：仍在 1.2×（12000）以内，不应触发裁剪
    for (let i = 0; i < 1000; i++) {
      UsageTracker.record({ model: 'm', promptTokens: 1, completionTokens: 1, type: 'reply' });
    }
    expect(UsageTracker.size()).toBe(MAX + 1000);

    // 加到突破 12000 → 一次性裁回 MAX
    for (let i = 0; i < 1001; i++) {
      UsageTracker.record({ model: 'm', promptTokens: 1, completionTokens: 1, type: 'reply' });
    }
    expect(UsageTracker.size()).toBeLessThanOrEqual(MAX);
    expect(UsageTracker.size()).toBeGreaterThan(MAX - 1);
  });

  it('getRecentRecords 边界：负数/0/NaN/超大都不越界，且返回倒序', () => {
    UsageTracker._hydrate([
      { timestamp: 1, model: 'a', promptTokens: 0, completionTokens: 0, totalTokens: 0, type: 'reply' },
      { timestamp: 2, model: 'b', promptTokens: 0, completionTokens: 0, totalTokens: 0, type: 'reply' },
      { timestamp: 3, model: 'c', promptTokens: 0, completionTokens: 0, totalTokens: 0, type: 'reply' },
    ]);

    // 倒序：最新在前
    expect(UsageTracker.getRecentRecords(3).map(r => r.model)).toEqual(['c', 'b', 'a']);
    expect(UsageTracker.getRecentRecords(2).map(r => r.model)).toEqual(['c', 'b']);
    // 边界夹取：负数/0/NaN 回到默认 50（此处只有 3 条，全返回）
    expect(UsageTracker.getRecentRecords(-5).length).toBe(3);
    expect(UsageTracker.getRecentRecords(0).length).toBe(3);
    expect(UsageTracker.getRecentRecords(NaN as any).length).toBe(3);
    // 超大值不报错
    expect(UsageTracker.getRecentRecords(999999).length).toBe(3);
    // 小数向下取整
    expect(UsageTracker.getRecentRecords(2.9).length).toBe(2);
  });

  it('脏标记：record 置脏，_snapshot 取走后清零，_markDirty 可补回', () => {
    UsageTracker._hydrate([]);
    expect(UsageTracker._snapshot().dirty).toBe(false);

    UsageTracker.record({ model: 'm', promptTokens: 1, completionTokens: 1, type: 'reply' });
    expect(UsageTracker._snapshot().dirty).toBe(true);

    // 连续两次快照：第二次应无脏数据（避免无变化也写盘）
    expect(UsageTracker._snapshot().dirty).toBe(false);

    // 模拟写盘失败后补回脏标记
    UsageTracker._markDirty();
    expect(UsageTracker._snapshot().dirty).toBe(true);
  });

  it('getStats 仍从 records 全量重算，删除 totals 不影响统计结果', () => {
    UsageTracker._hydrate([
      { timestamp: Date.now(), model: 'x', promptTokens: 10, completionTokens: 5, totalTokens: 15, type: 'reply' },
      { timestamp: Date.now(), model: 'x', promptTokens: 2, completionTokens: 3, totalTokens: 5, type: 'tool' },
      { timestamp: Date.now() - 2 * 86400000, model: 'y', promptTokens: 100, completionTokens: 0, totalTokens: 100, type: 'reply' },
    ]);

    const s = UsageTracker.getStats();
    expect(s.total.calls).toBe(3);
    expect(s.total.promptTokens).toBe(112);
    expect(s.total.completionTokens).toBe(8);
    expect(s.total.totalTokens).toBe(120);
    expect(s.byModel.x.calls).toBe(2);
    expect(s.byModel.y.calls).toBe(1);
    expect(s.byType.reply.calls).toBe(2);
    expect(s.byType.tool.calls).toBe(1);
    expect(s.recent24h.calls).toBe(2); // y 是 2 天前的，不计入
    expect(s.recent1h.calls).toBe(2);
    // 时间序列始终补满 30 天 / 24 小时
    expect(s.daily.length).toBe(30);
    expect(s.hourly.length).toBe(24);
  });

  it('已删除 totals 字段：对象上不再存在，且 record 不会重新创建', () => {
    UsageTracker.record({ model: 'z', promptTokens: 1, completionTokens: 1, type: 'reply' });
    expect((UsageTracker as any).totals).toBeUndefined();
  });
});
