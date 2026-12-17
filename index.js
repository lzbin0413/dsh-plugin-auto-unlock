import screenGuard from './src/screen-guard.cjs';

const { installScreenGuard } = screenGuard;

export const inject = ['tools'];

/**
 * Host-only bundle 入口。
 * screen-guard.cjs 注册 dsh_screen_guard 工具、agent/status 回锁和 tools/pre-execute 自动解锁钩子。
 * 静态 ESM import（不能 createRequire）：这样 DSH HMR 的 moduleGraph 才看得到这条依赖边，
 * 热重载时才能停掉旧插件、重新执行 index.js 拿到新实现。
 * config.autoUnlockOnCua 默认 true：cua_run_code 即将运行时，锁屏就自动先开隐私屏再解锁。
 * config.humanTakeoverHotkey 默认 Control+Escape；空串关闭这个全局人工接管热键。
 */
export function apply(ctx, config = {}) {
  installScreenGuard(ctx, {
    autoUnlockOnCua: config?.autoUnlockOnCua !== false,
    humanTakeoverHotkey: config?.humanTakeoverHotkey,
  });
}
