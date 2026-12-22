# 发布流程

`@blinkspark/opencode-tps-plugin` 通过 GitHub Actions 发布到 npm。发布不可逆：**同一个版本号一旦发布成功就不能覆盖**，改代码后必须升版本。

## 0. 前置条件

| 项 | 要求 |
| --- | --- |
| npm 包 | `@blinkspark/opencode-tps-plugin` 已由 `blinkspark` 账号管理 |
| GitHub 仓库 | `blinkspark/opencode-tps-plugin` |
| 发布触发 | 推送格式为 `v<major>.<minor>.<patch>` 的 Git 标签 |
| 发布认证 | npm Trusted Publishing；不需要 GitHub secret 或长期 npm token |

## 1. 发布前检查

本机可在准备发布前运行：

```bash
npm ci
npm run typecheck
npm run verify
npm run verify:pack
npm run benchmark
```

GitHub Actions 也会在标签对应的提交上运行 `prepublishOnly` 检查和 benchmark。`prepublishOnly` 会执行类型检查、离线回归与 npm 包清单检查。

`npm pack --dry-run` 预期包含：

```
LICENSE
README.md
assets/icon.svg
gui/plugin.toml
gui/init.ts
gui/core/*.ts
gui/locales/*.json
gui/*.ts
gui/tsconfig.json
package.json
src/tui.tsx
src/index.ts
```

Desktop 2.6.6 通过 `./gui-experimental` 解析 `gui/plugin.toml`，并直接加载其 `entry`。包内不应出现 `dist/`、`node_modules/`、`package-lock.json`、`scripts/` 或 `*.tgz`。

## 2. 一次性配置 npm Trusted Publishing

发布 workflow 必须先存在于 GitHub，然后才能在 npm 上登记。将 `.github/workflows/publish.yml` 推送到仓库后：

1. 打开 npm 上 `@blinkspark/opencode-tps-plugin` 的 **Settings → Trusted Publishers**。
2. 添加 **GitHub Actions** publisher：
   - Organization or user: `blinkspark`
   - Repository: `opencode-tps-plugin`
   - Workflow filename: `publish.yml`
   - Environment name: 留空
   - 允许的操作: **npm publish**
3. 保存配置。npm 要求新建 publisher 后 2 天内完成首次成功发布；配置 workflow 后尽快发布 `0.4.0`，完成绑定。

Workflow 使用 Node.js 24 和 npm CLI 11.5.1 或更新版本，通过 GitHub OIDC 取得短期发布凭证。npm 会自动为公开 GitHub 仓库上的公开包生成 provenance。无需在 GitHub secrets 或仓库 `.npmrc` 中放置 npm token。

## 3. 发布一个版本

先提交源码，再准备独立的版本提交。以下以补丁版本为例：

```bash
npm version patch --no-git-tag-version
version=$(node -p 'require("./package.json").version')
# 把 gui/plugin.toml 的 version 同步为 $version
git add package.json package-lock.json gui/plugin.toml
git commit -m "chore: release $version"
git tag -a "v$version" -m "v$version"
git push origin main "v$version"
```

推送 `v*` 标签会启动 `.github/workflows/publish.yml`。它会检查标签、package.json、lockfile 和 GUI manifest 的版本一致性，运行 benchmark，再由 `npm publish` 执行 `prepublishOnly` 检查并发布到官方 npm registry。发布状态和日志可在 GitHub 仓库的 **Actions → publish** 查看。

发布完成后可检查：

```bash
npm view @blinkspark/opencode-tps-plugin version --registry=https://registry.npmjs.org/
```

已推送的标签只使用一次。若发布失败，先修复失败原因；如果 npm 已接受该版本，则不要重跑或移动标签，准备一个新版本。

## 4. 发布后验证

安装到 OpenCode：

```bash
# 先移除全局配置里的本地路径条目，避免同一个插件加载两份
# ~/.config/opencode/opencode.jsonc 中删除指向插件目录的本地路径条目
opencode plugin add @blinkspark/opencode-tps-plugin
```

检查插件状态（`features.server`、`features.gui` 与 `features.tui` 应为 `true`）：

```bash
opencode api plugin.list
opencode api plugin.gui --param id=blinkspark-tps-meter
```

然后在 OpenCode Desktop 2.6.6 中确认：

- Settings → Extensions → Plugins 中出现 `blinkspark-tps-meter`，启用后在 TPS statistics 页能修改设置
- 会话标题栏出现 `tok/s`
- 结束后保留上一轮平均；等待首 token 或工具执行时标题栏回退值变淡
- 打开详情面板，等待首 token 时计时变化，无实时输出时显示 `—`
- 可在图表选中一个数据点跳到步历史；复制摘要与原生「另存为」导出可用

在 OpenCode TUI 中确认：

- 提示栏显示 TPS、会话平均、运行时间、TTFT 和缓存命中率
- `/tps` 能打开详情面板，显示模型统计和最近步骤
- 每个会话的自动回填最多读取 2,000 条 assistant 消息；还有更早历史时显示 `partial`

## 5. 常见错误

| 错误 | 原因 | 处理 |
| --- | --- | --- |
| npm `ENEEDAUTH` 或 GitHub Actions OIDC 错误 | npm Trusted Publisher 信息和 workflow 不匹配 | 核对 npm publisher 上的 GitHub 用户、仓库和 `publish.yml` 文件名，并确认 workflow 有 `id-token: write` |
| `Release tag must match package.json` | 标签和 package.json 版本不一致 | 删除尚未推送的错误标签，使用匹配版本重新创建；已推送标签不要移动 |
| `E409 ... cannot publish over` | 该版本已存在于 npm | 递增版本，重新提交版本变更并创建新标签 |
| 发布成功但 `opencode plugin add` 找不到 | registry 镜像同步延迟 / 安装源不是官方 | 等待同步，或用 `@版本号` 指定版本重试 |
| 桌面端出现两个 TPS 徽标 | 本地路径与 npm 包同时配置 | 删除全局配置里的本地路径条目后重载 |

## 6. 安全检查

- Trusted Publishing 使用短期 OIDC 凭证；不要新增 npm 发布 token 到 GitHub secrets、项目 `.npmrc` 或仓库文件。
- 发布前执行 `git diff --cached` 确认没有把凭证或本机绝对路径带进提交和 npm 包。
- 若过去配置过 npm 发布 token，确认 Trusted Publishing 工作正常后，在 npm 上撤销不再需要的 token。
