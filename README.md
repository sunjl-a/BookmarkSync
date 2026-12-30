# BookmarkSync 0.2.7 · 桌面个人试用版

在自己的电脑之间同步书签。书签在浏览器里加密，密文保存到个人 GitHub 私有仓库，不需要运行服务器。首次试用建议用两个全新的浏览器配置和几条测试书签。已在同一台 Mac 的两个独立 Chrome 配置中，通过真实 GitHub 私有仓库验证新增、改名、删除、恢复和无变化重复同步。Mac Chrome 与 Windows Edge、360 安全浏览器、夸克已通过四端新增、改名、跨文件夹移动和删除同步验收。Windows 上的 360 和夸克共用 0.2.5 安装目录，两种启动顺序均通过重启验证。

[安装与恢复指南](docs/使用与恢复.md) · [发布版本与下载](https://github.com/sunjl-a/BookmarkSync/releases)

## 安装与升级

[下载 BookmarkSync 0.2.7](https://github.com/sunjl-a/BookmarkSync/releases/download/v0.2.7/BookmarkSync-0.2.7.zip) · [安装说明](tools/README.txt) · [SHA-256](https://github.com/sunjl-a/BookmarkSync/releases/download/v0.2.7/BookmarkSync-0.2.7.zip.sha256)

所有目标浏览器使用同一 ZIP 内的 `BookmarkSync` 目录，只有一份扩展清单。首次安装时解压到固定位置，选择直接含 `manifest.json` 的目录。升级时先导出原生收藏，关闭插件页面，将新目录中的全部内容复制到原加载目录，替换同名文件后重新加载。保留原浏览器账号和扩展数据。不要卸载、重复加载或初始化已有库。

- **Chrome、Edge、360 安全浏览器、夸克**　需支持本地加载 MV3。能调用原生书签接口时保留星标与收藏栏操作。首次接入缺少原生接口时可使用插件内书签库。已绑定原生模式后接口失效会暂停，不会把原有书签当成空库。
- **Mac Safari（下一优先项）**　须双向同步 Safari 自带书签和文件夹。先用统一目录做[原生接口检查](docs/使用与恢复.md#mac-safari-原生书签验收)。若只提供插件内书签库，请停止接入。尚未通过原生同步验收。
- **Windows Chrome（最后验证）**　与 Mac Chrome 使用同一 Google 账号。接入前先核实 Google 书签同步状态，避免同一批书签经两条路径重复同步。当前 Mac 未安装 Edge，本轮不安排 Mac Edge。
- **Chrome 移动书签**　0.2.6 支持原移动书签根隐藏和重新出现。核对书签栏、其他书签、同步标记及已有书签身份后恢复读取，先预览，确认后才提交。
- **受保护/不支持条目目录保留**　0.2.7 当云端删除或覆盖某目录，而本机该目录下仍含有 `edge://`、`chrome://`、`javascript:`、`file://` 或受管项目时，自动保留该本机目录以免丢失未同步内容，且不将其回传云端；同步概览和预览均支持展开查看跳过项与保留目录明细，加入新合法书签后自动恢复同步。
- **目录保护**　按目录结构识别缺失的移动书签、其他书签或账号目录，预览将列出映射位置。仅有收藏栏和一个无类型的空根时，保留空根。0.2.5 对已接入配置核实两根编号、本地标记、映射和完整书签树后，允许同一对目录补充或撤回类型字段。空根出现内容、根编号变化或映射文件夹移动、改名、被删除时暂停同步。
- **连接错误**　可用时优先通过端口向后台请求。读取状态断线会重试一次，写操作不会因通信错误自动重发。如出现持续报错，先停止合并，在「同步设置 → 通信检查」使用静态对照页核对错误上下文。

需要更换恢复码时，打开「同步设置 → 重新生成恢复码」，验证当前同步密码，下载并回读恢复码，核对后再更新书签库。「修改同步密码」也会生成新恢复码。详见[凭据管理](docs/使用与恢复.md#同步密码与恢复码)。

## 第一次同步

1. 在 GitHub 个人账号下准备一个专用私有仓库和一个启用 Device Flow 的私有 GitHub App。安装应用时只授权这个仓库，Contents 设为读写。详细操作见[指南](docs/使用与恢复.md)。
2. 打开扩展，填应用的 **Client ID** 和 `用户名/仓库名`，通过 GitHub 设备短码授权。插件不需要客户端密钥、个人访问令牌或 GitHub 密码。
3. 第一台电脑初始化新库，设置独立密码，另存恢复码并回读验证。在「排除文件夹」选择不参与同步的目录，在「同步概览」预览并确认合并。检查仓库生成了 `data/vault.bin`。
4. 第二个浏览器使用同一应用和仓库，选择解锁已有书签库。默认先合并。确认测试书签可在两边添加、改名、移动、删除和恢复后，再考虑接入正式配置。

**先导出一份浏览器原生书签。** 本地覆盖云端会推进整库代次，其他已接入浏览器下次同步时会备份并采用新版。GitHub 提交历史可能长期保留旧密文。全局排除不清除历史提交。

## 本地开发

验证环境使用 Node.js 22 和 npm 10。代码在 [apps/extension](apps/extension/)，共享逻辑按 [书签模型与合并](packages/core/)、[加密](packages/crypto/)、[本地存储](packages/storage/)、[GitHub](packages/github/)、[适配器](packages/adapters/)、[同步事务](packages/sync/) 拆分。没有远程加载的运行时代码。

```sh
cd BookmarkSync
npm ci --legacy-peer-deps --ignore-scripts
npx playwright install chromium --no-shell
BOOKMARKSYNC_DIST=output/candidate npm run check
```

上例在独立目录构建。默认执行 `npm run build` 会在 `dist/package/BookmarkSync` 输出扩展，并在 `release` 写入一份按版本命名的 ZIP 和校验文件。设置 `BOOKMARKSYNC_DIST` 后，校验与测试需使用同一目录。打包使用 macOS 的 zip 或 Windows PowerShell。Windows 构建尚未实测。

### 升级回归

以下为本机保存旧版目录时可用的示例。旧版仅作为升级输入。测试在隔离 Chromium 中使用虚构数据和模拟 GitHub，当前版本的各场景均加载同一扩展目录。

```sh
export BOOKMARKSYNC_DIST=output/unified-0.2.7
BOOKMARKSYNC_MOBILE_PREVIOUS=output/unified-0.2.5 BOOKMARKSYNC_BAR_PREVIOUS=output/unified-0.2.4 BOOKMARKSYNC_360_UPGRADE=output/360-0.2.2 BOOKMARKSYNC_360_PREVIOUS=output/edge-0.2.1 BOOKMARKSYNC_EDGE_PREVIOUS=output/edge-0.2.0 BOOKMARKSYNC_PREVIOUS=output/live-dist-0.1.0 npm run e2e
node tests/edge-compare.mjs "$BOOKMARKSYNC_DIST/package/compare.html"
```
