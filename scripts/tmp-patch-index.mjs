import fs from 'node:fs';

const P = 'C:/Users/Administrator/lingxi-engine/index.ts';
let src = fs.readFileSync(P, 'utf8');
const eol = src.includes('\r\n') ? '\r\n' : '\n';
let changed = 0;

function insertAfterLine(src, lineStartsWith, fromIndex, insertedLine) {
  const i = src.indexOf(lineStartsWith, fromIndex);
  if (i < 0) throw new Error('anchor not found: ' + lineStartsWith);
  const nl = src.indexOf('\n', i);
  return src.slice(0, nl + 1) + insertedLine + eol + src.slice(nl + 1);
}

// ── 1) /api/auth/register: 验证码必须 purpose='register' ────────────────────
if (!src.includes('FIX(验证码用途)')) {
  let pos = src.indexOf('const storedCode = verificationCodes.get(email);');
  if (pos < 0) throw new Error('register storedCode anchor missing');
  const indent = '        ';
  src = insertAfterLine(
    src,
    'if (!storedCode) return res.status(400).json(',
    pos,
    indent + "// 2026-12-30 FIX(验证码用途): 注册只认 purpose='register' 的码，" +
      '防止拿「找回密码」的码去注册（反之 reset 侧已有同类校验）',
  );
  // 上面先插注释，再把实际判断插在注释之后
  const cpos = src.indexOf('FIX(验证码用途)', pos);
  const commentEnd = src.indexOf('\n', cpos);
  src =
    src.slice(0, commentEnd + 1) +
    indent +
    "if (storedCode.purpose && storedCode.purpose !== 'register') return res.status(400).json({ error: '验证码用途不匹配，请重新获取' });" +
    eol +
    src.slice(commentEnd + 1);
  changed++;
}

// ── 2) /api/auth/register-with-email: 同样校验 purpose ─────────────────────
if (!src.includes('FIX(验证码用途-B)')) {
  const start = src.indexOf("app.post('/api/auth/register-with-email'");
  if (start < 0) throw new Error('register-with-email route missing');
  const pos = src.indexOf('const stored = verificationCodes.get(email);', start);
  if (pos < 0) throw new Error('register-with-email stored anchor missing');
  const indent = '      ';
  src = insertAfterLine(
    src,
    'if (!stored) return res.status(400).json(',
    pos,
    indent + "// 2026-12-30 FIX(验证码用途-B): 老版验证码注册同样只认 purpose='register'",
  );
  const cpos = src.indexOf('FIX(验证码用途-B)', pos);
  const commentEnd = src.indexOf('\n', cpos);
  src =
    src.slice(0, commentEnd + 1) +
    indent +
    "if (stored.purpose && stored.purpose !== 'register') return res.status(400).json({ error: '验证码用途不匹配，请重新获取' });" +
    eol +
    src.slice(commentEnd + 1);
  changed++;
}

// ── 3) forgot-password / reset-password: 邮箱与注册口径统一（trim + 小写）───
const fpOld = `const email = String((req.body || {}).email || '').trim();`;
const fpNew = `const email = String((req.body || {}).email || '').trim().toLowerCase(); // 2026-12-30 FIX(邮箱归一化)`;
if (src.includes(fpOld)) {
  src = src.replace(fpOld, fpNew);
  changed++;
} else {
  console.log('skip: forgot-password email line not found');
}

const rpOld = `const em = String(email || '').trim();`;
const rpNew = `const em = String(email || '').trim().toLowerCase(); // 2026-12-30 FIX(邮箱归一化)`;
if (src.includes(rpOld)) {
  src = src.replace(rpOld, rpNew);
  changed++;
} else {
  console.log('skip: reset-password email line not found');
}

fs.writeFileSync(P, src, 'utf8');
console.log('PATCHED index.ts, changes=' + changed);
