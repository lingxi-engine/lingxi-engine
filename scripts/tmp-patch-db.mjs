import fs from 'node:fs';

const P = 'C:/Users/Administrator/lingxi-engine/src/storage/db.ts';
let src = fs.readFileSync(P, 'utf8');
if (src.includes('FIX(邮箱归一化)')) { console.log('ALREADY_PATCHED'); process.exit(0); }
const start = src.indexOf('export function getUserByEmail');
if (start < 0) { console.error('START_NOT_FOUND'); process.exit(1); }
const endIdx = src.indexOf('\n}', start);
if (endIdx < 0) { console.error('END_NOT_FOUND'); process.exit(1); }
const eol = src.includes('\r\n') ? '\r\n' : '\n';
const body = src.slice(start, endIdx + 2);
console.log('---OLD---');
console.log(JSON.stringify(body));
const NEW = [
  'export function getUserByEmail(email: string) {',
  '  if (!_db) return undefined;',
  '  // 2026-12-30 FIX(邮箱归一化): 注册/登录已统一 trim+小写，但历史行里可能仍存着大写邮箱。',
  '  // 数据层统一口径：先精确命中，未命中再走 LOWER 兜底，',
  '  // 避免 forgot-password / send-code 因大小写不同而「查不到账号却照样回已发送」。',
  '  const norm = String(email ?? "").trim().toLowerCase();',
  '  if (!norm) return undefined;',
  '  const hit = cachedPrepare(`SELECT * FROM users WHERE email = ?`).get(norm);',
  '  if (hit) return hit;',
  '  return cachedPrepare(`SELECT * FROM users WHERE LOWER(email) = ?`).get(norm);',
  '}',
].join(eol);
src = src.slice(0, start) + NEW + src.slice(endIdx + 2);
fs.writeFileSync(P, src, 'utf8');
console.log('PATCHED');
