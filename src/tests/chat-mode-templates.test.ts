/**
 * B5/B11/B12 回归测试：群聊模式模板系统
 *
 * 锁死不变式：
 *   1. B11: 缺失变量渲染为空串，{{var}} 不得原样进入 prompt
 *   2. B12: mode/phase 白名单（与 admin.html phasesByMode 一致），__proto__ 污染被拒，
 *      template 非字符串被拒
 *   3. B5: 删除持久化后文件不含已删键、含 __deleted__ 墓碑清单；
 *      重启（全新模块实例）不复活；渲染回退被墓碑阻断；重设清除墓碑；
 *      删除不得污染内置 DEFAULT_TEMPLATES（浅拷贝共享引用陷阱）
 *   4. 持久化加固：原子写（临时文件 + rename）、目录自动创建、写入失败不破坏原配置、
 *      rename 被占用时退化为覆盖写
 *   5. 监听器：重复 init 不叠加、unref 不吊住事件循环、dispose 可停止
 *   6. 返回值深拷贝：调用方改动不污染缓存/内置默认
 *   7. 恢复默认：resetTemplate / resetAllTemplates 清墓碑并可持久化
 *
 * 实现说明：模块按 lingxiHome()/config 读写文件（未设 LINGXI_HOME 时即 process.cwd()），
 * vitest worker 线程不能 chdir，故用 vi.mock('fs') 提供内存文件系统，vi.resetModules() 模拟重启。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { join } from 'path';

const fsMock = vi.hoisted(() => {
  const files = new Map<string, string>();
  const dirs = new Set<string>();
  const calls: string[] = [];
  const state = { failRename: false, failTmpWrite: false };
  return {
    files,
    dirs,
    calls,
    state,
    existsSync: (p: string) => files.has(p),
    readFileSync: (p: string) => {
      if (!files.has(p)) throw new Error('ENOENT: ' + p);
      return files.get(p)!;
    },
    writeFileSync: (p: string, data: string) => {
      calls.push('write:' + p);
      if (state.failTmpWrite && p.includes('.tmp-')) {
        const e: any = new Error('EIO: ' + p);
        e.code = 'EIO';
        throw e;
      }
      files.set(p, String(data));
    },
    renameSync: (from: string, to: string) => {
      calls.push('rename:' + from + '->' + to);
      if (state.failRename) {
        const e: any = new Error('EPERM: ' + to);
        e.code = 'EPERM';
        throw e;
      }
      if (!files.has(from)) throw new Error('ENOENT: ' + from);
      files.set(to, files.get(from)!);
      files.delete(from);
    },
    unlinkSync: (p: string) => {
      calls.push('unlink:' + p);
      files.delete(p);
    },
    mkdirSync: (p: string) => {
      calls.push('mkdir:' + p);
      dirs.add(p);
    },
    watchFile: (p: string) => {
      calls.push('watch:' + p);
      return { unref: () => { calls.push('unref'); } };
    },
    unwatchFile: (p: string) => {
      calls.push('unwatch:' + p);
    },
  };
});
vi.mock('fs', () => fsMock);

const CONFIG_DIR = join(process.cwd(), 'config');
const CONFIG_PATH = join(CONFIG_DIR, 'chat-mode-templates.json');
const MOD_PATH = '../core/chat-mode-templates.js';

async function freshImport() {
  vi.resetModules();
  return await import(MOD_PATH);
}

function readConfigFile(): any {
  return JSON.parse(fsMock.files.get(CONFIG_PATH) || '{}');
}

function tmpLeftovers(): string[] {
  return Array.from(fsMock.files.keys()).filter((p) => p.includes('.tmp-'));
}

beforeEach(() => {
  fsMock.files.clear();
  fsMock.dirs.clear();
  fsMock.calls.length = 0;
  fsMock.state.failRename = false;
  fsMock.state.failTmpWrite = false;
});

describe('B11: 缺失变量渲染为空串', () => {
  it('缺失变量不留 {{var}}', async () => {
    const m = await freshImport();
    const { prompt } = m.renderPrompt('free', 'fallback', { chatId: 'c1', content: '你好', senderId: 'u1' });
    expect(prompt).not.toContain('{{');
    expect(prompt).toContain('你好');
  });

  it('数组变量 join、对象变量 JSON 化（既有行为不回归）', async () => {
    const m = await freshImport();
    m.setTemplate('free', 'fallback', { template: 'A={{options}} B={{topic}}' });
    const { prompt } = m.renderPrompt('free', 'fallback', { chatId: 'c', content: '', senderId: 'u', options: ['x', 'y'], topic: 'T' });
    expect(prompt).toBe('A=x, y B=T');
  });
});

describe('B12: 白名单与类型校验', () => {
  it('isValidTemplateMode/Phase 与 admin.html phasesByMode 一致', async () => {
    const m = await freshImport();
    expect(m.isValidTemplateMode('roundtable')).toBe(true);
    expect(m.isValidTemplatePhase('brainstorm', 'diverge')).toBe(true);
    expect(m.isValidTemplatePhase('free', 'stance')).toBe(false);
    expect(m.isValidTemplateMode('__proto__')).toBe(false);
    expect(m.isValidTemplateMode('constructor')).toBe(false);
    expect(m.isValidTemplateMode('toString')).toBe(false);
  });

  it('setTemplate 拒绝 __proto__ 且不污染原型', async () => {
    const m = await freshImport();
    expect(() => m.setTemplate('__proto__', 'polluted', { template: 'evil' })).toThrow(TypeError);
    expect(({} as any).polluted).toBeUndefined();
  });

  it('setTemplate 拒绝非法阶段', async () => {
    const m = await freshImport();
    expect(() => m.setTemplate('free', 'nonexistent', { template: 'x' })).toThrow(TypeError);
  });

  it('setTemplate/updateTemplate 拒绝非字符串 template', async () => {
    const m = await freshImport();
    expect(() => m.setTemplate('free', 'fallback', { template: 123 })).toThrow(TypeError);
    expect(() => m.updateTemplate('free', 'fallback', { template: null })).toThrow(TypeError);
    expect(() => m.setTemplate('free', 'fallback', {})).toThrow(TypeError);
  });

  it('deleteTemplate 拒绝 __proto__.toString 注入且原型完好', async () => {
    const m = await freshImport();
    expect(() => m.deleteTemplate('__proto__', 'toString')).toThrow(TypeError);
    expect(typeof ({} as any).toString).toBe('function');
  });

  it('合法输入正常保存', async () => {
    const m = await freshImport();
    m.setTemplate('roundtable', 'round', { template: '合法 {{content}}' });
    expect(m.getTemplate('roundtable', 'round').template).toBe('合法 {{content}}');
  });
});

describe('B5: 删除持久化与墓碑机制', () => {
  it('删除内置模板：写盘剔除键 + 持久化墓碑清单', async () => {
    const m = await freshImport();
    expect(m.deleteTemplate('debate', 'stance', true)).toBe(true);
    const file = readConfigFile();
    expect(file.debate?.stance).toBeUndefined();
    expect(file.__deleted__).toContain('debate.stance');
    expect(file.debate?.summary).toBeDefined(); // 其他模板保留
  });

  it('删除后渲染不回退到内置默认（prompt 为空）', async () => {
    const m = await freshImport();
    m.deleteTemplate('debate', 'stance', true);
    const { prompt } = m.renderPrompt('debate', 'stance', { chatId: 'c', content: 'x', senderId: 'u' });
    expect(prompt).toBe('');
    expect(m.getTemplate('debate', 'stance')).toBeUndefined();
  });

  it('删除不污染内置 DEFAULT_TEMPLATES（克隆后删除）', async () => {
    const m = await freshImport();
    m.deleteTemplate('debate', 'stance', true);
    expect(m.getDefaultTemplates().debate.stance).toBeDefined();
  });

  it('模拟重启：墓碑恢复，内置模板不复活', async () => {
    const m = await freshImport();
    m.deleteTemplate('debate', 'stance', true);
    const m2 = await freshImport(); // 全新模块实例读同一份"磁盘"文件
    expect(m2.getTemplate('debate', 'stance')).toBeUndefined();
    const { prompt } = m2.renderPrompt('debate', 'stance', { chatId: 'c', content: 'x', senderId: 'u' });
    expect(prompt).toBe('');
    expect(m2.getTemplate('debate', 'summary')).toBeDefined();
  });

  it('重新设置模板清除墓碑，重启后新模板可见', async () => {
    const m = await freshImport();
    m.deleteTemplate('debate', 'stance', true);
    m.setTemplate('debate', 'stance', { template: '新立场 {{content}}' }, true);
    const file = readConfigFile();
    expect(file.__deleted__).not.toContain('debate.stance');
    expect(file.debate.stance.template).toContain('新立场');
    const m2 = await freshImport();
    expect(m2.getTemplate('debate', 'stance').template).toContain('新立场');
  });

  it('自定义模板删除后重启同样不复活', async () => {
    const m = await freshImport();
    m.setTemplate('free', 'fallback', { template: '自定义 {{content}}' }, true);
    m.deleteTemplate('free', 'fallback', true);
    const m2 = await freshImport();
    expect(m2.getTemplate('free', 'fallback')).toBeUndefined();
    expect(m2.renderPrompt('free', 'fallback', { chatId: 'c', content: 'x', senderId: 'u' }).prompt).toBe('');
  });

  it('不存在的模板删除返回 false', async () => {
    const m = await freshImport();
    expect(m.deleteTemplate('free', 'fallback', false)).toBe(true); // 内置默认存在
    expect(m.deleteTemplate('free', 'fallback', false)).toBe(false); // 已删
  });

  it('恶意墓碑清单（__proto__.x）被过滤，不污染原型', async () => {
    fsMock.files.set(CONFIG_PATH, JSON.stringify({ __deleted__: ['__proto__.polluted', 'constructor.prototype.evil', 'debate.stance', 42, 'nodot'] }));
    const m = await freshImport();
    expect(({} as any).polluted).toBeUndefined();
    expect(m.getTemplate('debate', 'stance')).toBeUndefined(); // 合法墓碑仍生效
    expect(m.getTemplate('debate', 'summary')).toBeDefined();
  });

  it('saveTemplates 保留文件中不认识的字段（既有行为不回归）', async () => {
    fsMock.files.set(CONFIG_PATH, JSON.stringify({ customUnknownField: { keep: true } }));
    const m = await freshImport();
    m.setTemplate('free', 'fallback', { template: 'x' }, true);
    const file = readConfigFile();
    expect(file.customUnknownField).toEqual({ keep: true });
  });

  it('getDeletedTemplates 返回墓碑清单', async () => {
    const m = await freshImport();
    expect(m.getDeletedTemplates()).toEqual([]);
    m.deleteTemplate('debate', 'stance', true);
    expect(m.getDeletedTemplates()).toContain('debate.stance');
  });
});

describe('配置加载加固：白名单外键与异常配置', () => {
  it('白名单外 mode/phase 不进缓存，但磁盘上的未知字段不被抹掉', async () => {
    fsMock.files.set(CONFIG_PATH, JSON.stringify({
      evilMode: { x: { template: 'evil' } },
      free: { bogusPhase: { template: 'bogus' }, fallback: { template: '正常 {{content}}' } },
    }));
    const m = await freshImport();
    const all: any = m.getAllTemplates();
    expect(all.evilMode).toBeUndefined();
    expect(all.free.bogusPhase).toBeUndefined();
    expect(all.free.fallback.template).toBe('正常 {{content}}');
    // 再写一次盘：未知字段仍应保留（不破坏用户文件）
    m.setTemplate('vote', 'vote', { template: 'v' }, true);
    const file = readConfigFile();
    expect(file.evilMode).toEqual({ x: { template: 'evil' } });
    expect(file.free.bogusPhase).toEqual({ template: 'bogus' });
  });

  it('配置文件里的 __proto__ 不污染原型', async () => {
    fsMock.files.set(CONFIG_PATH, '{"__proto__": {"polluted": "yes"}, "free": {"fallback": {"template": "ok"}}}');
    const m = await freshImport();
    expect(({} as any).polluted).toBeUndefined();
    const all: any = m.getAllTemplates();
    expect(Object.getPrototypeOf(all)).toBe(Object.prototype);
    expect(all.polluted).toBeUndefined();
    expect(m.getTemplate('free', 'fallback').template).toBe('ok');
  });

  it('顶层非对象配置（null/数组/字符串）被忽略，回退内置默认且不抛异常', async () => {
    for (const raw of ['null', '[1,2]', '"str"', '123']) {
      fsMock.files.clear();
      fsMock.files.set(CONFIG_PATH, raw);
      const m = await freshImport();
      expect(m.getTemplate('free', 'fallback')).toBeDefined();
      expect(m.getTemplate('debate', 'stance')).toBeDefined();
    }
  });
});

describe('持久化加固：原子写与目录创建', () => {
  it('目录不存在时自动创建', async () => {
    const m = await freshImport();
    m.setTemplate('free', 'fallback', { template: 'x' }, true);
    expect(fsMock.dirs.has(CONFIG_DIR)).toBe(true);
    expect(readConfigFile().free.fallback.template).toBe('x');
  });

  it('原子写：先写临时文件再 rename，且不留临时文件', async () => {
    const m = await freshImport();
    m.setTemplate('free', 'fallback', { template: 'atomic' }, true);
    const writeIdx = fsMock.calls.findIndex((c) => c.startsWith('write:') && c.includes('.tmp-'));
    const renameIdx = fsMock.calls.findIndex((c) => c.startsWith('rename:'));
    expect(writeIdx).toBeGreaterThanOrEqual(0);
    expect(renameIdx).toBeGreaterThan(writeIdx);
    expect(tmpLeftovers()).toEqual([]);
    expect(readConfigFile().free.fallback.template).toBe('atomic');
  });

  it('写入临时文件失败：抛错但原配置完好、无临时文件残留', async () => {
    fsMock.files.set(CONFIG_PATH, JSON.stringify({ free: { fallback: { template: '原配置' } } }));
    const m = await freshImport();
    fsMock.state.failTmpWrite = true;
    expect(() => m.setTemplate('free', 'fallback', { template: '新配置' }, true)).toThrow();
    expect(readConfigFile().free.fallback.template).toBe('原配置');
    expect(tmpLeftovers()).toEqual([]);
  });

  it('rename 被占用（EPERM）时退化为直接覆盖写，且不留临时文件', async () => {
    const m = await freshImport();
    fsMock.state.failRename = true;
    m.setTemplate('free', 'fallback', { template: 'fallback-write' }, true);
    expect(readConfigFile().free.fallback.template).toBe('fallback-write');
    expect(tmpLeftovers()).toEqual([]);
  });
});

describe('监听器生命周期', () => {
  it('重复 init 不叠加监听器，且监听器 unref（不吊住事件循环）', async () => {
    fsMock.files.set(CONFIG_PATH, JSON.stringify({}));
    const m = await freshImport(); // import 时自动 init 一次
    m.initChatModeTemplates();
    m.initChatModeTemplates();
    const watchCalls = fsMock.calls.filter((c) => c.startsWith('watch:'));
    expect(watchCalls.length).toBe(1);
    expect(fsMock.calls).toContain('unref');
  });

  it('dispose 停止监听，之后可重新 init 恢复', async () => {
    fsMock.files.set(CONFIG_PATH, JSON.stringify({}));
    const m = await freshImport();
    m.disposeChatModeTemplates();
    expect(fsMock.calls.some((c) => c.startsWith('unwatch:'))).toBe(true);
    m.initChatModeTemplates();
    expect(fsMock.calls.filter((c) => c.startsWith('watch:')).length).toBe(2);
  });
});

describe('返回值深拷贝：外部改动不污染缓存', () => {
  it('getAllTemplates 深拷贝', async () => {
    const m = await freshImport();
    const all: any = m.getAllTemplates();
    all.free.fallback.template = '被改坏';
    expect(m.getAllTemplates().free.fallback.template).not.toBe('被改坏');
  });

  it('getDefaultTemplates 深拷贝', async () => {
    const m = await freshImport();
    const defs: any = m.getDefaultTemplates();
    defs.debate.stance.template = '被改坏';
    expect(m.getDefaultTemplates().debate.stance.template).not.toBe('被改坏');
    expect(m.renderPrompt('debate', 'stance', { chatId: 'c', content: 'x', senderId: 'u' }).prompt).not.toContain('被改坏');
  });

  it('getTemplate 深拷贝', async () => {
    const m = await freshImport();
    const tpl: any = m.getTemplate('debate', 'stance');
    tpl.template = '被改坏';
    expect(m.getTemplate('debate', 'stance').template).not.toBe('被改坏');
  });
});

describe('恢复默认（reset）', () => {
  it('resetTemplate 恢复内置默认并清墓碑，重启后仍生效', async () => {
    const m = await freshImport();
    m.deleteTemplate('debate', 'stance', true);
    expect(m.getDeletedTemplates()).toContain('debate.stance');
    expect(m.resetTemplate('debate', 'stance')).toBe(true);
    expect(m.getDeletedTemplates()).not.toContain('debate.stance');
    expect(m.getTemplate('debate', 'stance')).toBeDefined();
    const file = readConfigFile();
    expect(file.__deleted__).not.toContain('debate.stance');
    expect(file.debate.stance.template).toBe(m.getDefaultTemplates().debate.stance.template);
    const m2 = await freshImport();
    expect(m2.getTemplate('debate', 'stance')).toBeDefined();
  });

  it('resetTemplate 覆盖自定义内容', async () => {
    const m = await freshImport();
    m.setTemplate('vote', 'vote', { template: '自定义投票' }, true);
    m.resetTemplate('vote', 'vote');
    expect(m.getTemplate('vote', 'vote').template).toBe(m.getDefaultTemplates().vote.vote.template);
  });

  it('resetTemplate 拒绝非法 mode/phase', async () => {
    const m = await freshImport();
    expect(() => m.resetTemplate('__proto__' as any, 'toString')).toThrow(TypeError);
    expect(() => m.resetTemplate('free' as any, 'stance')).toThrow(TypeError);
  });

  it('resetAllTemplates 丢弃全部自定义与墓碑，重启后为内置默认', async () => {
    const m = await freshImport();
    m.setTemplate('free', 'fallback', { template: '自定义' }, true);
    m.deleteTemplate('debate', 'stance', true);
    m.resetAllTemplates();
    expect(m.getDeletedTemplates()).toEqual([]);
    expect(m.getTemplate('free', 'fallback').template).toBe(m.getDefaultTemplates().free.fallback.template);
    expect(m.getTemplate('debate', 'stance')).toBeDefined();
    expect(readConfigFile().__deleted__).toEqual([]);
    const m2 = await freshImport();
    expect(m2.getTemplate('free', 'fallback').template).toBe(m2.getDefaultTemplates().free.fallback.template);
  });
});
