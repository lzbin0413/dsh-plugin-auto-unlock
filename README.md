# dsh-plugin-auto-unlock

DSH Host-only bundle。仅支持 macOS 登录后的用户锁屏（不是 FileVault 开机解锁）。在对话里让 Agent 调 `dsh_screen_guard` 工具：先 `status`，首次用 `enroll` 在用户本机隐藏输入框输一次屏幕密码，存入钥匙串 `ai.dsh.screen-guard`。

## 工具

注册 `dsh_screen_guard`，动作：`status` / `enroll` / `unlock` / `lock` / `privacy_on` / `privacy_off` / `privacy_status`。

- `enroll`：在用户本人面前弹隐藏输入框，把屏幕密码一次存进 macOS 钥匙串的 `ai.dsh.screen-guard` 专用条目。密码不走对话，也不作为工具参数。
- `unlock`：读取该条目并输入；默认 `privacy_on_unlock: true`——**先把每块显示器盖蓝底白字「请勿打扰」的置顶隐私屏，再输密码**，遮罩起不来就中止（不输入密码）；解锁成功后遮罩保持。默认 `relock_on_task_end: true`，这个 Agent 的 `agent/status` 变为 idle 时先关隐私屏再锁屏。
- `privacy_on` / `privacy_off`：手动给每块显示器盖/收蓝底白字「请勿打扰」的置顶遮罩（`unlock` 已自动开，一般不用单叫）。遮罩是否对截屏工具不可见、无障碍状态是否仍可用，未在真机验证。

## 文件

- `index.js`：bundle 入口，`apply(ctx)` 调 `installScreenGuard(ctx)`。
- `src/screen-guard.cjs`：参考实现（改自 WNLUO/dsh-mobile-plugin PR #119 的 `lib/mobile/screen-guard.js`，已加本地 defineTool 兼容层并修订说明）。
- `cordis.patch.yml`：插入 `dsh-plugin-auto-unlock` 的 patch。
- `package.json`：`@local/dsh-plugin-auto-unlock` 0.2.1，`engines.dsh: ^0.3.0-rc.3`。
- `locale/`：中英文显示元数据；`icon.svg`：插件图标。
- `test/unlock-privacy.test.cjs`：`node --test test/unlock-privacy.test.cjs` 单测（隐私屏先行/起不来中止/opt-out/失败回收）。

## 状态

v0.2.1：隐私屏改成蓝底＋居中白字大字「请勿打扰」。v0.2.0：`unlock` 默认自动先开隐私屏（`privacy_on_unlock: true`）；隐私屏启动失败则中止解锁。已单测＋真机实测：锁屏 → unlock 返回 `privacy_on`、`privacy_status` 为开。v0.1.0：显示元数据已补，已在本机 desktop profile 用 `plugin_manager` 的 `install_bundle` 试装（`include:dsh-plugin-auto-unlock`，enabled，fiberPhase active）。已实测全部 7 个动作：`status` / `privacy_status` / `privacy_on` / `privacy_off` / `enroll` / `lock` / `unlock`（真实锁屏→解锁成功）。`relock_on_task_end` 的任务结束自动回锁未单独验证；无浏览器控制，Plugin Manager 页面渲染未验证；遮罩对截屏是否不可见仍未验。撤销已存密码：钥匙串访问里搜 `ai.dsh.screen-guard` 删除。
