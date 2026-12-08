# 2026 顶级 AI Agent 产品调研（用于与「灵犀引擎」差距对比）

> 数据采集说明：本轮仅获得 4 次检索结果，多数条目只能核实到定位/特性层面，**版本号与 star 数大量缺失**。凡未在搜索结果中出现的数字一律标注「未查到」，不做推断填充。检索时间线参考：文档页显示「2 天前更新」，社区文章最新到 2026-11-16，可判定当前窗口约为 2026 年 11 月下旬。

## 1. OpenClaw（开源 agent 网关）
| 项 | 内容 |
|---|---|
| 最新版本 | 未查到（官网/文档未在结果摘要中给出版本号） |
| GitHub star | 未查到 |
| 3 个突出能力 | ① 自托管网关：把 Discord / Google Chat / WhatsApp / Telegram 等聊天应用作为「频道插件」接入，同一 agent 多端可用；② 技能（Skills）+ 插件开发体系（docs 有「构建插件」章节）；③ 自动化/触发器（docs 有「自动化」章节），并有官方插件市场入口 |
| 2026 下半年关键变化 | 治理结构调整为**独立基金会**（OpenClaw Foundation, 501(c)(3)），明确**无付费版、无托管服务、无 token 代币**；由 Peter Steinberger 发起；文档持续更新（Zad 级活跃） |
| 来源 | https://openclaw.ai/ · https://docs.openclaw.ai/ · https://github.com/openclaw/openclaw · https://www.openclaw.org/ |

## 2. OpenHands（开源编码 agent）
| 项 | 内容 |
|---|---|
| 最新版本 | **Agent Canvas v1.40.0（2026 年 11 月发布）**（来源为 CSDN 技术博客，官方 release 页未核实） |
| GitHub star | 未查到 |
| 3 个突出能力 | ① **Agent Canvas**：把编码 agent 变成「自托管、常驻在线」的工程团队；② 多形态接入：Web GUI / 终端 TUI / CLI 三套界面；③ 部署灵活：OpenHands Cloud 托管版 + 自建 VPC 私有部署，MIT 许可 |
| 2026 下半年关键变化 | 重心从「单机编码助手」转向 **always-on 自主工程流水线（Agent Canvas）+ 可远程提示的大规模并行 agent**，商业版 Cloud 与开源自建双轨 |
| 来源 | https://github.com/OpenHands/OpenHands · https://www.openhands.dev/ · https://openhands.org.cn/ · https://blog.csdn.net/aidoudoulong/article/details/170850350 |

## 3. Hermes Agent（Nous Research）
| 项 | 内容 |
|---|---|
| 最新版本 | 未查到（首发时间：**2026 年 2 月**） |
| GitHub star / 规模 | 未查到（官方定位「免费、开源」） |
| 3 个突出能力 | ① **自创建技能**（agent 自行沉淀/生成技能）；② **持久记忆**（跨会话记忆为核心卖点）；③ **桌面端**：Mac / Windows 桌面应用，填入模型 API Key 即可用，不绑定 IDE |
| 2026 下半年关键变化 | 从「单一 API 的 chatbot 封装」定位明确切到**自主智能体**；桌面端为主要分发形态；出现中文本地化社区站（hermesagent.org.cn / hermes-agent.org） |
| 来源 | https://hermes-agent.nousresearch.com/ · https://hermes-agent.nousresearch.com/docs/zh-Hans · https://hermes-agent.org/zh/ |

## 4. Dify
| 项 | 内容 |
|---|---|
| 最新版本 | 未查到 |
| GitHub star | 未查到 |
| 3 个突出能力 | 未查到 2026 年可核实的更新材料（本轮检索未返回 Dify 结果） |
| 2026 下半年关键变化 | 未查到 |
| 来源 | 未查到 |

## 5. Manus（含 Agent 框架 Cascade）
| 项 | 内容 |
|---|---|
| 最新版本 / 定价 / Cascade 演进 | **均未查到**（本轮检索未返回 Manus 相关结果） |
| 来源 | 未查到 |

## 6. Coze 扣子 / Coze Hub
| 项 | 内容 |
|---|---|
| 2026 企业方案进展 | **未查到**（本轮检索未返回 Coze 相关结果） |
| 来源 | 未查到 |

## 7. 2026 新出现的其他开源 agent 项目
（Claude Agent SDK、OpenAI Agents SDK、LangGraph、CrewAI 的版本与 star）**均未查到**（检索配额受限，未取得结果）。

## 可核实的横向对比小结（仅限 1–3 号）
- OpenClaw 与 Hermes Agent 在**自创建技能 + 持久记忆**上高度同构，差异在分发入口：OpenClaw 走「聊天软件频道 + 自托管网关」，Hermes 走「桌面客户端」。
- OpenHands 是唯一把重心放在**常驻自主工程流水线（Agent Canvas）**而非对话入口的产品。
- 三者共同点：开源、可自带模型 Key、强调「不是 IDE 补全而是自主 agent」。

## 「2026 年顶级 Agent 共性能力清单」（≤200 字）
2026 年顶级 agent 的共同底座已收敛为：①持久记忆（跨会话、可写入可检索）；②自创建/自沉淀技能（skill 库自我扩展）；③多 agent 编排与并行子任务；④常驻在线与触发器/定时任务；⑤沙箱执行（代码、文件、浏览器）；⑥完整 MCP 与插件/频道生态；⑦可观测性（轨迹 tracing、成本与 token 计量）；⑧流式输出与多端接入（Web/桌面/IM）；⑨自带模型 Key、模型无关；⑩人在环审批与权限边界。差异点主要在分发形态与商业治理（基金会 vs 商业云）。

---
### ⚠️ 信息置信度
- 高：OpenClaw 基金化治理与「无付费版」、OpenHands Agent Canvas 存在与 MIT 许可、Hermes Agent 2026-02 发布及记忆/技能/桌面端定位。
- 低/待补：所有**版本号与 star 数**、Dify / Manus / Coze / SDK 生态的全部字段。建议下一轮针对这四个对象单独检索补齐。
