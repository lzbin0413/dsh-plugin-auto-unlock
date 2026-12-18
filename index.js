import screenGuard from './src/screen-guard.cjs';

const { installScreenGuard } = screenGuard;

export const inject = ['tools'];

/**
 * Host-only bundle 入口。
 * screen-guard.cjs 注册 dsh_screen_guard 工具、agent/status 回锁和 tools/pre-execute 自动解锁钩子。
 * 静态 ESM import（不能 createRequire）：这样 DSH HMR 的 moduleGraph 才看得到这条依赖边，
 * 热重载时才能停掉旧插件、重新执行 index.js 拿到新实现。
 * config.autoUnlockOnCua 默认 true：cua_run_code 即将运行时，锁屏就自动先开隐私屏再解锁。
 * 隐私屏开着时连按两下 Esc 即可锁屏并进入让位模式（AI 操作排队，主人先用电脑），无需配置。
 * config.yieldHotkey：让位恢复全局热键，默认 Control+Escape，空串关闭。
 * config.yieldIdleMs：让位后 HID 闲置多少毫秒自动接回，默认 300000，0 关闭自动接回。
 */
export function apply(ctx, config = {}) {
  installScreenGuard(ctx, {
    autoUnlockOnCua: config?.autoUnlockOnCua !== false,
    yieldHotkey: config?.yieldHotkey,
    yieldIdleMs: config?.yieldIdleMs,
  });
}
