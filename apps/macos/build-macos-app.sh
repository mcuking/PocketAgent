#!/usr/bin/env bash
set -euo pipefail

# PocketAgent macOS 原生桌面端打包与本地安装脚本
# 用法：
#   bash apps/macos/build-macos-app.sh             # 编译产出分发包 dist/PocketAgent-vX.Y.Z-macos-<arm64|x64>.zip（架构随构建机器，不含本机个人路径）
#   bash apps/macos/build-macos-app.sh --install   # 编译并直接安装到 /Applications/PocketAgent.app

ROOT_DIR="$(node -e 'console.log(require("path").resolve(process.argv[1], "../../.."))' "${BASH_SOURCE[0]}")"
APP_NAME="PocketAgent"
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"

# 在系统临时目录中组装 .app，避免 Spotlight / 启动台把仓库 dist 下的构建产物也扫进去出现两个图标
STAGE_ROOT="$(mktemp -d)"
trap 'rm -rf "${STAGE_ROOT}"' EXIT
OUT_APP="${STAGE_ROOT}/${APP_NAME}.app"
CONTENTS="${OUT_APP}/Contents"
MACOS_DIR="${CONTENTS}/MacOS"
RES_DIR="${CONTENTS}/Resources"
BACKEND_DIR="${RES_DIR}/backend"
WEB_DIR="${ROOT_DIR}/apps/web"

# 清理历史遗留在 dist/ 下的旧 .app 副本并注销 LaunchServices 记录
if [[ -d "${ROOT_DIR}/dist/${APP_NAME}.app" ]]; then
  "${LSREGISTER}" -u "${ROOT_DIR}/dist/${APP_NAME}.app" 2>/dev/null || true
  rm -rf "${ROOT_DIR}/dist/${APP_NAME}.app"
fi

echo "▸ [1/5] 编译 PocketAgent TypeScript 核心与 Web 前端…"
node "${ROOT_DIR}/node_modules/typescript/bin/tsc" -p "${ROOT_DIR}/tsconfig.json"
# 桌面窗口加载的是后端托管的前端构建产物（apps/web 现役入口为 src/legacy 单页）；每次打包都必须重新构建并随 .app 分发，
# 否则安装后的应用会继续显示旧界面（或误连仍在旧进程中运行的后端）。
if [[ ! -f "${WEB_DIR}/node_modules/vite/bin/vite.js" ]]; then
  echo "✗ 未找到 Web 本地构建依赖，请先执行：npm --prefix apps/web install" >&2
  exit 1
fi
(cd "${WEB_DIR}" && node "${WEB_DIR}/node_modules/vite/bin/vite.js" build)
if [[ ! -f "${WEB_DIR}/dist/index.html" ]]; then
  echo "✗ Web 前端构建产物缺失：${WEB_DIR}/dist/index.html" >&2
  exit 1
fi

NODE_REAL="$(node -e 'const fs = require("fs"); console.log(fs.realpathSync(process.execPath));')"
echo "▸ 解析到持久化 Node.js 路径：${NODE_REAL}"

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
# server.ts 以自身 dist 目录为基准解析 ../apps/web/dist。
# 将最新前端放到同一相对位置，确保 .app 脱离仓库运行时也能加载对应版本的界面资源。
mkdir -p "${BACKEND_DIR}/apps/web"
rm -rf "${BACKEND_DIR}/apps/web/dist"
cp -R "${WEB_DIR}/dist" "${BACKEND_DIR}/apps/web/dist"
cp "${ROOT_DIR}/package.json" "${BACKEND_DIR}/package.json"
# zod 是唯一的轻量运行时依赖，直接实拷贝进去使 .app 脱离仓库也能独立运行
mkdir -p "${BACKEND_DIR}/node_modules"
ZOD_REAL="$(node -e 'const fs = require("fs"); const p = require("path"); console.log(p.dirname(fs.realpathSync(require.resolve("zod/package.json", { paths: [process.argv[1]] }))));' "${ROOT_DIR}")"
cp -R "${ZOD_REAL}" "${BACKEND_DIR}/node_modules/zod"

if [[ "${1:-}" == "--install" ]]; then
  cat > "${RES_DIR}/runtime.json" <<EOF
{
  "nodePath": "${NODE_REAL}",
  "port": 4318
}
EOF
else
  # 通用发行包不写入打包者本机的个人路径，运行时自动探测目标机器的 Homebrew / fnm / nvm / volta Node.js
  cat > "${RES_DIR}/runtime.json" <<'EOF'
{
  "port": 4318
}
EOF
fi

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
  <string>0.9.0</string>
  <key>CFBundleVersion</key>
  <string>14</string>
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
  <key>NSMicrophoneUsageDescription</key>
  <string>PocketAgent 需要使用麦克风进行语音提问输入。</string>
  <key>NSSpeechRecognitionUsageDescription</key>
  <string>PocketAgent 需要将你的语音实时转换为对话文本。</string>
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

if [[ "${1:-}" == "--install" ]]; then
  TARGET_DIR="/Applications"
  if [[ ! -w "${TARGET_DIR}" ]]; then
    TARGET_DIR="${HOME}/Applications"
    mkdir -p "${TARGET_DIR}"
  fi
  rm -rf "${TARGET_DIR}/${APP_NAME}.app"
  cp -R "${OUT_APP}" "${TARGET_DIR}/${APP_NAME}.app"
  "${LSREGISTER}" -f "${TARGET_DIR}/${APP_NAME}.app" 2>/dev/null || true
  echo "✓ 已唯一安装至：${TARGET_DIR}/${APP_NAME}.app"
else
  # zip 文件名按构建机器真实架构标注（swiftc 默认产出宿主架构 Mach-O），避免 Intel 构建被误标为 arm64
  HOST_ARCH="$(uname -m)"
  case "${HOST_ARCH}" in
    arm64)  ARCH_LABEL="arm64" ;;
    x86_64) ARCH_LABEL="x64" ;;
    *)      ARCH_LABEL="${HOST_ARCH}" ;;
  esac
  BIN_ARCH="$(lipo -info "${MACOS_DIR}/${APP_NAME}" 2>/dev/null | awk -F': ' '{print $NF}')"
  echo "▸ 构建机器架构：${HOST_ARCH}，外壳 Mach-O 架构：${BIN_ARCH:-未知}"
  OUT_ZIP="${ROOT_DIR}/dist/${APP_NAME}-v0.9.0-macos-${ARCH_LABEL}.zip"
  rm -f "${ROOT_DIR}/dist/${APP_NAME}-"*macos*.zip
  ditto -c -k --sequesterRsrc --keepParent "${OUT_APP}" "${OUT_ZIP}"
  echo "✓ 已生成桌面应用安装包：${OUT_ZIP}"
fi
