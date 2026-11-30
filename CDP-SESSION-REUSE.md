# CDP 会话复用指南 (P2 完成)

## 概述
**P2: CDP 接管已开 Chrome** 已实现。现在可以连接到用户已登录的 Chrome 实例，复用：
- ✅ 所有 Cookie / 登录态
- ✅ 浏览器扩展（密码管理器、广告拦截等）
- ✅ 浏览历史、自动填充
- ✅ 已通过的验证码/人机验证

## 核心能力

### 1. 两个新工具
| 工具 | 用途 |
|------|------|
| `browser_connect` | 显式连接到现有 Chrome (CDP endpoint) |
| `browser_disconnect` | 断开连接（不关闭外部 Chrome） |

### 2. `browser_open` 新增参数
```typescript
{
  url: "https://example.com",
  cdpEndpoint: "http://localhost:9222",  // 新增：CDP 端点
  newTab: true,                           // 新增：新标签页还是复用首个
  waitMs: 3000
}
```

## 使用流程

### 步骤 1：启动 Chrome（带远程调试）
```bash
# Windows
"C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 --user-data-dir="C:\temp\chrome-cdp"

# macOS
/Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome --remote-debugging-port=9222 --user-data-dir=/tmp/chrome-cdp

# Linux
google-chrome --remote-debugging-port=9222 --user-data-dir=/tmp/chrome-cdp
```
> **关键点**：`--user-data-dir` 指定独立配置目录，避免与主 Chrome 冲突

### 步骤 2：在对话中调用
```
用户: "帮我登录 GitHub 并创建一个 issue"
AI: 调用 browser_connect({ cdpEndpoint: "http://localhost:9222" })
    → 连接成功，复用你已登录的 GitHub 会话
    → 调用 browser_open({ url: "https://github.com/xxx/yyy/issues/new", cdpEndpoint: "http://localhost:9222" })
    → 直接打开新 Issue 页面，无需再次登录
```

### 步骤 3：完成后断开
```
AI: 调用 browser_disconnect({})
    → 断开 CDP，你的 Chrome 继续正常运行
```

## 完整工具集 (8 个)
| 工具 | 说明 |
|------|------|
| `browser_open` | 打开网页（支持 CDP） |
| `browser_connect` | 连接现有 Chrome |
| `browser_disconnect` | 断开 CDP |
| `browser_click` | 点击元素 |
| `browser_type` | 输入文本 |
| `browser_screenshot` | 截图 |
| `browser_extract` | 提取文本 |
| `browser_exec` | 执行 JS |

## 架构对比

| 特性 | 无头模式 (默认) | CDP 模式 (P2 新增) |
|------|----------------|-------------------|
| 启动方式 | `puppeteer.launch()` | `puppeteer.connect()` |
| 登录态 | ❌ 全新干净会话 | ✅ 复用用户完整会话 |
| Cookie/扩展 | ❌ 无 | ✅ 全部可用 |
| 反爬/验证码 | ❌ 易被拦截 | ✅ 用户已通过验证 |
| 可见窗口 | ❌ 无头 | ✅ 用户可见/可干预 |
| 多标签 | ❌ 单页 | ✅ 支持新建/切换 |
| 资源占用 | 低 | 共享用户 Chrome 进程 |

## 安全提示
- CDP 端口 `9222` **仅绑定 localhost**，不暴露公网
- 断开连接时调用 `browser_disconnect()`，**不关闭**外部 Chrome
- `--user-data-dir` 建议用独立目录，避免污染主配置

## 故障排查

| 现象 | 原因 | 解决 |
|------|------|------|
| `connect ECONNREFUSED` | Chrome 未启动或端口错 | 检查 `http://localhost:9222/json/list` 是否返回 JSON |
| `No available targets` | Chrome 无打开标签页 | 先在 Chrome 手动打开一个标签 |
| `Protocol error` | Puppeteer 版本与 Chrome 不匹配 | 更新 Puppeteer: `npm install puppeteer@latest` |
| 连接后页面空白 | 目标页面已关闭 | 指定 `targetTab: "new"` 创建新标签 |

## 代码位置
- 核心实现: `src/tools/browser.ts` (BrowserManager 类)
- 新增方法: `connectCdp()`, `disconnectCdp()`
- 新增工具: `browser_connect`, `browser_disconnect`
- 测试脚本: `test-cdp.mjs`

## 下一步 (P3-P4)
| 优先级 | 任务 | 价值 |
|--------|------|------|
| **P3** | 视觉定位：截图 → 多模态模型给坐标/选择器 | 处理 Canvas/Shadow DOM/动态渲染 |
| **P4** | 任务级编排 Skill (规划→分步→重试→汇总) | 从「原子工具」进化成「任务级 Agent」 |

---

**P2 完成** ✅ — 灵犀现在可以像 Claude for Chrome 一样，直接操作你已登录的真实浏览器。