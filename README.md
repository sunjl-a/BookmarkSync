# BookmarkSync

[![Release](https://img.shields.io/github/v/release/sunjl-a/BookmarkSync)](https://github.com/sunjl-a/BookmarkSync/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Manifest V3](https://img.shields.io/badge/Manifest-V3-brightgreen.svg)](apps/extension/manifest.json)

一款**端到端加密**的跨浏览器桌面书签同步扩展。书签在浏览器本地加密后，以密文快照的形式保存到你自己的 GitHub 私有仓库，无需部署和维护后端服务器。

[最新下载 (v0.2.7)](https://github.com/sunjl-a/BookmarkSync/releases/tag/v0.2.7) · [安装与恢复指南](docs/使用与恢复.md) · [升级与核对说明](tools/README.txt)

---

## 核心特性

- **端到端加密，零信任存储**：书签内容在本地使用 Web Crypto 随机生成数据密钥，基于 **PBKDF2-SHA256**（600,000 次迭代）与 **AES-256-GCM** 加密后写入个人 GitHub 私有仓库 `data/vault.bin`。支持独立同步密码、高熵恢复码，以及在线修改密码与重新生成恢复码。
- **无需服务器与明文 Token**：通过私有 GitHub App 的 **Device Flow** 设备流授权，仅需填写 `Client ID` 和 `用户名/仓库名`，权限可收窄至单个私有仓库的 `Contents (Read and write)`，不需要 Client Secret、PAT 或 GitHub 密码。
- **安全合并与多重保护**：
  - 首次接入支持**合并书签**、**本地覆盖云端**、**云端覆盖本地**三种模式，操作前提供增删改预览。
  - 支持**全局排除**与**仅本机排除**指定文件夹。
  - 内置大批量删除拦截与一键撤回、回收站按批次恢复、自动/手动加密备份及整库恢复。
- **跨浏览器结构适配**：
  - 统一 MV3 扩展包适配不同浏览器的书签根目录差异，自动处理缺失根目录（如移动书签）的本机映射。
  - 遇到含 `chrome://`、`edge://`、`javascript:`、`file://` 或浏览器受管项的待删目录时，自动保留本机目录以免丢失未同步内容，且不会回传空壳目录到云端；同步概览和预览均支持展开查看跳过项与保留目录明细。
  - 根目录结构发生异常变化或原生接口失效时自动暂停同步，避免误覆盖或误删。

---

## 浏览器支持

所有目标浏览器共用同一份 Release 压缩包内的 `BookmarkSync` 目录（单份 `manifest.json`）：

| 浏览器 | 支持情况 | 说明 |
| --- | --- | --- |
| **Chrome** | 已支持 | 原生书签双向同步，保留星标与书签栏体验；如同时开启浏览器账号云同步，建议先确认范围避免重复同步 |
| **Edge** | 已支持 | 原生书签双向同步，缺失根目录（如移动书签）自动映射到其他收藏夹 |
| **360 安全浏览器** | 已支持 | 原生书签双向同步，支持双根/空根兼容与目录类型变化保护 |
| **夸克浏览器** | 已支持 | 原生书签双向同步 |
| **其他 MV3 桌面浏览器** | 部分支持 | 具备原生 `bookmarks` 接口时使用原生同步；缺少原生接口时可降级为插件内书签库 |
| **macOS Safari** | 实验性 | 仅支持通过 Safari 开发者设置「添加临时扩展」加载验证，暂未提供签名宿主应用 |

---

## 快速开始

> [!IMPORTANT]
> 首次接入或升级前，请先使用浏览器自带功能导出一份原生书签 HTML 作为独立备份。

### 1. 下载与安装

1. 前往 [Releases](https://github.com/sunjl-a/BookmarkSync/releases/tag/v0.2.7) 下载 [BookmarkSync-0.2.7.zip](https://github.com/sunjl-a/BookmarkSync/releases/download/v0.2.7/BookmarkSync-0.2.7.zip)（可选核对 [SHA-256](https://github.com/sunjl-a/BookmarkSync/releases/download/v0.2.7/BookmarkSync-0.2.7.zip.sha256)）。
2. 将压缩包解压到固定目录，确认其中包含直接含有 `manifest.json` 的 `BookmarkSync` 文件夹。
3. 打开浏览器的扩展管理页面，开启「开发者模式」，点击「加载已解压的扩展程序」，选择 `BookmarkSync` 文件夹。

**升级方法**：关闭旧版扩展页面，将新版 `BookmarkSync` 目录中的全部文件覆盖复制到原加载目录后，在扩展管理页点击「重新加载」。请勿卸载扩展、清除扩展数据或重新初始化已有书签库。

### 2. 配置 GitHub 私有仓库与 App

1. 在 GitHub 创建一个专用的 **Private** 仓库（例如 `my-bookmark-vault`），建议勾选添加 README 以初始化默认分支。
2. 在 [GitHub Apps](https://github.com/settings/apps) 中新建一个私有 GitHub App：
   - 勾选启用 **Device Flow**，关闭 Webhook 的 Active。
   - 安装范围选择 **Only on this account**。
   - Repository permissions 中仅将 **Contents** 设为 **Read and write**。
3. 将该应用安装到你的账号，并选择 **Only select repositories**，仅授权上述专用书签仓库。
4. 复制应用的 **Client ID**。

### 3. 授权与首次同步

1. 打开 BookmarkSync 扩展，填入 **Client ID** 和 `用户名/仓库名`，通过 GitHub 设备短码完成授权。
2. **第一台设备**：选择「初始化新库」，设置至少 10 位独立同步密码，下载并回读验证恢复码；按需配置排除文件夹后，在「同步概览」预览并确认合并，确认仓库已生成 `data/vault.bin`。
3. **其他设备**：使用相同的 Client ID 和仓库授权登录，选择「解锁已有书签库」，默认推荐先以「合并书签」模式预览确认后再提交。

完整的安装步骤、凭据轮换（修改密码 / 重置恢复码）、冲突处理及灾难恢复流程，请参阅 [docs/使用与恢复.md](docs/使用与恢复.md)。

---

## 项目结构

```text
BookmarkSync/
├── apps/
│   ├── extension/       # MV3 扩展前端界面、弹窗与 Service Worker
│   └── safari/          # macOS Safari Web 扩展转换脚本
├── packages/
│   ├── core/            # 书签数据模型与三方合并逻辑
│   ├── crypto/          # Web Crypto 加密封装、密码派生与密钥轮换
│   ├── github/          # GitHub Device Flow 授权与 Contents API 客户端
│   ├── adapters/        # 浏览器原生书签扫描、目录映射与写入适配
│   ├── storage/         # 本地 IndexedDB 加密存储封装
│   └── sync/            # 同步状态机、预览计划与凭据管理
├── scripts/             # 打包脚本 (package.mjs) 与产物校验脚本 (verify.mjs)
├── tools/               # 离线书签比对页 (compare.html)、静态对照页 (check.html) 与说明
├── tests/               # Vitest 单元测试与 Playwright 端到端测试
└── docs/                # 使用与恢复文档
```

所有运行时代码均为本地打包构建，不包含任何远程加载脚本。

---

## 本地开发与构建

环境要求：**Node.js 22+**、**npm 10+**。

```sh
git clone https://github.com/sunjl-a/BookmarkSync.git
cd BookmarkSync
npm ci --legacy-peer-deps --ignore-scripts
```

常用命令：

```sh
# 类型检查、代码规范检查与单元测试
npm run typecheck
npm run lint
npm test

# 构建扩展并生成 release/BookmarkSync-<version>.zip 及 SHA-256 校验文件
npm run build
npm run verify

# 运行完整检查（含 Playwright 隔离 Chromium 端到端测试）
npx playwright install chromium --no-shell
npm run check
```

默认构建输出位于 `dist/package/BookmarkSync`，发布包写入 `release/` 目录。如需在独立目录构建验证，可指定环境变量 `BOOKMARKSYNC_DIST`：

```sh
BOOKMARKSYNC_DIST=output/candidate npm run check
```

---

## 安全与隐私说明

- 书签标题、网址与目录结构均在本地加密，GitHub 仅可见仓库名、文件大小、提交时间和加密后的二进制快照元数据。
- 密码与恢复码**同时丢失**时，无法通过 GitHub 账号恢复密文，请务必妥善保存恢复码副本。
- 修改密码或更换恢复码会轮换数据密钥，旧恢复码无法解密新快照，但 Git 提交历史可能仍保留旧密文快照。
- 本机 IndexedDB 使用浏览器保存的不可导出密钥加密；锁定扩展会清除内存/会话中的解锁密钥并停止同步。

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
