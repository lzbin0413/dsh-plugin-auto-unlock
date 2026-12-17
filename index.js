import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { installScreenGuard } = require('./src/screen-guard.cjs');

export const inject = ['tools'];

/**
 * Host-only bundle 入口。
 * screen-guard.cjs 注册 dsh_screen_guard 工具、agent/status 回锁和 tools/pre-execute 自动解锁钩子。
 * config.autoUnlockOnCua 默认 true：cua_run_code 即将运行时，锁屏就自动先开隐私屏再解锁。
 */
export function apply(ctx, config = {}) {
  installScreenGuard(ctx, { autoUnlockOnCua: config?.autoUnlockOnCua !== false });
}
