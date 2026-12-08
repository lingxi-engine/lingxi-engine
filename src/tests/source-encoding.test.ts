/**
 * 源码编码健康度（防乱码回归）
 *
 * 背景（2026-12-08）：src/core/ws-handler.ts 与 index.ts 各有一行注释被写坏成
 * `// 鈹€鈹€ AI 浣跨敤鏉冩巿...`（UTF-8 字节被 GBK 解码后又存回 UTF-8）。
 * 这类损坏不影响编译，但注释彻底不可读，说明某个写文件环节的编码配置有问题。
 *
 * 本测试调用 scripts/check-mojibake.mjs 做全仓库扫描，保证不再回归。
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

describe('源码编码健康度', () => {
  it('仓库源码不含 UTF-8/GBK 损坏特征字符', () => {
    let stdout = '';
    let code = 0;
    try {
      stdout = execFileSync(process.execPath, ['scripts/check-mojibake.mjs', '--json'], {
        cwd: ROOT,
        encoding: 'utf8',
      });
    } catch (err: any) {
      code = typeof err?.status === 'number' ? err.status : 1;
      stdout = String(err?.stdout ?? '');
    }

    const parsed = JSON.parse(stdout);
    const detail = (parsed.findings || [])
      .map((f: any) => `  ${f.file}:${f.line}  ${f.sample}`)
      .join('\n');

    expect(parsed.findings, `发现编码损坏行：\n${detail}`).toEqual([]);
    expect(code).toBe(0);
  });
});
