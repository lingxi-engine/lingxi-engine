/**
 * scripts/entry-points.mjs
 *
 * 生产入口的单一真源。api-contract-scan（契约扫描）和 audit-unreachable-modules
 * （import 图审计）都从这里读，避免两个守卫各维护一份入口清单、互相打架。
 *
 * 什么算「生产入口」：能被单独启动、独立于 index.ts 主进程加载的文件。
 * 新增一个独立部署入口（如新的 daemon / CLI / 边缘节点）时必须在这里登记，
 * 否则它及其整棵依赖子树会被 import 图审计误判为「不可达」。
 *
 * 注意：scripts/ 下 import 了 src/ 的脚本（CI / 发布 / 运维）由 audit 脚本
 * 自行扫描识别，不需要在这里登记。
 */
export const ENTRY_POINTS = [
  'index.ts',              // 主进程（HTTP API + WebSocket）
  'src/cli/chat.ts',       // 命令行聊天客户端
  'src/mobile/index.ts',   // 移动端 / 本地推理节点
  'src/mesh-platform.ts',  // mesh 组网节点
  'src/platform-server.ts', // 平台侧服务
];
