/**
 * 浏览器自动化工具 - Browser Automation
 * 基于 Puppeteer (Chromium headless)
 *
 * 能力：
 *   - 打开网页 / 导航
 *   - 截图 / 获取 HTML
 *   - 点击 / 输入 / 表单填写
 *   - 等待元素 / 提取文本
 *   - 执行自定义 JS
 *   - P1: browser_open 返回可交互元素编号清单 (index/role/name/bbox/selector)，支持 index:N 点击
 *   - P2/P4: CDP 连接已有 Chrome（复用登录态、Cookie、扩展）
 *   - P3/P5: 视觉定位 browser_visual_click（截图 + 多模态模型 -> 坐标/选择器 -> 点击）
 *   - 安全: 复用统一 SSRF 防护 (src/tools/builtin.ts isSsrfSafeUrl)
 */

import type { ToolDefinition } from "../tools/types.js";
import { isSsrfSafeUrl } from "./builtin.js"; // 统一 SSRF 防护
import { callVisionModel } from "./model-caller.js"; // 视觉定位模型调用

// ── 工具定义 ──

const TOOL_BROWSER_OPEN: ToolDefinition = {
  name: "browser_open",
  description: "Open a URL in a headless browser. Returns the page title, a snapshot of visible text, and a numbered list of interactive elements (index/role/name/bbox/selector). Use for web scraping, testing, or research. Supports CDP connection to existing Chrome via cdpEndpoint parameter.",
  parameters: {
    type: "object",
    properties: {
      url: {
        type: "string",
        description: "URL to open, e.g. https://example.com",
      },
      waitMs: {
        type: "number",
        description: "Time to wait for page load in ms, default 3000",
        default: 3000,
      },
      cdpEndpoint: {
        type: "string",
        description: "Optional CDP endpoint to connect to existing Chrome (e.g. http://localhost:9222). If provided, reuses that browser's session (cookies, login state, extensions).",
      },
      newTab: {
        type: "boolean",
        description: "When using CDP, open a new tab instead of using the first available tab. Default: true",
        default: true,
      },
    },
    required: ["url"],
  },
};

const TOOL_BROWSER_CONNECT: ToolDefinition = {
  name: "browser_connect",
  description: "Connect to an existing Chrome instance via CDP (Chrome DevTools Protocol). Use this to reuse your logged-in browser session with all cookies, extensions, and login state intact. Start Chrome with: chrome.exe --remote-debugging-port=9222",
  parameters: {
    type: "object",
    properties: {
      cdpEndpoint: {
        type: "string",
        description: "CDP WebSocket or HTTP endpoint, e.g. http://localhost:9222 or ws://localhost:9222/devtools/browser/xxx",
      },
      targetTab: {
        type: "string",
        description: "Optional: 'new' for new tab, 'first' for first tab. Default: 'new'",
        enum: ["new", "first"],
        default: "new",
      },
    },
    required: ["cdpEndpoint"],
  },
};

const TOOL_BROWSER_CLICK: ToolDefinition = {
  name: "browser_click",
  description: "Click an element on the current browser page by CSS selector or element index (from browser_open). Use 'index:N' to click by the numbered element list returned by browser_open. Use after browser_open or browser_connect.",
  parameters: {
    type: "object",
    properties: {
      selector: {
        type: "string",
        description: "CSS selector of the element to click, e.g. 'button.submit' or '#login-btn'. Or use 'index:N' to click by element index from browser_open.",
      },
    },
    required: ["selector"],
  },
};

const TOOL_BROWSER_TYPE: ToolDefinition = {
  name: "browser_type",
  description: "Type text into an input field on the current browser page. Use after browser_open or browser_connect.",
  parameters: {
    type: "object",
    properties: {
      selector: {
        type: "string",
        description: "CSS selector of the input field, e.g. 'input[name=\"q\"]' or '#search-box'",
      },
      text: {
        type: "string",
        description: "Text to type into the field",
      },
      submit: {
        type: "boolean",
        description: "Press Enter after typing (useful for search forms), default false",
        default: false,
      },
    },
    required: ["selector", "text"],
  },
};

const TOOL_BROWSER_SCREENSHOT: ToolDefinition = {
  name: "browser_screenshot",
  description: "Take a screenshot of the current browser page. Returns the file path of the saved image.",
  parameters: {
    type: "object",
    properties: {
      selector: {
        type: "string",
        description: "Optional CSS selector to screenshot a specific element. If omitted, full page screenshot.",
      },
    },
    required: [],
  },
};

const TOOL_BROWSER_EXTRACT: ToolDefinition = {
  name: "browser_extract",
  description: "Extract text content from the current browser page by CSS selector. Returns the text content of matching elements.",
  parameters: {
    type: "object",
    properties: {
      selector: {
        type: "string",
        description: "CSS selector to extract text from, e.g. 'article' or '.content p'",
      },
      attribute: {
        type: "string",
        description: "Optional attribute to extract instead of text, e.g. 'href' or 'src'",
      },
    },
    required: ["selector"],
  },
};

const TOOL_BROWSER_EXEC: ToolDefinition = {
  name: "browser_exec",
  description: "Execute JavaScript code in the current browser page context. Use for custom extraction or interaction. Returns the result value.",
  parameters: {
    type: "object",
    properties: {
      code: {
        type: "string",
        description: "JavaScript code to execute in the page context. Use `return` to return a value.",
      },
    },
    required: ["code"],
  },
};

const TOOL_BROWSER_DISCONNECT: ToolDefinition = {
  name: "browser_disconnect",
  description: "Disconnect from the current CDP session (if connected via browser_connect). Does not close the external Chrome.",
  parameters: {
    type: "object",
    properties: {},
    required: [],
  },
};

const TOOL_BROWSER_VISUAL_CLICK: ToolDefinition = {
  name: "browser_visual_click",
  description: "Click an element described in natural language. Takes a screenshot, sends to a multimodal model to locate the element, then clicks it. Use when CSS selectors are unreliable or for complex UIs (Canvas/Shadow DOM/dynamic rendering).",
  parameters: {
    type: "object",
    properties: {
      description: {
        type: "string",
        description: "Natural language description of what to click, e.g. 'the blue Submit button at bottom right', 'the login link in top nav', 'the first search result'",
      },
      model: {
        type: "string",
        description: "Multimodal model to use (optional, defaults to VISION_MODEL env or gpt-4o). Examples: 'gpt-4o', 'claude-3.5-sonnet', 'gemini-1.5-pro'",
      },
    },
    required: ["description"],
  },
};

// ── 浏览器管理器 ──

export class BrowserManager {
  private browser: any = null;
  private page: any = null;
  private puppeteer: any = null;
  private currentUrl: string = '';
  private screenshotsDir: string = '';
  private screenshotCount = 0;
  private _initPromise: Promise<boolean> | null = null;
  private _isCdpConnected = false;
  private _cdpEndpoint: string = '';
  // P1: 缓存上次打开页面的 elements，支持 index 点击
  private lastElements: Array<{ index: number; selector: string }> = [];

  async init(screenshotsDir?: string): Promise<boolean> {
    this.screenshotsDir = screenshotsDir || '';
    // 懒加载：启动时只检查 puppeteer 是否安装，不启动浏览器
    try {
      this.puppeteer = await import('puppeteer');
      console.log('[Browser] Puppeteer 已安装（按需启动）');
      return true;
    } catch (err: any) {
      console.log('[Browser] Puppeteer 不可用:', err.message);
      console.log('[Browser] 请运行: npm install puppeteer');
      this.puppeteer = null;
      return false;
    }
  }

  /** 按需启动浏览器（带并发保护） */
  private async ensureBrowser(): Promise<boolean> {
    if (this.browser && this.page) return true;
    if (!this.puppeteer) return false;
    if (this._initPromise) return this._initPromise;
    this._initPromise = this._launchBrowser();
    try {
      return await this._initPromise;
    } finally {
      this._initPromise = null;
    }
  }

  private async _launchBrowser(): Promise<boolean> {
    try {
      this.browser = await this.puppeteer.launch({
        headless: 'new',
        args: [
          '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
          '--disable-gpu', '--disable-software-rasterizer', '--disable-features=TranslateUI',
          '--no-first-run', '--no-default-browser-check',
          '--disable-extensions', '--disable-sync',
          '--window-size=1280,800', '--window-position=-32000,-32000',
        ],
      });
      this.page = await this.browser.newPage();
      await this.page.setViewport({ width: 1280, height: 800 });
      console.log('[Browser] Puppeteer 浏览器已按需启动');
      return true;
    } catch (err: any) {
      console.error('[Browser] 启动失败:', err.message);
      return false;
    }
  }

  /** 连接到现有 Chrome (CDP) */
  async connectCdp(cdpEndpoint: string, targetTab: 'new' | 'first' = 'new'): Promise<any> {
    if (!this.puppeteer) {
      return { error: 'Puppeteer 未安装，请运行: npm install puppeteer' };
    }
    if (this.browser && this._isCdpConnected) {
      // 同一端点重复连接视为幂等成功（避免 browser_open 二次导航被拒）
      if (this._cdpEndpoint === cdpEndpoint) {
        return { ok: true, cdpEndpoint, targetTab, note: '已连接到该 CDP 会话（复用）' };
      }
      return { error: '已连接到其他 CDP 会话，请先调用 browser_disconnect' };
    }

    try {
      // 规范化端点：支持 http://localhost:9222 或 ws://... 格式
      let connectUrl = cdpEndpoint;
      let createdTabId = '';
      if (cdpEndpoint.startsWith('http://') || cdpEndpoint.startsWith('https://')) {
        // 获取可用的 target
        const targetsUrl = `${cdpEndpoint.replace(/\/$/, '')}/json/list`;
        const res = await fetch(targetsUrl);
        const targets = await res.json() as any[];
        const pages = targets.filter(t => t.type === 'page' && t.webSocketDebuggerUrl);

        if (targetTab === 'first') {
          if (pages.length === 0) {
            return { error: '未找到可用的页面 target，请确保 Chrome 已打开至少一个标签页' };
          }
          connectUrl = pages[0].webSocketDebuggerUrl;
        } else {
          // 创建新标签页（新版 Chrome 要求 PUT）
          const newTabUrl = `${cdpEndpoint.replace(/\/$/, '')}/json/new`;
          let newTabRes = await fetch(newTabUrl, { method: 'PUT' });
          if (!newTabRes.ok) newTabRes = await fetch(newTabUrl); // 旧版兼容 GET
          const newTab = await newTabRes.json() as any;
          if (!newTab || !newTab.webSocketDebuggerUrl) {
            return { error: '创建新标签页失败：' + JSON.stringify(newTab).slice(0, 200) };
          }
          createdTabId = newTab.id || '';
          connectUrl = newTab.webSocketDebuggerUrl;
        }
      }

      this.browser = await this.puppeteer.connect({
        browserWSEndpoint: connectUrl,
        defaultViewport: null, // 使用现有页面的视口
      });

      // 获取页面：新建标签时优先选中新建的 target
      const pages = await this.browser.pages();
      if (createdTabId && pages.length > 1) {
        // 新标签通常是最后一个；若连接的是页面级 WS，pages 可能只有 1 个（即新标签本身）
        this.page = pages[pages.length - 1];
      } else {
        this.page = pages[0] || await this.browser.newPage();
      }

      this._isCdpConnected = true;
      this._cdpEndpoint = cdpEndpoint;

      console.log(`[Browser] CDP 连接成功: ${cdpEndpoint} (target: ${targetTab})`);
      return { ok: true, cdpEndpoint, targetTab, pageCount: pages.length };
    } catch (err: any) {
      console.error('[Browser] CDP 连接失败:', err.message);
      return { error: `CDP 连接失败: ${err.message}`, cdpEndpoint };
    }
  }

  /** 断开 CDP 连接（不关闭外部 Chrome） */
  async disconnectCdp(): Promise<any> {
    if (!this._isCdpConnected || !this.browser) {
      return { ok: true, message: '未连接 CDP 会话' };
    }
    try {
      await this.browser.disconnect();
      this.browser = null;
      this.page = null;
      this._isCdpConnected = false;
      this._cdpEndpoint = '';
      this.lastElements = [];
      console.log('[Browser] CDP 会话已断开（外部 Chrome 保持运行）');
      return { ok: true, message: 'CDP 会话已断开，外部 Chrome 继续运行' };
    } catch (err: any) {
      return { error: `断开失败: ${err.message}` };
    }
  }

  isAvailable(): boolean {
    return !!this.browser && !!this.page;
  }

  isCdpConnected(): boolean {
    return this._isCdpConnected;
  }

  getCdpEndpoint(): string {
    return this._cdpEndpoint;
  }

  // ── 工具实现 ──

  async handleOpen(args: Record<string, any>): Promise<any> {
    // 如果提供了 cdpEndpoint，先尝试连接（同端点已连接则幂等复用）
    if (args.cdpEndpoint) {
      const connectResult = await this.connectCdp(args.cdpEndpoint, args.newTab === false ? 'first' : 'new');
      if (connectResult.error) return connectResult;
    } else if (!this.isAvailable()) {
      if (!await this.ensureBrowser()) return { error: '浏览器启动失败' };
    }

    const { url, waitMs = 3000 } = args;
    try {
      const parsed = new URL(url);
      if (!['http:', 'https:'].includes(parsed.protocol)) return { error: '仅支持 http/https 协议' };
      // 统一 SSRF 防护（完整 RFC1918/4193/3927/6598 + 云元数据；ALLOWED_INTERNAL_HOSTS 可放行）
      if (!isSsrfSafeUrl(url)) return { error: '不允许访问内网/私有/元数据地址。如需访问本地服务，请设置 ALLOWED_INTERNAL_HOSTS 环境变量' };
    } catch { return { error: '无效 URL' }; }
    try {
      await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
      await new Promise(r => setTimeout(r, waitMs));
      this.currentUrl = url;
      const title = await this.page.title();
      const text = await this.page.evaluate(() => {
        return document.body?.innerText?.slice(0, 3000) || '';
      });
      // P1: 提取可交互元素编号清单
      const elements = await this.page.evaluate(() => {
        const results: Array<{ index: number; role: string; name: string; tag: string; bbox: { x: number; y: number; width: number; height: number }; selector: string }> = [];
        const candidates = Array.from(document.querySelectorAll('a,button,input,select,textarea,[role="button"],[role="link"],[role="checkbox"],[role="tab"],[role="menuitem"],[onclick]'));
        let index = 0;
        for (const node of candidates) {
          const el = node as HTMLElement;
          const rect = el.getBoundingClientRect();
          if (rect.width < 10 || rect.height < 10 || rect.top < 0 || rect.left < 0) continue;
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') continue;
          const role = el.getAttribute('role') || el.tagName.toLowerCase();
          const name = el.getAttribute('aria-label') || el.getAttribute('name') || el.getAttribute('placeholder') || (el.textContent || '').trim().slice(0, 50) || '';
          // 生成唯一选择器
          let selector = '';
          if (el.id) selector = '#' + el.id;
          else if (el.getAttribute('name')) selector = el.tagName.toLowerCase() + '[name="' + el.getAttribute('name') + '"]';
          else {
            const path: string[] = [];
            for (let current: HTMLElement | null = el; current && current !== document.body; current = current.parentElement) {
              let seg = current.tagName.toLowerCase();
              if (current.id) { seg += '#' + current.id; path.unshift(seg); break; }
              const parent: HTMLElement | null = current.parentElement;
              if (parent) {
                const siblings = Array.from(parent.children).filter((c: Element) => c.tagName === current!.tagName);
                if (siblings.length > 1) seg += ':nth-of-type(' + (siblings.indexOf(current) + 1) + ')';
              }
              path.unshift(seg);
            }
            selector = path.join(' > ');
          }
          results.push({ index: index++, role, name, tag: el.tagName.toLowerCase(), bbox: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, selector });
          if (index >= 50) break; // 限制数量
        }
        return results;
      });
      this.cacheElements(elements);
      return { url, title, text: text.slice(0, 2000), elements, ok: true, cdpConnected: this._isCdpConnected };
    } catch (err: any) {
      return { error: `打开失败: ${err.message}`, url };
    }
  }

  async handleConnect(args: Record<string, any>): Promise<any> {
    const { cdpEndpoint, targetTab = 'new' } = args;
    return this.connectCdp(cdpEndpoint, targetTab);
  }

  async handleDisconnect(_args: Record<string, any>): Promise<any> {
    return this.disconnectCdp();
  }

  async handleClick(args: Record<string, any>): Promise<any> {
    if (!this.isAvailable()) return { error: '浏览器未初始化，请先调用 browser_open 或 browser_connect' };
    const { selector } = args;
    // P1: 兼容 "index:N" 字符串格式
    if (typeof selector === 'string' && /^index:\d+$/.test(selector)) {
      const index = parseInt(selector.split(':')[1], 10);
      return this.handleClickByIndex({ index });
    }
    try {
      await this.page.waitForSelector(selector, { timeout: 5000 });
      await this.page.click(selector);
      await new Promise(r => setTimeout(r, 1000));
      return { selector, clicked: true, ok: true };
    } catch (err: any) {
      return { error: `点击失败: ${err.message}`, selector };
    }
  }

  async handleClickByIndex(args: Record<string, any>): Promise<any> {
    if (!this.isAvailable()) return { error: '浏览器未初始化' };
    const { index } = args;
    if (typeof index !== 'number' || !Number.isInteger(index)) return { error: 'index 必须是整数' };
    const entry = this.lastElements.find(e => e.index === index);
    if (!entry) return { error: `未找到 index=${index} 的元素，请先调用 browser_open` };
    return this.handleClick({ selector: entry.selector });
  }

  async handleType(args: Record<string, any>): Promise<any> {
    if (!this.isAvailable()) return { error: '浏览器未初始化' };
    const { selector, text, submit = false } = args;
    try {
      await this.page.waitForSelector(selector, { timeout: 5000 });
      await this.page.type(selector, text);
      if (submit) {
        await this.page.keyboard.press('Enter');
        await new Promise(r => setTimeout(r, 2000));
      }
      return { selector, typed: text, submitted: submit, ok: true };
    } catch (err: any) {
      return { error: `输入失败: ${err.message}`, selector };
    }
  }

  async handleScreenshot(args: Record<string, any>): Promise<any> {
    if (!this.isAvailable()) return { error: '浏览器未初始化' };
    const { selector } = args;
    try {
      let target = this.page;
      if (selector) {
        const element = await this.page.$(selector);
        if (!element) return { error: `元素未找到: ${selector}` };
        target = element;
      }
      const filename = `screenshot-${Date.now()}-${++this.screenshotCount}.png`;
      const savePath = this.screenshotsDir ? `${this.screenshotsDir}/${filename}` : filename;
      await target.screenshot({ path: savePath });
      return { path: savePath, filename, ok: true };
    } catch (err: any) {
      return { error: `截图失败: ${err.message}` };
    }
  }

  async handleExtract(args: Record<string, any>): Promise<any> {
    if (!this.isAvailable()) return { error: '浏览器未初始化' };
    const { selector, attribute } = args;
    try {
      const elements = await this.page.$$(selector);
      const results: string[] = [];
      for (const el of elements.slice(0, 20)) {
        if (attribute) {
          const val = await el.evaluate((e: any, a: string) => e.getAttribute(a), attribute);
          if (val) results.push(val);
        } else {
          const text = await el.evaluate((e: any) => e.textContent || e.innerText);
          if (text) results.push(text.trim());
        }
      }
      return { selector, attribute: attribute || 'text', count: results.length, results: results.slice(0, 10) };
    } catch (err: any) {
      return { error: `提取失败: ${err.message}`, selector };
    }
  }

  async handleExec(args: Record<string, any>): Promise<any> {
    if (!this.isAvailable()) return { error: '浏览器未初始化' };
    const { code } = args;
    try {
      const result = await this.page.evaluate(code);
      return { result: typeof result === 'object' ? JSON.stringify(result, null, 2) : String(result), ok: true };
    } catch (err: any) {
      return { error: `执行失败: ${err.message}` };
    }
  }

  /**
   * P3/P5 视觉定位点击：自然语言描述 -> 截图 -> 多模态模型 -> 坐标/选择器 -> 点击
   */
  async handleVisualClick(args: Record<string, any>): Promise<any> {
    if (!this.isAvailable()) return { error: '浏览器未初始化，请先调用 browser_open 或 browser_connect' };
    const { description, model } = args;
    if (!description || typeof description !== 'string') {
      return { error: 'description 必须是非空字符串' };
    }
    try {
      // 1. 截图（视口内，坐标与点击一致）
      const screenshotBase64 = await this.page.screenshot({ encoding: 'base64', fullPage: false });

      // 2. 调用多模态模型定位
      const visionResult = await callVisionModel(String(screenshotBase64), description, model);
      if (!visionResult.ok) {
        return { error: `视觉定位失败: ${visionResult.error}`, description };
      }

      // 3. 执行点击：优先选择器，回退坐标
      if (visionResult.selector) {
        const r = await this.handleClick({ selector: visionResult.selector });
        return { ...r, description, via: 'selector' };
      } else if (typeof visionResult.x === 'number' && typeof visionResult.y === 'number') {
        await this.page.mouse.click(visionResult.x, visionResult.y);
        await new Promise(r => setTimeout(r, 500));
        return { x: visionResult.x, y: visionResult.y, clicked: true, ok: true, description, via: 'coordinates' };
      }
      return { error: '视觉模型未返回有效坐标或选择器', description };
    } catch (err: any) {
      return { error: `视觉点击异常: ${err.message}`, description };
    }
  }

  // P1: 缓存 elements 供 index 点击
  private cacheElements(elements: Array<{ index: number; selector: string }>) {
    this.lastElements = elements.map(e => ({ index: e.index, selector: e.selector }));
  }

  // ── 导出 ──

  /** 获取所有浏览器工具定义 */
  static getToolDefinitions(): ToolDefinition[] {
    return [
      TOOL_BROWSER_OPEN,
      TOOL_BROWSER_CONNECT,
      TOOL_BROWSER_DISCONNECT,
      TOOL_BROWSER_CLICK,
      TOOL_BROWSER_TYPE,
      TOOL_BROWSER_SCREENSHOT,
      TOOL_BROWSER_EXTRACT,
      TOOL_BROWSER_EXEC,
      TOOL_BROWSER_VISUAL_CLICK,
    ];
  }

  /** 获取工具名 -> handler 映射 */
  getHandlers(): Record<string, (args: Record<string, any>) => Promise<any>> {
    return {
      'browser_open': (args) => this.handleOpen(args),
      'browser_connect': (args) => this.handleConnect(args),
      'browser_disconnect': (args) => this.handleDisconnect(args),
      'browser_click': (args) => this.handleClick(args),
      'browser_type': (args) => this.handleType(args),
      'browser_screenshot': (args) => this.handleScreenshot(args),
      'browser_extract': (args) => this.handleExtract(args),
      'browser_exec': (args) => this.handleExec(args),
      'browser_visual_click': (args) => this.handleVisualClick(args),
    };
  }

  /** 关闭浏览器（仅在非 CDP 模式下真正关闭） */
  async close(): Promise<void> {
    if (this.browser) {
      if (this._isCdpConnected) {
        await this.browser.disconnect();
        console.log('[Browser] CDP 会话已断开（外部 Chrome 保持运行）');
      } else {
        await this.browser.close();
        console.log('[Browser] 已关闭');
      }
      this.browser = null;
      this.page = null;
      this._isCdpConnected = false;
      this._cdpEndpoint = '';
      this.lastElements = [];
    }
  }
}
