#!/bin/bash
set -eu
cd "$(dirname "$0")/../.."
extension="${BOOKMARKSYNC_DIST:-dist}/package/BookmarkSync"
test -f "$extension/manifest.json" || { echo '先在项目根目录运行 npm run build'; exit 1; }
xcrun --find safari-web-extension-converter >/dev/null || { echo '需要完整的 Xcode 和 Safari 扩展转换工具'; exit 1; }
xcrun safari-web-extension-converter "$extension" --project-location "$PWD/apps/safari/build" --app-name BookmarkSync --bundle-identifier local.bookmarksync.app --macos-only --no-open
