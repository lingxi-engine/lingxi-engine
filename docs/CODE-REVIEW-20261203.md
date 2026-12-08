# 灵犀引擎 代码审查报告

审查范围：`index.ts`、`src/auth/`、`src/storage/db.ts`、`src/tools/builtin.ts`、`src/tools/executor.ts`、`src/ai/hub.ts`、`src/core/compaction.ts`、`src/core/ws-handler.ts`、`src/middleware/rate-limit.ts`、`src/routes/auth-main.ts`、`package.json`、`.gitignore`
方式：分块读取（受单次读取上限限制，未一次性加载全部源码），逐文件定位到具体行号。以下每条都附文件与行号，可直接核对。

---

## P0 · 建议本周修（安全 / 数据正确性）

### 1. 登录、找回密码、验证码接口没有限流
- 现状：`src/middleware/rate-limit.ts:77` 定义了 `authRateLimit`（5 次/分钟），但只在 `src/routes/auth-main.ts:61` 的 `/api/auth/register` 上用了。
- 未保护的接口：`/api/auth/login`(:103)、`/api/auth/login-by-id`(:115)、`/api/auth/forgot-password`(:127)、`/api/auth/reset-password`(:139)、`/api/auth/send-code`(:356)、`/api/auth/register-with-email`(:370)。
- 影响：可无限撞库；`send-code` 可被用来轰炸任意邮箱/手机号，还会烧钱。
- 建议：
  ```ts
  app.post('/api/auth/login', authRateLimit, ...);
  app.post('/api/auth/login-by-id', authRateLimit, ...);
  app.post('/api/auth/forgot-password', authRateLimit, ...);
  app.post('/api/auth/send-code', authRateLimit, ...);
  ```
  另外登录建议"双桶"：IP 桶 20 次/分 + 账号桶 5 次/分，避免 NAT 后面误伤同事。
  生产环境若上多实例，内存桶会失效，需要换 Redis（或至少按实例数乘额度）。

### 2. `safePath` 前缀校验可被兄弟目录绕过
- 位置：`src/tools/builtin.ts:118`、`:128`
  ```ts
  if (!resolved.startsWith(base)) throw ...
  ```
- 问题：`base = C:\data\ws`，传入 `C:\data\ws-evil\x`，`startsWith` 为 true，直接逃出沙箱。`..` 虽然被 `resolve` 消除了，但符号链接（`mklink /D`）仍能指到外面。
- 顺带：沙箱关闭时（`:110-126`）绝对路径几乎全放开，只拦了 `c:/windows/` 等 6 个前缀，属"设计如此"，但至少要把 `C:\Users\...\AppData`、`.ssh`、`.env` 加进黑名单。
- 建议统一成一个函数并复用 `src/core/sandbox.ts` 里已修好的写法：
  ```ts
  const withSep = base.endsWith(sep) ? base : base + sep;
  if (resolved !== base && !resolved.startsWith(withSep)) throw ...
  // 再做一次 realpath 校验，防符号链接
  const real = realpathSync.native(resolved);
  if (real !== base && !real.startsWith(withSep)) throw ...
  ```

### 3. `db.run` / `db.exec` 把写库失败吞掉了
- 位置：`src/storage/db.ts:350-353`（exec）、`:362-365`（run）
  ```ts
  } catch (e) { console.error('[DB] run error:', e.message); 
    return { changes: 0, lastInsertRowid: 0 }; }
  ```
- 影响：UNIQUE 冲突、NOT NULL、磁盘满、库被锁全部表现为"成功但没写进去"，调用方拿到 `changes:0` 也不检查。消息、订单、钱包这类数据会静默丢失，且线上只能靠翻日志发现。
- 建议：写入类（run/exec 非 SELECT）失败必须 `throw`；只对纯查询保留容错。至少加 `if (!isQuery) throw e;`。同时把 SQL 参数打码后再进日志。

---

## P1 · 建议本月修（稳定性 / 成本）

### 4. token 预算漏算 tool_calls 参数 → 上下文仍会撞上限
- 位置：`src/core/compaction.ts:29-31`，`executor.ts:430` 用的就是这个函数。
  ```ts
  sum + (m.content ? estimateTokens(m.content) : 0) + 4
  ```
- 问题：`assistant.tool_calls[].function.arguments` 完全没算。一次 `write_file` 的 content 可能有 50KB，估算值却接近 0，导致"以为没超预算"，实际请求 400。
- 建议：
  ```ts
  const argsLen = m.tool_calls?.reduce((s,t)=>s+String(t?.function?.arguments||'').length,0) || 0;
  return sum + (m.content?estimateTokens(m.content):0) + Math.ceil(argsLen/3) + 4;
  ```
  并在工具结果落地前做单条硬截断（比如 > 32KB 截断 + 提示"已截断，可用 offset 续读"），现在 `executor.ts:828` 的 4000 字截断只覆盖了部分路径。

### 5. 重试三层叠加，一次 429 可能打 8~16 次请求
- 位置：`src/ai/hub.ts:381`、`:503` 客户端 `maxRetries: 1`；`hub.ts:1088` 外层 `MAX_RETRIES=3`；`executor.ts:520` 又包了一层 `runWithRetry`。
- 影响：`(1+1) × (1+3) × executor 重试` —— 限流时会把自己打成雪崩，费用也翻倍。
- 建议：只保留 `retry-coordinator` 一层。SDK 客户端统一设 `maxRetries: 0`，hub 内层不再循环，由 executor 的预算统一控制。

### 6. 400 被误判为"模型永久下线"并持久拉黑
- 位置：`hub.ts:1135-1139`，`FATAL_STATUSES` 命中后调 `recordModelFailure`。
- 问题：400 也可能是"上下文超长""temperature 非法""图片格式不对""messages 结构不合法"，这些是请求问题不是模型问题。一旦拉黑，用户换模型才能恢复，很难排查。
- 建议：只对 `error.code === 'model_not_found'`、`invalid_model`、404/410 这类拉黑；400 只做提示，并把 `error.message` 原样透传给用户。

### 7. bcrypt 同步调用阻塞整个事件循环
- 位置：`src/auth/index.ts:126`（hashSync rounds=12）、`:192/:219/:230`（compareSync）、`:316`。
- 影响：12 轮 bcrypt 约 200-300ms，这期间 HTTP、WebSocket 心跳、AI 流式输出全部停摆。几十人同时登录就是明显卡顿。
- 建议：改用 `await bcrypt.hash()` / `await bcrypt.compare()`（bcryptjs 也支持 Promise 版），登录失败路径也保持同样耗时，防时序侧信道。

### 8. Kimi 温度兼容是全局硬编码
- 位置：`hub.ts:18-39`、`:1102`、`:1150`
- 问题：只要模型名含 kimi/moonshot 就强制 `temperature=1`，用户配的 0.3 被静默丢弃，且未来其他模型有类似限制还得再改代码。
- 建议：在 provider/model 配置里加能力字段 `supportedParams` / `fixedParams: { temperature: 1 }`，由配置驱动，不在代码里写死。

---

## P2 · 工程质量（有空就做）

9. **仓库卫生**：`src/core/` 下散落 20+ 个 `_*.py` 调试脚本和 15 个 `*.bak-*` 备份（如 `ws-handler.ts.bak-allfix-20261102`），`src/routes-v1.7.ts` 与现路由并存。建议一次性清理，历史交给 git。
10. **根目录凭证文件**：`_login_ok.json`、`_reg_ok.json` 内含明文 `accessToken` / `refreshToken`。虽然 `.gitignore` 的 `/_*.json` 已覆盖，但它们仍会被盲目打包的脚本带走。建议删除或移到 `/data/`，打包脚本改白名单。
11. **WS token 走 query string**（`index.ts:3496`）：会留在 nginx access log 和浏览器历史里。建议改用 `Sec-WebSocket-Protocol` 传票，或先 HTTP 换一次性 ticket 再升级。
12. **JWT 未限算法**（`src/auth/index.ts:76`）：`jwt.verify` 未传 `algorithms`。虽然 jsonwebtoken v9 默认拒绝 `none`，但显式 `{ algorithms: ['HS256'] }` 更稳，尤其你们配了 `JWT_SECRET_FALLBACKS` 多密钥。
13. **全链路非流式**：`hub.ts:1099` 用 `create` 而非 `stream`，`max_tokens` 给到 16384。长回答首字延迟高、超时后整段重试浪费 token，用户观感是"卡住了"。建议默认流式，增量落库并支持断点续传。
14. **热点 SQL 未缓存 prepared statement**：`db.prepare` 每次调用都新建（`db.ts:378`），消息列表这种高频查询会有额外开销。可用 `Map<sql, stmt>` 缓存（注意 better-sqlite3 的 stmt 可复用）。
15. **`vm` 降级不是安全边界**（`builtin.ts:585-609`）：注释已承认原型链可逃逸，`this.constructor.constructor('return process')()` 就能拿到 process。作为本机个人 Agent 可接受，但如果是多租户/公开部署，必须强制 Docker 或 `CODE_EXEC_DISABLE_VM=1`。

---

## 架构层面的三条建议

1. **单一真相**：模型列表、路由、工具注册在 `src/ai/hub.ts`、`src/tools/registry.ts`、`src/routes/` 三处各有兜底逻辑，出问题时很难判断哪层生效。建议把"可用模型 + 能力 + 固定参数 + 黑名单"收敛到一个 `ModelProfile` 配置，其余模块只读。
2. **可观测性**：AI 调用目前只有 console。建议加一个 `requestId` 串起 executor → hub → provider，记录 `model / attempts / prompt_tokens / 耗时 / 最终状态`，落一张 `ai_calls` 表。现在排查"为什么慢/为什么失败"只能靠 grep 日志。
3. **回归测试优先级**：现有 bug 集中在四类，建议按此顺序补测试——① tool_calls 与 tool 消息配对（已有修复，需锁死）② 上下文预算边界（构造 100 万字符的 tool 结果）③ 限流命中（含代理头）④ 沙箱路径逃逸（`../`、兄弟目录、符号链接）。

---

## 一句话结论

**安全上有一个真窟窿（认证接口无限流）和一个可绕过（safePath 前缀判断）；数据上有静默丢写风险（db 吞异常）；成本/稳定性上有两处会放大（token 估算漏 tool_calls、三层重试叠加）。** 其余多为工程卫生与可维护性问题，按 P2 慢慢清理即可。整体代码的防御性注释写得相当细，问题不在"没想过"，而在"修在 A 处忘了 B 处"——建议把这类横切逻辑（路径校验、重试、token 估算）各自收敛成一个模块，避免下次再漏。
