/**
 * 版本一致性守卫（2026-12-12）
 *
 * 背景：2.0.46 发布时，版本号散落在 12 个文件里各自手抄，发布提交只改了
 * version.txt，漏了 README 徽章、CHANGELOG 和官网 4 个页面 —— 仓库页面停在
 * v2.0.45、线上页面写着 v2.0.46，各说各话，持续了一周没人发现。
 * 同一次发布还暴露了第二个坑：下载页按钮指向带版本号的包
 * （lingxi-engine-v2.0.46.tar.gz），而服务器上从来没有这个文件，按钮 404。
 *
 * 规则（本测试锁定的契约）：
 *   1. 仓库根 version.txt 是「已发布版本」的唯一事实源。
 *   2. 其余所有对外展示版本号的文件必须与它一致。
 *   3. 官网下载链接只指向规范文件名 /public/lingxi-engine.tar.gz
 *      （安装脚本用的就是它，服务器上一定存在），不指向带版本号的包。
 *
 * 哪个文件漏改，这里会点名报出文件名和期望内容。发新版本时请一次改全。
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..');

/** 统一换行符，避免 Windows 检出（CRLF）与 Linux CI（LF）结论不同 */
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const json = (rel: string): Record<string, unknown> => JSON.parse(read(rel)) as Record<string, unknown>;

function mustContain(rel: string, needle: string, why: string): void {
  expect(read(rel), `${rel}：${why}（应包含 ${JSON.stringify(needle)}）`).toContain(needle);
}

// ---------- 1. 唯一事实源：version.txt ----------
const versionTxt = read('version.txt');
const lines = versionTxt.split('\n').map((l) => l.trim()).filter((l) => l !== '');
const VERSION = lines[0] ?? '';
const V = `v${VERSION}`;

describe('version.txt 格式', () => {
  it('四行：版本号 / sha256 / size / built', () => {
    expect(lines.length, `version.txt 应为 4 行，实际 ${lines.length} 行`).toBe(4);
    expect(lines[0], '第 1 行应为语义化版本号，如 2.0.46').toMatch(/^\d+\.\d+\.\d+$/);
    expect(lines[1], '第 2 行应为 sha256: <64 位十六进制>').toMatch(/^sha256: [0-9a-f]{64}$/);
    expect(lines[2], '第 3 行应为 size: <字节数>').toMatch(/^size: \d+$/);
    expect(lines[3], '第 4 行应为 built: <ISO 时间>').toMatch(/^built: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });
});

describe('版本号与 version.txt 一致', () => {
  it('web/public/version.txt 与根目录 version.txt 内容相同（两份副本不许各写各的）', () => {
    expect(read('web/public/version.txt'), 'web/public/version.txt 与 version.txt 不一致').toBe(versionTxt);
  });

  it('package.json 的版本等于已发布版本（改了版本号就要同时发布）', () => {
    expect(json('package.json').version, 'package.json 的 version 与 version.txt 不一致').toBe(VERSION);
  });

  it('package-lock.json 的两处版本随 package.json 同步', () => {
    const lock = json('package-lock.json') as { version?: string; packages?: Record<string, { version?: string }> };
    expect(lock.version, 'package-lock.json 顶层 version 未同步').toBe(VERSION);
    expect(lock.packages?.['']?.version, 'package-lock.json packages[""] 的 version 未同步').toBe(VERSION);
  });

  it('BUILD-INFO.json（发布包内随包生成的信息）版本一致', () => {
    expect(json('BUILD-INFO.json').version, 'BUILD-INFO.json 的 version 与 version.txt 不一致').toBe(VERSION);
  });

  it('README 徽章显示当前版本', () => {
    mustContain('README.md', `version-${VERSION}-orange`, 'README 版本徽章未更新');
  });

  it('CHANGELOG 有当前版本的发布记录', () => {
    mustContain('CHANGELOG.md', `## [${VERSION}] - `, 'CHANGELOG 缺少当前版本的发布小节');
  });
});

describe('官网页面显示当前版本', () => {
  it('下载页：标题、主按钮、页脚、接口示例', () => {
    mustContain('web/download.html', `<title>下载部署 · 灵犀引擎 ${V}</title>`, '标题版本号未更新');
    mustContain('web/download.html', `下载 引擎源码包 <span class="ver">${V}</span>`, '主按钮版本号未更新');
    mustContain('web/download.html', `灵犀引擎 <span class="ver">${V}</span>`, '页脚版本号未更新');
    mustContain('web/download.html', `"version":"${VERSION}"`, '接口返回示例里的版本号未更新');
  });

  it('首页：当前版本与版权行', () => {
    mustContain('deploy/site/index.html', `当前版本 ${V}`, '首页「当前版本」未更新');
    mustContain('deploy/site/index.html', `© ${V} 灵犀引擎`, '首页版权行版本号未更新');
  });

  it('更新日志页：有当前版本的小节', () => {
    mustContain('web/changelog.html', `<h2>${V}</h2>`, '更新日志页缺少当前版本小节');
  });

  it('安装页：页脚版本号（此前写成 v2.0.5，漏改且无断言覆盖）', () => {
    mustContain('web/install.html', `返回主页</a> · ${V}`, '安装页页脚版本号未更新');
  });

  it('官网首页 official.html：头部 logo 与版权行的版本号全部同步', () => {
    const hits = read('web/official.html').match(/<span class="ver">[^<]*<\/span>/g) ?? [];
    expect(hits.length, `official.html 应至少有 2 处版本号（logo + 版权行），实际 ${hits.length} 处`).toBeGreaterThanOrEqual(2);
    for (const h of hits) {
      expect(h, 'official.html 版本号未更新').toBe(`<span class="ver">${V}</span>`);
    }
  });

  it('web/ 与 deploy/site/ 的同名页面保持一致（只改一份就会出现两个版本）', () => {
    for (const name of ['download.html', 'changelog.html']) {
      expect(read(`deploy/site/${name}`), `deploy/site/${name} 与 web/${name} 内容不一致`).toBe(read(`web/${name}`));
    }
  });
});

describe('下载链接不再指向带版本号的包', () => {
  const pages = ['web/download.html', 'deploy/site/download.html', 'deploy/site/index.html', 'web/index.html'];

  it('下载页主按钮指向规范文件名 /public/lingxi-engine.tar.gz', () => {
    expect(
      read('web/download.html'),
      '下载按钮应指向安装脚本使用的规范文件名 /public/lingxi-engine.tar.gz',
    ).toMatch(/id="dl-src"\s+href="\/public\/lingxi-engine\.tar\.gz"/);
  });

  it('没有页面把链接写成 lingxi-engine-vX.Y.Z.tar.gz（服务器上没有这个文件，会 404）', () => {
    for (const page of pages) {
      const html = read(page);
      expect(html, `${page}：存在指向带版本号安装包的 href/src`).not.toMatch(
        /(?:href|src)=["'][^"']*lingxi-engine-v\d+\.\d+\.\d+\.tar\.gz/,
      );
      expect(html, `${page}：脚本里写死了带版本号的下载地址`).not.toMatch(/['"]\/public\/lingxi-engine-v\d+\.\d+\.\d+\.tar\.gz/);
    }
  });
});
