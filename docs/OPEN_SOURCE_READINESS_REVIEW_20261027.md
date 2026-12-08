# 灵犀引擎 · 开源前体检报告

- 体检日期：2026-10-27
- 体检方式：AI 助手**运行在灵犀引擎内部**，对 `C:\Users\Administrator\lingxi-engine` 源码做了一手验证（非只读 README）
- 验证项：`tsc --noEmit`、`vitest run`、git 状态、安全中间件源码、打包脚本、OSS 卫生文件、CI 配置、品牌搜索

---

## 一、一句话结论

**代码工程素质远超个人项目平均水平，可以开源；但有 2 个 🔴 问题必须在开源当天之前修掉，否则第一批 star 里就会有人提"我咖啡厅邻居能在我电脑上跑命令"的 issue。**

| 维度 | 评分 | 依据 |
|---|---|---|
| 测试与类型 | 9/10 | 662 用例 / 50 文件 / 6.0s 全过，tsc 零错误（实测） |
| 安全实现 | 7/10 | 中间件代码质量高，但默认值组合成攻击链 |
| 开源卫生 | 8/10 | LICENSE/CONTRIBUTING/COC/CHANGELOG/SECURITY/CI/模板全齐 |
| 文档一致性 | 5/10 | README 多处硬编码数字已漂移 |
| 品牌可发现性 | 3/10 | "灵犀"被 WPS/网易/高途占满，搜索引擎搜不到你 |
| 安装体验 | 8/10 | `git clone → npm install → npm start` 三步，清晰 |

---

## 二、做得好的（有证据，不是客套）

1. **测试套件是真的，不是摆设**
   - 实测 `vitest run`：**50 文件 / 662 用例 / 6.01s 全过**
   - `tsc --noEmit` 零错误
   - CI（`.github/workflows/ci.yml`）真实执行 `tsc` + `vitest` + 覆盖率棘轮（只升不降）

2. **`.env` 泄漏防线有三层**（`scripts/pack-release.ps1`）
   - L50-53：递归扫描 `.env*` 并排除
   - L267-275：打包后 grep tar 列表，发现 `.env` 直接 `throw`
   - L208-212：体积门禁，防止手敲 `tar` 漏掉排除规则

3. **`isTrustedLocalSource()` 实现质量高**（`src/middleware/jwt-auth.ts`）
   - 未知 `TRUSTED_LOCAL_MODE` 值 → fail-closed（L68）
   - `req.socket.remoteAddress` 为空 → fail-closed
   - XFF 取**链尾**而非链首，防 `X-Forwarded-For: 127.0.0.1` 伪造
   - `::ffff:` IPv4-mapped 归一化、`[::1]:port` 方括号处理
   - 公网拒绝日志限频 60s，防日志洪水

4. **OSS 卫生文件齐全**：`LICENSE`(MIT)、`CONTRIBUTING.md`、`CODE_OF_CONDUCT.md`、`CHANGELOG.md`、`SECURITY.md`、`.github/workflows/{ci,deploy,docker}.yml`、Issue/PR 模板

5. **事故复盘诚实**（`SECURITY-3456-EXPOSURE-20260926.md`）：下载线上包逐字节扫 `nvapi-*`，结论有证据链，不甩锅

6. **吃自己的狗粮**：本 AI 助手此刻就跑在灵犀引擎上，这是最有说服力的 dogfooding

---

## 三、问题清单（按严重度）

### 🔴 P0 — 开源前必须修

#### P0-1：默认配置组合成完整攻击链
```
TRUSTED_LOCAL_MODE=all (默认, jwt-auth.ts:45)   → 同一 Wi-Fi 任何设备免登录拿 admin
SANDBOX_ENABLED 未设 (默认关, builtin.ts:38-40) → shell_exec 在宿主机执行
────────────────────────────────────────────────
= 咖啡厅邻居 → admin 身份 → 在你电脑上跑任意命令
```
- `builtin.ts:61` 自己都打了 warn："will run ON THE HOST (degraded mode)"，但 warn 不拦人
- `.env.example` 里**没有** `TRUSTED_LOCAL_MODE` 这一行，用户不知道有这个旋钮
- **修法**（三选一，推荐 A）：
  - A. 默认改 `loopback`，并在 `.env.example` 加注释说明；启动时若 `mode=all && !sandbox` 打红色警告
  - B. 保持 `all`，但 `npm start` 首次启动打印 5 秒倒计时警告
  - C. `install.sh` / `install.ps1` 默认写入 `TRUSTED_LOCAL_MODE=loopback`
- 兼容性：`auth-trust.test.ts` 已有三模式测试，改默认值只需改一处 + 更新断言

#### P0-2：8 个文件改了没提交，包括两个 P0 安全补丁
```
 M src/tools/builtin.ts      ← 昨天审计修的 P0
 M src/storage/db.ts         ← 昨天审计修的 P0
 M src/ai/hub.ts
 M src/core/compaction.ts
 M src/middleware/rate-limit.ts
 M src/routes/auth-main.ts
 M src/tools/executor.ts
 M index.ts
```
- 安全补丁只存在于工作区，一次误操作 `git checkout .` 就全没了
- **修法**：现在就 `git add -A && git commit -m "fix(security): ..."`，不需要等

### 🟠 P1 — 开源前强烈建议

#### P1-1：品牌名撞车严重
- 搜索"灵犀引擎"结果：WPS 灵犀（金山）、网易灵犀、高途灵犀、灵析公益
- "灵犀"在中文互联网已被大厂占满，开源后 GitHub/Google 几乎搜不到你
- **建议**：保留"灵犀"做中文名，但给项目起一个独特的英文标识（如 `lingxi-engine` → 考虑加副标题 "Self-hosted AI Agent Runtime"），README 首行加一句"不是 WPS/网易那个灵犀"

#### P1-2：README 硬编码数字多处漂移
| 位置 | README 写的 | 实际 |
|---|---|---|
| L82 | `index.ts (4468 行)` | 4194 行 |
| `ci.yml:55` 注释 | `649 tests` | 662 |
| `check-docs.mts` | 只校验工具数/通道数/沙箱默认/循环轮数 | **不校验行数** |
- **修法**：要么删掉 README 里的行数（它永远会漂），要么把行数加进 `check-docs.mts`

#### P1-3：`src/.env` 放在源码目录
- 含 `JWT_SECRET` / `ADMIN_TOKEN` / `PLATFORM_ADMIN_TOKEN` / `MESH_TOKEN` 真实凭据
- 未进 git（已确认），`pack-release.ps1` 也能拦住
- 但任何"直接拷 `src/` 目录"的操作（备份、同事拷贝、IDE 同步）都会带走它
- **修法**：移到项目根目录，`.gitignore` 已有 `.env` 规则

#### P1-4：LICENSE 年份过期
- `Copyright (c) 2024 LingXi Engine` → 现在是 2026
- **修法**：改成 `2024-2026`

### 🟡 P2 — 锦上添花

- **P2-1** `.gitignore` 有 4 行 shell 手滑痕迹：L373 `/$null`、L375 `/ERR`、L389 `/*.json;`、L416 `/600`。无害但开源后会被眼尖的 PR 指出
- **P2-2** 缺 `.nvmrc`（Node 版本锁定）和 `.editorconfig`（跨编辑器格式统一）
- **P2-3** `README.md` 4468 行的 README 本身太长，建议拆成 `docs/` 目录，README 只留 Quick Start + 架构图 + 链接

---

## 四、开源当天前的 Checklist（按顺序）

```
[ ] 1. git add -A && git commit        ← 5 分钟，先保住安全补丁
[ ] 2. 改 TRUSTED_LOCAL_MODE 默认值     ← 30 分钟，含改测试断言
[ ] 3. .env.example 加 TRUSTED_LOCAL_MODE / SANDBOX_ENABLED 说明
[ ] 4. src/.env → 项目根目录
[ ] 5. LICENSE 年份 2024-2026
[ ] 6. README 删行数 / 加英文副标题 / 首行声明非 WPS 灵犀
[ ] 7. 清理 .gitignore 4 行垃圾
[ ] 8. 加 .nvmrc（写当前 node -v）
[ ] 9. 跑一遍 npx vitest run && npx tsc --noEmit 确认绿
[ ] 10. git tag v2.x.x && git push --tags
```

---

## 五、给开源后第一个月的建议

1. **README 加 GIF**：30 秒录屏展示"发一条消息 → AI 调工具 → 出结果"，比 4000 行文字转化率高 10 倍
2. **加 `good first issue` 标签**：从 P2 清单里挑 3 个打上，吸引贡献者
3. **Docker Hub 自动发布**：`docker.yml` 已有，确认它会在 tag 时推镜像
4. **SECURITY.md 确认有联系方式**：开源后漏洞报告要有私聊渠道，不要走公开 issue

---

*报告由 AI 助手生成，所有数字均为实测，可复现命令：`npx tsc --noEmit && npx vitest run`*
