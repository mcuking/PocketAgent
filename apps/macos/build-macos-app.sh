#!/usr/bin/env bash
set -euo pipefail

# PocketAgent macOS 原生桌面端打包与本地安装脚本
# 用法：
#   bash apps/macos/build-macos-app.sh             # 编译产出 dist/PocketAgent.app
#   bash apps/macos/build-macos-app.sh --install   # 编译并安装到 /Applications/PocketAgent.app

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
APP_NAME="PocketAgent"
OUT_APP="${ROOT_DIR}/dist/${APP_NAME}.app"
CONTENTS="${OUT_APP}/Contents"
MACOS_DIR="${CONTENTS}/MacOS"
RES_DIR="${CONTENTS}/Resources"
BACKEND_DIR="${RES_DIR}/backend"

echo "▸ [1/5] 编译 PocketAgent TypeScript 核心与共享前端…"
(cd "${ROOT_DIR}" && pnpm build)

NODE_REAL="$(node -e 'const fs = require("fs"); console.log(fs.realpathSync(process.execPath));')"
echo "▸ 解析到持久化 Node.js 路径：${NODE_REAL}"

rm -rf "${OUT_APP}"
mkdir -p "${MACOS_DIR}" "${RES_DIR}" "${BACKEND_DIR}"

echo "▸ [2/5] 编译 macOS 原生外壳（AppKit + WKWebView + 全局热键 ⌥Space + 系统通知）…"
swiftc -O \
  -framework AppKit \
  -framework WebKit \
  -framework Carbon \
  -framework UserNotifications \
  "${ROOT_DIR}/apps/macos/Sources/main.swift" \
  -o "${MACOS_DIR}/${APP_NAME}"

echo "▸ [3/5] 生成高清应用图标 AppIcon.icns…"
TMP_ICONSET="$(mktemp -d)/AppIcon.iconset"
swift "${ROOT_DIR}/apps/macos/generate-icon.swift" "${TMP_ICONSET}"
iconutil -c icns "${TMP_ICONSET}" -o "${RES_DIR}/AppIcon.icns"
rm -rf "$(dirname "${TMP_ICONSET}")"

echo "▸ [4/5] 封装内置后端资源与 Info.plist…"
cp -R "${ROOT_DIR}/dist" "${BACKEND_DIR}/dist"
rm -rf "${BACKEND_DIR}/dist/${APP_NAME}.app"
cp "${ROOT_DIR}/package.json" "${BACKEND_DIR}/package.json"
# zod 是唯一的轻量运行时依赖，直接实拷贝进去使 .app 脱离仓库也能独立运行
mkdir -p "${BACKEND_DIR}/node_modules"
ZOD_REAL="$(node -e 'const fs = require("fs"); const p = require("path"); console.log(p.dirname(fs.realpathSync(require.resolve("zod/package.json"))));')"
cp -R "${ZOD_REAL}" "${BACKEND_DIR}/node_modules/zod"

cat > "${RES_DIR}/runtime.json" <<EOF
{
  "nodePath": "${NODE_REAL}",
  "cliPath": "${ROOT_DIR}/dist/cli.js",
  "workspacePath": "${ROOT_DIR}",
  "port": 4318
}
EOF

cat > "${CONTENTS}/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDisplayName</key>
  <string>PocketAgent</string>
  <key>CFBundleExecutable</key>
  <string>PocketAgent</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>com.mcuking.pocketagent.desktop</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>PocketAgent</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.5.0</string>
  <key>CFBundleVersion</key>
  <string>5</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
  <key>NSCalendarsUsageDescription</key>
  <string>PocketAgent 需要按你的指令查询或创建系统日历日程。</string>
  <key>NSRemindersUsageDescription</key>
  <string>PocketAgent 需要按你的指令查询或添加系统提醒事项。</string>
</dict>
</plist>
EOF

echo "▸ [5/5] 执行本地 Ad-hoc 代码签名…"
codesign --force --deep -s - "${OUT_APP}"

# 若仓库根目录有 .env 而 ~/.pocketagent/.env 尚未建立，同步一份以便桌面端独立启动也能拿到模型密钥
mkdir -p "${HOME}/.pocketagent"
if [[ -f "${ROOT_DIR}/.env" && ! -f "${HOME}/.pocketagent/.env" ]]; then
  cp "${ROOT_DIR}/.env" "${HOME}/.pocketagent/.env"
  chmod 600 "${HOME}/.pocketagent/.env"
fi

echo "✓ 已生成桌面应用：${OUT_APP}"

if [[ "${1:-}" == "--install" ]]; then
  TARGET_DIR="/Applications"
  if [[ ! -w "${TARGET_DIR}" ]]; then
    TARGET_DIR="${HOME}/Applications"
    mkdir -p "${TARGET_DIR}"
  fi
  rm -rf "${TARGET_DIR}/${APP_NAME}.app"
  cp -R "${OUT_APP}" "${TARGET_DIR}/${APP_NAME}.app"
  echo "✓ 已安装至：${TARGET_DIR}/${APP_NAME}.app"
fi
