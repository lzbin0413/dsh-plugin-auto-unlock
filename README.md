# dsh-plugin-auto-unlock

macOS 登录后锁屏的一键解锁与隐私屏 DSH Host-only bundle。仅支持 macOS 登录后的用户锁屏（不是 FileVault 开机解锁）。在对话里让 Agent 调 `dsh_screen_guard` 工具：先 `status`，首次用 `enroll` 在用户本机隐藏输入框输一次屏幕密码，存入钥匙串 `ai.dsh.screen-guard`。自 v0.3.0 起，`cua_run_code` 执行前发现锁屏会自动开隐私屏并解锁，无需先手动调 `dsh_screen_guard`。v0.4.0 起加入通用「人工接管」接口：`human_handoff` / `human_resume`。v0.5.1 修 HMR 重载后旧隐私屏 osascript 变孤儿、屏幕被遮罩锁死。v0.6.0 起改「隐私屏双 Esc 接管」：隐私屏开着时 1.5 秒内连按两下 Esc → 先锁屏确认 → 撤隐私屏并进入人工接管（scene: escape）。

## 工具

注册 `dsh_screen_guard`，动作：`status` / `enroll` / `unlock` / `lock` / `privacy_on` / `privacy_off` / `privacy_status` / `human_handoff` / `human_resume`。

- `enroll`：在用户本人面前弹隐藏输入框，把屏幕密码一次存进 macOS 钥匙串的 `ai.dsh.screen-guard` 专用条目。密码不走对话，也不作为工具参数。
- `unlock`：读取该条目并输入；默认 `privacy_on_unlock: true`——**先把每块显示器盖蓝底白字「请勿打扰」的置顶隐私屏，再输密码**，遮罩起不来就中止（不输入密码）；解锁成功后遮罩保持。默认 `relock_on_task_end: true`，这个 Agent 的 `agent/status` 变为 idle 时先关隐私屏再锁屏。
- `privacy_on` / `privacy_off`：手动给每块显示器盖/收蓝底白字「请勿打扰」的置顶遮罩（`unlock` 已自动开，一般不用单叫）。遮罩是否对截屏工具不可见、无障碍状态是否仍可用，未在真机验证。

## 自动解锁（v0.3.0）

- 全局 `tools/pre-execute` 瀑布钩子：只在工具名 `cua_run_code` 且屏幕锁着（`getScreenState().locked === true`）时，自动调用 `unlockScreen`（`privacyOnUnlock: true`、`relockOnTaskEnd: true`）再 `next()` 放行原 `cua_run_code`。未锁 / 未配置 / 读不到 / 异常都原样放行；别的工具不碰。`config.autoUnlockOnCua: false` 可关（`cordis.patch.yml` 默认 true）。并行调用共用一个 in-flight，只输一次密码。
- 回锁按 Agent 记：自动解锁成功给发起该 `cua_run_code` 的 Agent 记一笔 pending；只有这个 Agent 的 `agent/status` 转 idle 才先关隐私屏再锁屏，别的 Agent 的 idle 不受影响。
- CLI 兜底：`node bin/screen-guard.cjs <status|unlock|lock|privacy-on|privacy-off|privacy-status>`，输出一个 JSON，exit 0=ok。不经过 DSH 宿主，共用同一个 Keychain 条目。CLI 起的隐私遮罩 pid 存在 `os.tmpdir()/dsh-screen-guard-privacy.pid`，供下一次 CLI 命令查/收。

## 人工接管（v0.4.0）

- `human_handoff`：进入全局「人工接管中」状态；参数 `scene` 是开放字符串，第一个（现行唯一）场景值 `captcha`＝AI 解不了的复杂图形验证，`reason` 可选。进入时先关隐私屏、清掉全部 `taskRelock` pending（暂停任务结束回锁），并让 `cua_run_code` 的 pre-execute 闸门返回 `{kind:'deny', reason}`（`autoUnlockOnCua:false` 也挡不住它），其它改屏动作返回 `human_handoff_active`。`status` 的 `state` 为 `human_handoff`。
- `human_resume`：用户说完成后调用。恢复接管前开着的隐私屏、恢复接管前的待回锁，并重新打开 `cua_run_code` 闸门。场景以后只加 `scene` 值，接口和状态机不再改。

## 隐私屏双 Esc 接管（v0.6.0）

- 只在隐私屏开着时生效：1.5 秒内连按两下 Esc → 先 `lockScreen` 并确认 `getScreenState().locked === true` → 关隐私屏并 `humanHandoff`（`scene: 'escape'`、`agentId: null`、`reason: 'double_escape'`）。锁屏没发出去或没确认到锁屏，隐私屏不撤；误触就停在锁屏。
- macOS `NSEvent.addGlobalMonitorForEvents(.keyDown)` 的 Swift helper `src/privacy-escape-monitor.swift`（stdout `DSH_ESCAPE_MONITOR_READY` / `DSH_ESCAPE_KEY`），挂在 `ctx.effect` 上，重载/退出杀旧 helper。被动监听，不占快捷键、不吞 Esc；需辅助功能权限，重启清零。
- `status` 增加 `escapeMonitorStatus` / `escapeMonitorRegistered` / `escapeMonitorMessage`（并在 message 里提示「隐私屏期间连按两下 Esc：立刻锁屏并进入人工接管。」）；启动失败报 `unavailable`，不静默。
- 取代 v0.5.0 的全局人工接管热键：`config.humanTakeoverHotkey`、`src/human-takeover-hotkey.swift` 已删除。

## 隐私屏防锁死（v0.5.1）

- HMR 重载会让模块级 `privacyState.child` 归零，旧隐私屏 osascript 仍盖在屏上 → `privacy_status` 谎报「没开」、`privacy_off` 的 not_on 杀不到。`installPrivacyLifecycle(ctx, deps)` 在 `ctx.effect` cleanup 时杀本模块的 overlay child 并扫杀残留；`scanPrivacyOverlayPids()` 用 `PS` 找带 `DSH_PRIVACY_OVERLAY_READY` 的 osascript 孤儿 pid；`privacyStatus` / `privacyOff` / `privacyOn` / `humanHandoff` 的 privacyBefore 都认孤儿。

## 文件

- `index.js`：bundle 入口，**静态 ESM import** 引 `src/screen-guard.cjs`（这样 DSH HMR 的 moduleGraph 才看得到依赖边，改代码后 `set_plugin(false→true)` 才能热重载；别改回 `createRequire`），`apply(ctx, config)` 把 `config.autoUnlockOnCua` 传给 `installScreenGuard(ctx)`。
- `src/screen-guard.cjs`：参考实现（改自 WNLUO/dsh-mobile-plugin PR #119 的 `lib/mobile/screen-guard.js`，已加本地 defineTool 兼容层并修订说明）。
- `src/privacy-escape-monitor.swift`：隐私屏双 Esc 接管的 NSEvent 全局被动监听 helper（stdout `DSH_ESCAPE_MONITOR_READY` / `DSH_ESCAPE_KEY`）。
- `cordis.patch.yml`：插入 `dsh-plugin-auto-unlock` 的 patch。
- `bin/screen-guard.cjs`：CLI 兜底（六个子命令，不依赖 DSH）。
- `package.json`：`@local/dsh-plugin-auto-unlock` 0.6.0，`engines.dsh: ^0.3.0-rc.3`，`bin.dsh-screen-guard`。
- `locale/`：中英文显示元数据；`icon.svg`：插件图标。
- `test/unlock-privacy.test.cjs`、`test/auto-unlock.test.cjs`、`test/human-handoff.test.cjs` 和 `test/escape-takeover.test.cjs`：`node --test test/*.test.cjs` 单测，28/28。

## 状态

v0.6.0：删 v0.5.0 全局人工接管热键（`config.humanTakeoverHotkey`、`src/human-takeover-hotkey.swift`、`test/human-takeover-hotkey.test.cjs`）；改「隐私屏双 Esc 接管」：隐私屏开着时 1.5 秒内连按两下 Esc → 先锁屏确认 → 关隐私屏并 `humanHandoff`（`scene: 'escape'`）。新增 `src/privacy-escape-monitor.swift`（NSEvent 全局被动监听）与 `installEscapeTakeoverMonitor(ctx)`；`status` 增 `escapeMonitorStatus` / `escapeMonitorRegistered` / `escapeMonitorMessage`。单测 28/28。真机已验：`privacy_on` → 两次 Esc（0.25s）→ 人工接管中（scene escape）→ privacy_status 没开 → getScreenState locked:true → `cua_run_code` 被 deny → `human_resume` 恢复隐私屏 → `unlock` → `privacy_off`。
v0.5.1：修 HMR 重载后旧隐私屏 osascript 成孤儿遮罩锁死（`privacy_status` 谎报没开、`privacy_off` 杀不到）。新增 `installPrivacyLifecycle(ctx)` 在 `ctx.effect` cleanup 杀 overlay child、`scanPrivacyOverlayPids()` 扫 `DSH_PRIVACY_OVERLAY_READY` 孤儿 pid；privacyStatus/Off/On 与 humanHandoff privacyBefore 均认孤儿。单测 28/28。真机已验：2026-12-17 12:01 用户报「锁死隐私屏」，kill 两个孤儿 27204/41124 后恢复。
v0.5.0：新增全局人工接管热键（默认 `Control+Escape`，`config.humanTakeoverHotkey` 可改/空串关）；`src/human-takeover-hotkey.swift` helper + `ctx.effect`；`status` 增加 hotkey 字段。单测 24/24（原 16 + 热键 8）。真机已验（2026-12-17，桌面解锁态）：`hotkeyRegistered:true`；Ctrl+Esc 第一下 → 人工接管中（scene hotkey）→ `cua_run_code` 被 deny → 第二下恢复；`privacy_on` 开着时按一下变没开、再按一下恢复。锁屏态下 Ctrl+Esc 未验。v0.4.0：新增 `human_handoff` / `human_resume` 两个动作和「人工接管中」状态；第一个 `scene` 值 `captcha`，`scene` 是开放字符串。单测 16/16。真机已验（2026-12-17）：`human_handoff` → `status` 显示人工接管中 → `cua_run_code` 被 deny → `human_resume` 后恢复可跑；接管时隐私屏已关、待回锁暂停，`human_resume` 后两者恢复；`lock` → `cua_run_code` 仍自动解锁（`sessionLocked:false`、任务结束回锁已就绪）。v0.3.0：`cua_run_code` 的 `tools/pre-execute` 自动解锁钩子（锁屏才触发，`autoUnlockOnCua` 可关）；回锁按 Agent 记 pending；新增 `bin/screen-guard.cjs` CLI 六命令。单测 12/12。真机：`dsh_screen_guard lock` 后直接调 `cua_run_code` → `getCapabilities().sessionLocked === false`（自动隐私屏 + 自动解锁 + 本 Agent pending）；`node bin/screen-guard.cjs unlock` 从锁屏解锁、`privacy-status` 看到遮罩，`privacy-off` 收干净。v0.2.1：隐私屏改成蓝底＋居中白字大字「请勿打扰」。v0.2.0：`unlock` 默认自动先开隐私屏（`privacy_on_unlock: true`）；隐私屏启动失败则中止解锁。已单测＋真机实测：锁屏 → unlock 返回 `privacy_on`、`privacy_status` 为开。v0.1.0：显示元数据已补，已在本机 desktop profile 用 `plugin_manager` 的 `install_bundle` 试装（`include:dsh-plugin-auto-unlock`，enabled，fiberPhase active）。已实测全部 7 个动作：`status` / `privacy_status` / `privacy_on` / `privacy_off` / `enroll` / `lock` / `unlock`（真实锁屏→解锁成功）。真实 `agent/status` idle 的自动回锁未单独验证（单测覆盖）；无浏览器控制，Plugin Manager 页面渲染未验证；遮罩对截屏是否不可见仍未验。撤销已存密码：钥匙串访问里搜 `ai.dsh.screen-guard` 删除。
