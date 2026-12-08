/**
 * 作用域守卫：catch 块不得引用 try 块内声明的变量。
 *
 * 背景（2026-12-05 真实事故）：
 *   index.ts 里
 *     try { const localId = String(user.id); ... }
 *     catch (e) { console.warn('[Auth] 平台用户 ' + localId + ' 本地映射失败:', e.message); }
 *   `localId` 声明在 try 块作用域内，catch 里引用不到 → try 一旦抛错，catch 里的日志语句
 *   会再抛一次 ReferenceError，**真实错误被彻底掩盖**，而且 tsx 运行时只是崩在日志行。
 *
 * 这条守卫用 TypeScript AST 做精确作用域分析（不靠脆弱的正则 / 字符串剥离）。
 *
 * 判定规则（刻意保守，宁可漏报不可误报）：
 *   1. 只看 try 块（含嵌套块）内用 const/let/var/函数声明的名字；
 *   2. catch 块里以「值引用」形式出现该名字才算（属性名 obj.x、声明名、catch 参数名都不算）；
 *   3. 若整个文件里该名字还有别的声明（外层同名变量，属合法遮蔽），不报错；
 *   4. catch 参数与 try 内变量同名时，属合法遮蔽，不报错。
 */
import { describe, it, expect } from 'vitest';
import ts from 'typescript';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'coverage',
  '.tmp', 'tests', '__tests__', 'test', '.next', '.cache',
]);

function collect(dir: string, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      collect(full, out);
      continue;
    }
    if (/\.(ts|mts|cts|tsx)$/.test(e.name) && !/\.d\.ts$/.test(e.name)) out.push(full);
  }
  return out;
}

function rel(f: string): string {
  return path.relative(ROOT, f).replace(/\\/g, '/');
}

/** 收集某子树内所有「声明出来的名字」 */
function collectDeclNames(node: ts.Node, out: Map<string, ts.Node>): void {
  const add = (n: ts.Node | undefined) => {
    if (n && ts.isIdentifier(n) && !out.has(n.text)) out.set(n.text, n);
  };
  if (ts.isVariableDeclaration(node)) add(node.name);
  else if (ts.isFunctionDeclaration(node)) add(node.name);
  else if (ts.isClassDeclaration(node)) add(node.name);
  ts.forEachChild(node, (c) => collectDeclNames(c, out));
}

/** 收集某子树内所有「值引用」的名字（跳过属性名 / 声明名 / 参数名） */
function collectValueRefs(node: ts.Node, out: Set<string>): void {
  if (ts.isIdentifier(node)) {
    out.add(node.text);
    return;
  }
  if (ts.isPropertyAccessExpression(node)) {
    collectValueRefs(node.expression, out); // 只要 obj，不要 .name
    return;
  }
  if (ts.isPropertyAssignment(node)) {
    collectValueRefs(node.initializer, out); // 只要 value，不要 key
    return;
  }
  if (ts.isVariableDeclaration(node)) {
    if (node.initializer) collectValueRefs(node.initializer, out);
    return;
  }
  if (ts.isParameter(node)) {
    if (node.initializer) collectValueRefs(node.initializer, out);
    return;
  }
  if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
    if (node.body) collectValueRefs(node.body, out);
    return;
  }
  if (ts.isPropertyDeclaration(node) || ts.isMethodDeclaration(node)) {
    if ((node as any).initializer) collectValueRefs((node as any).initializer, out);
    if ((node as any).body) collectValueRefs((node as any).body, out);
    return;
  }
  ts.forEachChild(node, (c) => collectValueRefs(c, out));
}

/** 统计整个文件里某名字被声明了几次 */
function countDecls(sf: ts.SourceFile): Map<string, number> {
  const counts = new Map<string, number>();
  const bump = (n: ts.Node | undefined) => {
    if (n && ts.isIdentifier(n)) counts.set(n.text, (counts.get(n.text) ?? 0) + 1);
  };
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node)) bump(node.name);
    else if (ts.isFunctionDeclaration(node)) bump(node.name);
    else if (ts.isClassDeclaration(node)) bump(node.name);
    else if (ts.isParameter(node)) bump(node.name);
    else if (ts.isBindingElement(node)) bump(node.name);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return counts;
}

export function analyzeCatchScope(fileName: string, src: string): string[] {
  const sf = ts.createSourceFile(fileName, src, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  const declCounts = countDecls(sf);
  const errs: string[] = [];

  const visit = (node: ts.Node) => {
    if (ts.isTryStatement(node) && node.catchClause) {
      const tryNames = new Map<string, ts.Node>();
      collectDeclNames(node.tryBlock, tryNames);

      const catchClause = node.catchClause;
      const param = catchClause.variableDeclaration?.name;
      const paramName = param && ts.isIdentifier(param) ? param.text : null;

      const used = new Set<string>();
      collectValueRefs(catchClause.block, used);

      for (const name of tryNames.keys()) {
        if (name === paramName) continue; // catch 参数遮蔽，合法
        if (!used.has(name)) continue; // catch 没用它
        if ((declCounts.get(name) ?? 0) > 1) continue; // 外层还有同名声明，可能合法遮蔽
        const pos = sf.getLineAndCharacterOfPosition(catchClause.block.getStart(sf));
        errs.push(
          `${fileName}:${pos.line + 1}: catch 块引用了 try 块内声明的 \`${name}\`` +
            `（try 抛错时这里会 ReferenceError，真实错误被掩盖）`,
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return errs;
}

describe('catch 作用域守卫', () => {
  it('入口 index.ts 不得在 catch 里引用 try 块内声明的变量', () => {
    const entry = path.join(ROOT, 'index.ts');
    const errs = analyzeCatchScope(rel(entry), fs.readFileSync(entry, 'utf8'));
    expect(
      errs,
      `catch 块引用了 try 块内声明的变量：\n  ${errs.join('\n  ')}\n` +
        `修法：把该变量声明提到 try 之前（如 const localId = String(user?.id ?? '');），` +
        `或改用 try 内一定已赋值的来源（如 user.id）。`,
    ).toEqual([]);
  });

  it('src/ 下所有生产源文件同样受约束', () => {
    const files = collect(path.join(ROOT, 'src'));
    expect(files.length, 'src/ 下没扫到源文件，扫描逻辑可能坏了').toBeGreaterThan(5);
    const all: string[] = [];
    for (const f of files) all.push(...analyzeCatchScope(rel(f), fs.readFileSync(f, 'utf8')));
    expect(all, `catch 块引用了 try 块内声明的变量：\n  ${all.join('\n  ')}`).toEqual([]);
  });

  it('守卫自身有效：能抓到典型 bug，且不误报合法写法', () => {
    // 1) 必须报出来
    const bug = [
      'function f(user: any) {',
      '  try {',
      '    const localId = String(user.id);',
      '    doSomething(localId);',
      '  } catch (e: any) {',
      "    console.warn('failed for ' + localId, e.message);",
      '  }',
      '}',
    ].join('\n');
    expect(analyzeCatchScope('bug.ts', bug).length, '没抓到典型的 catch 引用 try 内变量').toBe(1);

    // 2) 合法：变量声明在 try 之前
    const ok1 = [
      'function f(user: any) {',
      "  const localId = String(user.id);",
      '  try { doSomething(localId); } catch (e: any) { console.warn(localId, e); }',
      '}',
    ].join('\n');
    expect(analyzeCatchScope('ok1.ts', ok1), '误报：声明在 try 之前是合法的').toEqual([]);

    // 3) 合法：catch 参数与 try 内变量同名（参数遮蔽）
    const ok2 = [
      'function f() {',
      '  try { const e = 1; use(e); } catch (e: any) { console.warn(e); }',
      '}',
    ].join('\n');
    expect(analyzeCatchScope('ok2.ts', ok2), '误报：catch 参数同名属合法遮蔽').toEqual([]);

    // 4) 合法：catch 里只是属性名相同（obj.localId）
    const ok3 = [
      'function f() {',
      '  try { const localId = 1; use(localId); } catch (e: any) { console.warn(ctx.localId); }',
      '}',
    ].join('\n');
    expect(analyzeCatchScope('ok3.ts', ok3), '误报：属性名相同不算引用').toEqual([]);

    // 5) 合法：外层有同名声明（遮蔽场景）
    const ok4 = [
      'function f() {',
      "  const localId = 'outer';",
      '  try { const localId = 1; use(localId); } catch (e: any) { console.warn(localId); }',
      '}',
    ].join('\n');
    expect(analyzeCatchScope('ok4.ts', ok4), '误报：外层同名声明时 catch 引用的是外层变量').toEqual([]);
  });
});
