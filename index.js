import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { installScreenGuard } = require('./src/screen-guard.cjs');

export const inject = ['tools'];

/**
 * Host-only bundle 入口。
 * 具体动作（状态/配置/解锁/隐私屏等）由 screen-guard.cjs 注册到 tools 服务。
 * 这是从 PR #119 参考代码拷来的候选实现，尚未真机验证。
 */
export function apply(ctx) {
  installScreenGuard(ctx);
}
