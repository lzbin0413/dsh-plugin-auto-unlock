# dsh-plugin-auto-unlock

DSH Host-only bundle 代码仓。

- 设计真源：`README.md`（设计页待写）
- 状态：**骨架**。未安装、未在真机验证；实现是从上游 PR #119 的参考文件原样拷入的候选稿。

## 文件

- `index.js`：bundle 入口，`apply(ctx)` 调 `installScreenGuard(ctx)`。
- `src/screen-guard.cjs`：参考实现（612 行，来自 WNLUO/dsh-mobile-plugin PR #119 的 `lib/mobile/screen-guard.js`，原样）。
- `cordis.patch.yml`：插入 `dsh-plugin-auto-unlock` 的 patch。
- `package.json`：`@local/dsh-plugin-auto-unlock` 0.1.0，`engines.dsh: ^0.3.0-rc.3`。

## 还没做

- 设计页还没写。
- locale / detail docs / icon 等 bundle 元数据尚未补。
- `@deepseek-ai/dsh-tools` 的解析、真机锁屏与隐私屏效果都没验证。
- 未安装（安装动作是 `plugin_manager` 的 `install_bundle`，`target` 传本目录绝对路径）。
