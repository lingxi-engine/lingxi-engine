# 灵犀引擎 Kimi K3.1 Pro 400 温度错误 — 根因与修复记录

日期：2026-12-02
处理人：AI 助手（在真机 C:\Users\Administrator\lingxi-engine 上直接定位并修补）

---

## 一、根因（已实测复现，非猜测）

**报错：** `400 invalid temperature: only 1 is allowed for this model`

**实测数据（直连 api.moonshot.cn，用户真实 Key）：**

| 请求 | 结果 |
|------|------|
| `kimi-k3.1-pro` + `temperature=0.7` | ❌ HTTP 400 |
| `kimi-k3.1-pro` + `temperature=1` | ✅ HTTP 200 |
| `kimi-k3.1-pro` + 不传 temperature | ✅ HTTP 200 |
| `kimi-k2.6` + `temperature=0.7` | ❌ HTTP 400 |
| `kimi-k2.6` + `temperature=1` | ✅ HTTP 200 |

结论：**Moonshot 平台的推理模型只接受 temperature=1**，传其它值一律 400。

**引擎侧问题：** 代码里到处硬编码 `temperature: 0.7 / 0.3 / 0.1`，且没有对 Moonshot 模型做特判：

- `index.ts` 主聊天流 3 处：`temperature: 0.7`（原 2106 / 2127 / 2143 附近）
- `src/ai/hub.ts` 2 处：`temperature: request.temperature ?? 0.7`
- `src/core/*` 多处（compaction 0.3 / critic 0.1 / router 0.7 等）

所以**无论你在界面或配置里怎么设，请求里带的永远是 0.7 → 必 400**。这不是 Key 问题，也不是模型名问题。

**你的 provider 配置本身是对的：**

```
data/providers.json → id: moonshot-1796214713953
  type: moonshot | baseUrl: https://api.moonshot.cn/v1
  apiKey: sk-ms-8mF...（有效，实测 200）
  models: ["kimi-k3.1-pro"] | enabled: true
.env → TOOL_MODEL=kimi-k3.1-pro, REPLY_MODEL=kimi-k3.1-pro
```

---

## 二、已做的修复

### 1. `index.ts`（主聊天流 3 处）
新增顶层函数：

```ts
// [tempfix 20261202] Kimi/Moonshot reasoning models accept ONLY temperature=1;
// sending 0.7 returns 400 "invalid temperature: only 1 is allowed for this model".
function kimiNeedsTemp1(model: any): boolean {
  const m = String(model || '').toLowerCase();
  return m.includes('kimi') || m.includes('moonshot');
}
```

并把 3 处 `temperature: 0.7` 改为：

```ts
temperature: (kimiNeedsTemp1(cr.resolvedModel) ? 1 : 0.7)
```

### 2. `src/ai/hub.ts`（总闸口，一处修全部）
在 `getClient` 归一路径上给 OpenAI 客户端套了一层包装，**所有经过 AI Hub 的调用（chat / 压缩 / critic / dreamer / router / 子代理）都会被统一纠正**：

```ts
function ensureKimiTempCompat(client: any): any {
  // 拦截 chat.completions.create，model 含 kimi/moonshot 时强制 temperature=1
}
```

接线位置：`normalizeResolved()` 内 —— `if (r!.client) r = { ...r!, client: ensureKimiTempCompat(r!.client) };`

---

## 三、验证

- `npx tsc --noEmit -p tsconfig.json` → **0 error（通过）**
- 已安排延迟 30 秒重启引擎（端口 3456），日志：`C:\workspace\engine-restart.log`

**重启后请发一句话测试**，应能正常返回，不再出现 400。

---

## 四、回滚

备份文件（同目录）：

```
index.ts.bak-tempfix-20261202-222549
src/ai/hub.ts.bak-tempfix-20261202-222549
```

回滚命令：

```powershell
cd C:\Users\Administrator\lingxi-engine
Copy-Item index.ts.bak-tempfix-20261202-222549 index.ts -Force
Copy-Item src\ai\hub.ts.bak-tempfix-20261202-222549 src\ai\hub.ts -Force
# 然后重启引擎
```

---

## 五、建议（长期）

1. **把 temperature 变成模型能力字段**：在 provider model 定义里加 `fixedParams: { temperature: 1 }`，由 Hub 统一注入，而不是散落硬编码 30+ 处。
2. **`.env` 里的 `# MOONSHOT_API_KEY=` 仍是注释状态**：目前 Key 只存在于 `data/providers.json`，一旦重置 providers 就会丢。建议补上环境变量做兜底。
3. **`models.json` 里没有 moonshot provider**（那是旧缓存，2026-11-01）。`kimi-k3.1-pro` 没进 `/api/models` 列表，前端下拉可能选不到——建议刷新模型索引。
4. **`src/ai/hub.ts:139` 的 moonshot 默认模型列表缺少 `kimi-k3.1-pro`**（只有 kimi-latest / k3 / kimi-k2.6 / k2.7-code 等），建议补上，否则靠 providers.json 才能用。
