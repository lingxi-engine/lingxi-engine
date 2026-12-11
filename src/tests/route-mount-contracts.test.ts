/**
 * 路由挂载 / SQL 语义契约测试（2026-12-05）
 *
 * 背景：2026-12-04 发现 /api/admin/dashboard、/api/admin/usage 等端点「代码早就写好，
 * 但从未在入口挂载」——管理后台点进去直接 404。src/routes/ 下 17 个死文件（共 3623 行）
 * 是同一类事故的温床。
 *
 * 2026-12-05 又在 index.ts 里挖出三个「sql.js → better-sqlite3 迁移残留」导致的
 * **静默失败**（都不报错、日志还显示成功）：
 *   1. s.get()[0] —— 兼容壳的 get() 是 better-sqlite3 语义（返回行对象），
 *      sql.js 的「返回列值数组」语义并不存在 → [0] 恒为 undefined
 *   2. SQL 字符串字面量用双引号（display_name = "访客"）→ better-sqlite3 默认关闭
 *      DQS，直接抛 no such column: "访客"
 *   3. 上面两者都被空 catch / catch { warn } 吞掉 → 迁移「假成功」
 *
 * 靠 scripts/audit-dead-routes.cjs 手动巡检挡不住复发（没人天天跑），
 * 所以把扫描逻辑搬进 vitest 当门禁。纯静态扫描，不启动服务、不碰数据库。
 */
import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import ts from 'typescript';

const ROOT = process.cwd();
const ENTRY = path.join(ROOT, 'index.ts');
const ROUTES_DIR = path.join(ROOT, 'src', 'routes');
const rel = (f: string) => path.relative(ROOT, f).replace(/\\/g, '/');

// 引号/反斜杠字符：不用字符字面量，规避 oxc 解析器对反引号字面量的 PARSE_ERROR
const SQ = String.fromCharCode(39);
const DQ = String.fromCharCode(34);
const BT = String.fromCharCode(96);
/** 引号字符类：单引号+双引号+反引号 —— 用变量拼，避免在正则/模板串里写字面反引号 */
const QUOTES = '[' + SQ + DQ + BT + ']';
const BS = String.fromCharCode(92);

/**
 * 去掉注释（字符串感知）。
 *
 * ⚠️ 不能用 /\/\*[\s\S]*?\*\// 这种朴素正则：
 *    index.ts 里有 app.use('/api/admin/*', adminAuth)，字符串里的 /* 会被当成
 *    块注释起点，一路吞到下一个「星号斜杠」，把 1302~1389 行全部路由注册吃掉
 *    —— 正是本测试第一版「关键端点全部缺失」假失败的原因。
 *    所以这里做真正的逐字符扫描，跟踪引号状态，只在字符串外删注释。
 */
function stripComments(src: string): string {
  let out = '';
  let i = 0;
  const n = src.length;
  // 注释替换为等长空白而非删除，保持行号与原文一致（守卫行号比较依赖它）
  const blank = (chunk: string) => chunk.replace(/[^\n]/g, ' ');

  while (i < n) {
    const c = src[i];
    const next = src[i + 1];

    // 字符串 / 模板字面量：原样保留
    if (c === SQ || c === DQ || c === BT) {
      const quote = c;
      let j = i + 1;
      while (j < n) {
        if (src[j] === BS) { j += 2; continue; }
        if (src[j] === quote) { j++; break; }
        j++;
      }
      out += src.slice(i, j);
      i = j;
      continue;
    }

    if (c === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      out += blank(src.slice(i, stop));
      i = stop;
      continue;
    }

    if (c === '/' && next === '/') {
      const end = src.indexOf('\n', i + 2);
      const stop = end < 0 ? n : end;
      out += blank(src.slice(i, stop));
      i = stop;
      continue;
    }

    out += c;
    i++;
  }
  return out;
}

/**
 * 提取源码里所有 JS 字符串字面量的**内容**（已去注释）。
 *
 * 为什么必须「只看字符串内容」而不是整行：SQL 语义守卫要判断的是
 * 「SQL 内部是否用双引号做字符串字面量」，而 db.run("UPDATE ... WHERE x = 'y'")
 * 这种「JS 外层双引号 + SQL 内层单引号」是完全正确的写法。
 * 按整行扫会把外层定界符误判成 SQL 内部字面量（第一版假阳性 40+ 条）。
 */
function extractStrings(src: string): { text: string; line: number }[] {
  const out: { text: string; line: number }[] = [];
  let i = 0;
  let line = 1;
  const n = src.length;

  while (i < n) {
    const c = src[i];
    if (c === '\n') { line++; i++; continue; }

    if (c === SQ || c === DQ || c === BT) {
      const quote = c;
      const startLine = line;
      let j = i + 1;
      let buf = '';
      while (j < n) {
        const ch = src[j];
        if (ch === BS) {
          if (src[j + 1] === '\n') line++;
          buf += src.slice(j, j + 2);
          j += 2;
          continue;
        }
        if (ch === '\n') line++;
        if (ch === quote) { j++; break; }
        buf += ch;
        j++;
      }
      out.push({ text: buf, line: startLine });
      i = j;
      continue;
    }
    i++;
  }
  return out;
}

const entryRaw = fs.readFileSync(ENTRY, 'utf8').replace(/\r/g, '');
const entry = stripComments(entryRaw);
const entryLines = entry.split('\n');

/** 源码文件集合（排除 node_modules / dist） */
function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git' || e.name === 'dist') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkTs(p));
    else if (e.name.endsWith('.ts') || e.name.endsWith('.tsx')) out.push(p);
  }
  return out;
}
const ALL_SRC = [...walkTs(path.join(ROOT, 'src')), ENTRY, path.join(ROOT, 'platform-server.ts')].filter(f =>
  fs.existsSync(f),
);
/** 生产代码：排除测试目录（测试里的断言字符串本身就会命中 SQL/.get() 规则） */
const PROD_SRC = ALL_SRC.filter(f => !/[\\/](\.?__?)?tests?[\\/]/.test(f) && !f.endsWith('.d.ts'));

const readStripped = (f: string) => stripComments(fs.readFileSync(f, 'utf8').replace(/\r/g, ''));

/**
 * 管理后台路由实现（2026-12-09 从 index.ts 抽出，index.ts 5066 → 4807 行）。
 * 入口必须：① 从 ./src/routes/admin-console.js 导入 registerAdminConsoleRoutes；
 *           ② 在 app.use('/api/admin/*', adminAuth) 之后调用它。
 * 两条都满足，模块内的 app.get/post(...) 才等价于「挂在入口、守卫之后」。
 */
const ADMIN_MODULE = path.join(ROOT, 'src', 'routes', 'admin-console.ts');
const adminEntry = readStripped(ADMIN_MODULE);
const adminEntryLines = adminEntry.split('\n');
/** 入口里 registerAdminConsoleRoutes(app, ...) 的调用行（1-based；import 行不算） */
const adminRegisterLine =
  entryLines.findIndex(l => /registerAdminConsoleRoutes\s*\(\s*app\b/.test(l)) + 1;

/**
 * 用 TypeScript AST 提取源码里所有字符串/模板字面量的**内容**。
 *
 * 为什么不用手搓的引号状态机：模板串嵌套、正则字面量里的引号
 * 都会让状态机配对错乱，后续所有字符串全部污染（第一版就因此报出一堆含 JS 代码和注释的假阳性）。
 * AST 是编译器级解析，不会错配。
 */
function sqlStringsOf(src: string, fileName: string): { text: string; line: number }[] {
  const sf = ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, true);
  const out: { text: string; line: number }[] = [];
  const visit = (node: ts.Node) => {
    const isStr =
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node);
    if (isStr) {
      const text = (node as any).text as string;
      if (typeof text === "string") {
        out.push({ text, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** 高价值端点：全部曾因「写好没挂载」出过事故，或属安全敏感面 */
const CRITICAL_ROUTES: { method: string; route: string; why: string }[] = [
  { method: 'app.get', route: '/api/admin/dashboard', why: '管理后台概览，曾 404' },
  { method: 'app.get', route: '/api/admin/usage', why: '管理后台用量，曾 404' },
  { method: 'app.post', route: '/api/admin/invite-codes', why: '邀请码发放' },
  { method: 'app.get', route: '/api/admin/invite-codes', why: '邀请码列表' },
  { method: 'app.post', route: '/api/admin/users/:id/ban', why: '封禁用户' },
  { method: 'app.post', route: '/api/admin/users/:id/unban', why: '解封用户' },
  { method: 'app.delete', route: '/api/admin/users/:id', why: '删除用户（级联）' },
  { method: 'app.get', route: '/api/admin/audit-logs', why: '审计日志查询（2026-12-05 新增）' },
  { method: 'app.get', route: '/api/user/me', why: '当前登录用户' },
  // 聊天模式模板：web/admin.html 的模板管理面板强依赖，任一缺失都直接 404
  { method: 'app.get', route: '/api/admin/chat-mode-templates', why: '模板列表（管理面板首屏）' },
  { method: 'app.get', route: '/api/admin/chat-mode-templates/:mode/:phase', why: '单个模板（编辑表单回填）' },
  { method: 'app.post', route: '/api/admin/chat-mode-templates', why: '保存模板（热重载 + 持久化）' },
  { method: 'app.delete', route: '/api/admin/chat-mode-templates/:mode/:phase', why: '删除模板（写墓碑）' },
  { method: 'app.post', route: '/api/admin/chat-mode-templates/:mode/:phase/reset', why: '恢复单个默认（误删内置模板的唯一回退）' },
  { method: 'app.post', route: '/api/admin/chat-mode-templates/reset-all', why: '全部恢复默认' },
];

/** admin 写操作：必须位于 adminAuth 守卫之后（method 精确匹配，避免被同名 GET 行抢先命中） */
const ADMIN_MUTATIONS: { method: string; route: string }[] = [
  { method: 'post', route: '/api/admin/invite-codes' },
  { method: 'post', route: '/api/admin/users/:id/ban' },
  { method: 'post', route: '/api/admin/users/:id/unban' },
  { method: 'delete', route: '/api/admin/users/:id' },
  { method: 'post', route: '/api/admin/chat-mode-templates' },
  { method: 'delete', route: '/api/admin/chat-mode-templates/:mode/:phase' },
  { method: 'post', route: '/api/admin/chat-mode-templates/:mode/:phase/reset' },
  { method: 'post', route: '/api/admin/chat-mode-templates/reset-all' },
];

/**
 * 存量死文件白名单（冻结）。
 * ⚠️ 名单只能缩短、不能增加：新增死文件会让测试失败。清理一个就删一个，直到清零。
 *
 * ✅ 2026-12-08：17 个死路由文件（admin/agent/auth-main/auth/channel/chat/custom-providers/
 *    force-complete/lan/memory-admin/provider/rag/skills/subagents/system/workflow/workflows）
 *    已全部删除，白名单清零。
 *    此后 src/routes/ 下任何「写好但从未挂载」的文件都会让测试直接失败。
 */
const KNOWN_DEAD_ROUTES: string[] = [];

/** 「被其他文件引用、但未在入口挂载」——同样是债务，暂不阻塞 */
/** 「被其他文件引用、但未在入口挂载」——同样是债务，暂不阻塞
 *  ✅ 2026-12-08：a2a.ts 已在 index.ts 注册（A2A 协议上线），名单清零。
 */
const KNOWN_REFERENCED_NOT_MOUNTED: string[] = [];

describe('路由挂载契约', () => {
  it('关键端点必须在入口文件里真实注册（防「写好没挂载」）', () => {
    // /api/admin/* 的实现位于 admin-console.ts；其「真实注册」由下一个用例（入口在守卫之后调用）保证
    const missing: string[] = [];
    for (const { method, route, why } of CRITICAL_ROUTES) {
      const re = new RegExp(`${method.replace('.', '\\.')}\\(\\s*${QUOTES}${route.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}${QUOTES}`);
      const haystack = route.startsWith('/api/admin/') ? entry + '\n' + adminEntry : entry;
      if (!re.test(haystack)) missing.push(`${method}('${route}') —— ${why}`);
    }
    expect(missing, `以下关键端点未在 index.ts / admin-console.ts 注册：\n  ${missing.join('\n  ')}`).toEqual([]);
  });

  it('admin-console 模块必须被入口在 adminAuth 守卫之后挂载（模块内路由才算真实注册）', () => {
    expect(entry, 'index.ts 未导入 registerAdminConsoleRoutes').toMatch(/import \{ registerAdminConsoleRoutes \} from '\.\/src\/routes\/admin-console\.js'/);
    const guardLine = entryLines.findIndex(l => l.includes("app.use('/api/admin/*', adminAuth)")) + 1;
    expect(guardLine, "index.ts 里必须有 app.use('/api/admin/*', adminAuth)").toBeGreaterThan(0);
    expect(adminRegisterLine, 'index.ts 未调用 registerAdminConsoleRoutes(app, ...) → admin-console.ts 全部路由生产 404').toBeGreaterThan(0);
    expect(
      adminRegisterLine,
      `registerAdminConsoleRoutes 在第 ${adminRegisterLine} 行，早于守卫第 ${guardLine} 行 → admin 路由鉴权绕过`,
    ).toBeGreaterThan(guardLine);
    // 守卫单一来源在入口：模块内不得再挂 app.use（避免「路由在前、守卫在后」的假安全）
    expect(adminEntry).not.toMatch(/\bapp\.use\(/);
  });

  it('admin 鉴权守卫必须存在且覆盖所有 admin 写操作', () => {
    const guardLine = entryLines.findIndex(l => l.includes("app.use('/api/admin/*', adminAuth)")) + 1;
    expect(guardLine, "index.ts 里必须有 app.use('/api/admin/*', adminAuth)").toBeGreaterThan(0);
    // 模块整体在守卫之后挂载，等价于模块内每条写操作都在守卫之后
    expect(adminRegisterLine, 'index.ts 未调用 registerAdminConsoleRoutes(app, ...)').toBeGreaterThan(guardLine);

    const bypassed: string[] = [];
    for (const { method, route } of ADMIN_MUTATIONS) {
      const re = new RegExp('app\\.' + method + '\\s*\\(');
      const inEntry = entryLines.findIndex(l => l.includes(`('${route}'`) && re.test(l));
      const inModule = adminEntryLines.findIndex(l => l.includes(`('${route}'`) && re.test(l));
      if (inEntry >= 0) {
        // 仍留在入口的 admin 写操作：逐行核对，必须位于守卫之后
        if (inEntry + 1 < guardLine) {
          bypassed.push(`${method.toUpperCase()} ${route}：入口第 ${inEntry + 1} 行，早于守卫第 ${guardLine} 行 → 鉴权绕过`);
        }
      } else if (inModule < 0) {
        bypassed.push(`${method.toUpperCase()} ${route}：index.ts 与 admin-console.ts 均未找到注册行`);
      }
    }
    expect(bypassed, `admin 写操作鉴权顺序错误：\n  ${bypassed.join('\n  ')}`).toEqual([]);
  });

  it('A2A 协议适配层必须在主入口注册（防「写好没挂载」复发）', () => {
    // 2026-12-08 之前 src/routes/a2a.ts 有 375 行实现 + 测试，却从未在 index.ts 注册，
    // 生产环境 /.well-known/agent.json 与 /a2a 全部 404（与 v2.0.25「改名端点 404」同类事故）。
    if (String(process.env.A2A_ENABLED ?? '1').toLowerCase() === 'false') return; // 显式关闭时跳过
    const registered = /registerA2ARoutes\s*\(\s*app/.test(entry);
    expect(
      registered,
      'src/routes/a2a.ts 存在但主入口未调用 registerA2ARoutes(app, ...) → /a2a 与 /.well-known/agent.json 生产 404',
    ).toBe(true);
  });

  it('src/routes/ 下不得新增死文件（白名单冻结，只能减不能增）', () => {
    const texts = new Map(ALL_SRC.map(f => [f, fs.readFileSync(f, 'utf8').replace(/\r/g, '')]));
    const routeFiles = fs.readdirSync(ROUTES_DIR).filter(f => f.endsWith('.ts'));
    const dead: string[] = [];
    const partial: string[] = [];

    for (const f of routeFiles) {
      const base = f.replace(/\.ts$/, '');
      const self = path.join(ROUTES_DIR, f);
      const re = new RegExp(`(routes/|\\./)${base}(\\.js)?${QUOTES}`, 'g');
      const refs: string[] = [];
      for (const [g, t] of texts) {
        if (g === self) continue;
        if (t.match(re)) refs.push(rel(g));
      }
      const mountedByEntry = refs.some(r => r === 'index.ts' || r === 'src/routes/index.ts');
      if (refs.length === 0) dead.push(f);
      else if (!mountedByEntry) partial.push(f);
    }

    const newDead = dead.filter(f => !KNOWN_DEAD_ROUTES.includes(f));
    expect(
      newDead,
      `发现新增的死路由文件（写好但从未挂载）：\n  ${newDead.join('\n  ')}\n` +
        `请在入口挂载它们，或直接删除；确需保留请加入 KNOWN_DEAD_ROUTES 并注明理由。`,
    ).toEqual([]);

    const cleaned = KNOWN_DEAD_ROUTES.filter(f => !routeFiles.includes(f));
    expect(
      cleaned,
      `白名单里的文件已不存在，请从 KNOWN_DEAD_ROUTES 移除以保持名单准确：\n  ${cleaned.join('\n  ')}`,
    ).toEqual([]);

    const newPartial = partial.filter(f => !KNOWN_REFERENCED_NOT_MOUNTED.includes(f));
    expect(newPartial, `发现「被引用但未在入口挂载」的路由文件：\n  ${newPartial.join('\n  ')}`).toEqual([]);
  });

  it('高危 admin 写操作与模板写操作都必须有 recordAudit 埋点', () => {
    // 模板 CRUD 曾只写 inbox（addAuditLog），/api/admin/audit-logs 用的是 listAudit → 查不到，事故无法回溯
    const actions = [
      'invite.create',
      'user.ban',
      'user.unban',
      'user.delete',
      'template.create',
      'template.update',
      'template.delete',
      'template.reset',
      'template.reset_all',
    ];
    const missing = actions.filter(a => !(entry + '\n' + adminEntry).includes(`action: '${a}'`));
    expect(missing, `以下操作缺少 recordAudit 埋点（/api/admin/audit-logs 查不到）：${missing.join(', ')}`).toEqual([]);
  });
});

describe('SQL 语义契约（sql.js → better-sqlite3 迁移残留）', () => {
  it('禁止 .get()[n]：兼容壳的 get() 返回行对象，不是列值数组', () => {
    // index.ts:319 曾写 while (s.step()) orphans.push(s.get()[0])
    // → orphans 全是 undefined → UPDATE ... WHERE id = undefined 命中 0 行 → 迁移假成功
    const offenders: string[] = [];
    for (const f of PROD_SRC) {
      readStripped(f).split('\n').forEach((l, i) => {
        if (/\.get\(\s*\)\s*\[/.test(l)) offenders.push(`${rel(f)}:${i + 1}: ${l.trim().slice(0, 110)}`);
      });
    }
    expect(
      offenders,
      `发现 sql.js 风格的 .get()[n]（better-sqlite3 下恒为 undefined）：\n  ${offenders.join('\n  ')}\n` +
        `改用 .all().map(r => r.xxx) 或 .getAsObject().xxx。`,
    ).toEqual([]);
  });

  /** SQL 保留字作标识符时必须加双引号，这类引用是合法的 */
  const SAFE_IDENT_REFS = new Set([
    'order', 'group', 'key', 'index', 'table', 'column', 'values', 'check', 'default',
    'primary', 'foreign', 'unique', 'constraint', 'desc', 'asc', 'limit', 'offset',
    'rowid', 'strict', 'without', 'nulls', 'first', 'last', 'conflict', 'replace',
  ]);

it('禁止 SQL 字符串字面量用双引号（可移植性：严格 SQLite 会直接建表失败）', () => {
    // 背景：index.ts 曾有 display_name = "访客"，当时被归因为 DQS 关闭。
    // ⚠️ 2026-12-05 实测：当前安装的 better-sqlite3 **并未**关闭 DQS（DEFAULT "" 可正常建表），
    // 所以它不是当下故障原因；保留这条守卫是为了**可移植性**——换成严格编译的 SQLite
    // （SQLITE_DQS=0）时，双引号字面量会让 CREATE TABLE 直接失败 → 服务起不来。
    // SQL 判定收紧到「带完整子句骨架」，否则 CSS 选择器（select,textarea,[role="button"]）会误报。
    const SQL_SHAPE =
      /\b(SELECT\s[\s\S]*\bFROM\b|UPDATE\s+\w+\s+SET|INSERT\s+(OR\s+\w+\s+)?INTO|DELETE\s+FROM|PRAGMA\s+\w+|CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE)\b/i;
    const offenders: string[] = [];
    for (const f of PROD_SRC) {
      for (const s of sqlStringsOf(readStripped(f), rel(f))) {
        if (!SQL_SHAPE.test(s.text)) continue;
        const re = /"([^"]*)"/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(s.text)) !== null) {
          const inner = m[1];
          // 纯标识符且是 SQL 保留字 → 必须加引号的合法标识符引用（ORDER BY "order"），放行
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(inner)) {
            if (!SAFE_IDENT_REFS.has(inner.toLowerCase())) {
              offenders.push(`${rel(f)}:${s.line}: "${inner}" 疑似字符串字面量 → ${s.text.replace(/\s+/g, " ").slice(0, 90)}`);
            }
            continue;
          }
          // 含模板插值 → 动态标识符或 JS 片段，跳过
          if (inner.includes('${')) continue;
          offenders.push(`${rel(f)}:${s.line}: ...${s.text.replace(/\s+/g, " ").slice(0, 100)}`);
          break;
        }
      }
    }
    expect(
      offenders,
      `SQL 里出现双引号字符串字面量（严格编译的 SQLite（SQLITE_DQS=0）会把它当标识符并抛错）：\n  ${offenders.join("\n  ")}\n` +
        `SQL 字符串字面量必须用单引号；标识符引用请保持纯标识符形式。`,
    ).toEqual([]);
  });

  it('numeric_id 补分配必须存在、SQL 用单引号字面量、且不静默吞错', () => {
    // 回归护栏：2026-12-05 这几处同时失效（启动迁移 + 平台 admin 映射 + 访客连接热路径）。
    // 注意不能断言「恰好 N 处」——实现已从 2 处涨到 6 处，写死数量会让正常演进触发假失败。
    const hitIdx: number[] = [];
    entryLines.forEach((l, i) => {
      if (l.includes('UPDATE users SET numeric_id')) hitIdx.push(i);
    });
    expect(
      hitIdx.length,
      'index.ts 里必须保留 numeric_id 补分配实现（启动迁移 / 平台 admin 映射 / 访客连接热路径）',
    ).toBeGreaterThan(0);

    const badQuote: string[] = [];
    const silent: string[] = [];
    for (const idx of hitIdx) {
      const inner = extractStrings(entryLines[idx]).map(s => s.text).join(' ');
      if (inner.includes('"')) badQuote.push(`${rel(ENTRY)}:${idx + 1}: ${entryLines[idx].trim().slice(0, 110)}`);

      // 往后 15 行内不允许出现空 catch —— 当年正是空 catch 把 SQL 报错吞成了「迁移成功」
      for (let j = idx; j < Math.min(entryLines.length, idx + 15); j++) {
        if (/catch\s*(\([^)]*\))?\s*\{\s*\}/.test(entryLines[j])) {
          silent.push(`${rel(ENTRY)}:${j + 1}: ${entryLines[j].trim().slice(0, 110)}`);
          break;
        }
      }
    }

    expect(badQuote, `numeric_id 补分配 SQL 仍含双引号字面量：\n  ${badQuote.join('\n  ')}`).toEqual([]);
    expect(
      silent,
      `numeric_id 补分配附近的 catch 被写成空块（报错会被静默吞掉）：\n  ${silent.join('\n  ')}\n` +
        `至少要 console.warn，把失败原因打出来。`,
    ).toEqual([]);
  });
});
