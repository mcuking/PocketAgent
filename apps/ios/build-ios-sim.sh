#!/usr/bin/env bash
set -euo pipefail

# PocketAgent iOS 模拟器薄壳构建脚本
# 用法：
#   bash apps/ios/build-ios-sim.sh             # 编译并组装 dist/PocketAgent-v0.9.0-ios-simulator.app
#   bash apps/ios/build-ios-sim.sh --install   # 构建后安装到当前已启动（Booted）的 iOS 模拟器并启动
#
# 前置要求：macOS + 完整 Xcode（含 iOS Simulator SDK；仅 Command Line Tools 无法编译 iOS 目标）。
# 产物为模拟器 arm64 可执行包，仅供 Apple Silicon Mac 的模拟器运行；真机需用 Xcode 另行签名部署（见 README）。

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
APP_NAME="PocketAgent"
BUNDLE_ID="com.mcuking.pocketagent.ios"
APP_VERSION="0.9.0"
MIN_IOS="16.0"
# 模拟器可执行文件跑在 Mac 宿主 CPU 上：Intel 主机只能执行 x86_64、Apple Silicon 主机只能执行 arm64，
# 因此必须产出双架构通用二进制（只编 arm64 的包在 Intel Mac 上安装会直接挂起）。
SIM_TARGETS=("arm64-apple-ios${MIN_IOS}-simulator" "x86_64-apple-ios${MIN_IOS}-simulator")
OUT_APP="${ROOT_DIR}/dist/${APP_NAME}-v${APP_VERSION}-ios-simulator.app"

INSTALL=0
if [[ "${1:-}" == "--install" ]]; then
  INSTALL=1
fi

# 在系统临时目录中组装 .app，全部产物最终才拷入仓库 dist（dist 已入 .gitignore，不入库）
STAGE_ROOT="$(mktemp -d)"
trap 'rm -rf "${STAGE_ROOT}"' EXIT
STAGE_APP="${STAGE_ROOT}/${APP_NAME}.app"

echo "▸ [1/5] 探测 iOS 模拟器工具链…"
if ! command -v xcrun >/dev/null 2>&1; then
  echo "✗ 未找到 xcrun，请先安装完整版 Xcode 并执行：sudo xcode-select -s /Applications/Xcode.app" >&2
  exit 1
fi
if ! SDK_PATH="$(xcrun --sdk iphonesimulator --show-sdk-path 2>/dev/null)"; then
  echo "✗ 未找到 iPhoneSimulator SDK（xcrun --sdk iphonesimulator --show-sdk-path 失败）。" >&2
  echo "  本脚本需要完整 Xcode（含 iOS 平台支持）；仅安装 Command Line Tools 无法编译 iOS 目标。" >&2
  exit 1
fi
SWIFTC_BIN="$(xcrun -find swiftc)"
echo "▸ iPhoneSimulator SDK：${SDK_PATH}"
echo "▸ swiftc：${SWIFTC_BIN}"

echo "▸ [2/5] 编译 UIKit 薄壳（双架构：${SIM_TARGETS[*]}）…"
mkdir -p "${STAGE_APP}"
SLICE_DIR="$(mktemp -d)"
for T in "${SIM_TARGETS[@]}"; do
  SLICE_OUT="${SLICE_DIR}/${APP_NAME}-${T%%-*}"
  "${SWIFTC_BIN}" -O \
    -target "${T}" \
    -sdk "${SDK_PATH}" \
    -framework UIKit \
    -framework WebKit \
    -framework Foundation \
    -framework UserNotifications \
    "${ROOT_DIR}/apps/ios/Sources/main.swift" \
    -o "${SLICE_OUT}"
done
lipo -create "${SLICE_DIR}/${APP_NAME}-"* -output "${STAGE_APP}/${APP_NAME}"
lipo -info "${STAGE_APP}/${APP_NAME}"

echo "▸ [3/5] 生成应用图标（复用 macOS 渲染脚本，best-effort，不经过 actool）…"
ICON_STATE="skipped"
SWIFT_BIN="$(xcrun -find swift 2>/dev/null || true)"
ICON_SRC="${ROOT_DIR}/apps/macos/generate-icon.swift"
if [[ -n "${SWIFT_BIN}" && -f "${ICON_SRC}" ]]; then
  TMP_ICONSET="$(mktemp -d)/AppIcon.iconset"
  if "${SWIFT_BIN}" "${ICON_SRC}" "${TMP_ICONSET}" >/dev/null 2>&1 && [[ -f "${TMP_ICONSET}/icon_512x512@2x.png" ]]; then
    cp "${TMP_ICONSET}/icon_512x512@2x.png" "${STAGE_APP}/AppIcon.png"
    ICON_STATE="ok"
  fi
  rm -rf "$(dirname "${TMP_ICONSET}")"
fi
if [[ "${ICON_STATE}" == "ok" ]]; then
  echo "▸ 已写入 AppIcon.png（散装 PNG，模拟器可能仍显示默认图标，不影响功能）"
else
  echo "▸ 跳过图标（不影响功能）"
fi

echo "▸ [4/5] 写入 Info.plist 并校验…"
ICON_BLOCK=""
if [[ "${ICON_STATE}" == "ok" ]]; then
  ICON_BLOCK="  <key>CFBundleIconFiles</key>
  <array>
    <string>AppIcon</string>
  </array>"
fi
cat > "${STAGE_APP}/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDisplayName</key>
  <string>${APP_NAME}</string>
  <key>CFBundleExecutable</key>
  <string>${APP_NAME}</string>
  <key>CFBundleIdentifier</key>
  <string>${BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${APP_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${APP_VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${APP_VERSION}</string>
  <key>LSRequiresIPhoneOS</key>
  <true/>
  <key>MinimumOSVersion</key>
  <string>${MIN_IOS}</string>
  <key>UIDeviceFamily</key>
  <array>
    <integer>1</integer>
  </array>
  <key>UIRequiredDeviceCapabilities</key>
  <array>
    <string>arm64</string>
  </array>
  <key>UILaunchScreen</key>
  <dict/>
  <key>UISupportedInterfaceOrientations</key>
  <array>
    <string>UIInterfaceOrientationPortrait</string>
  </array>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoads</key>
    <true/>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
  <key>NSCameraUsageDescription</key>
  <string>PocketAgent 需要调用相机拍摄照片并交由助理识别。</string>
  <key>NSMicrophoneUsageDescription</key>
  <string>PocketAgent 需要使用麦克风进行语音提问输入。</string>
${ICON_BLOCK}
</dict>
</plist>
EOF
plutil -lint "${STAGE_APP}/Info.plist"

echo "▸ [5/5] Ad-hoc 签名并输出到 dist/ …"
# 模拟器包用 Ad-hoc 签名即可运行；真机部署必须改用有效证书（见 README）
if ! codesign --force --sign - "${STAGE_APP}" 2>/dev/null; then
  echo "⚠ Ad-hoc 签名失败（模拟器仍可运行未签名包，继续）" >&2
fi
mkdir -p "${ROOT_DIR}/dist"
rm -rf "${OUT_APP}"
cp -R "${STAGE_APP}" "${OUT_APP}"
echo "✓ 已生成：${OUT_APP}"
file "${OUT_APP}/${APP_NAME}"
plutil -lint "${OUT_APP}/Info.plist"

if [[ "${INSTALL}" == "1" ]]; then
  echo "▸ 安装到当前已启动的 iOS 模拟器…"
  if ! xcrun simctl list devices booted 2>/dev/null | grep -q "Booted"; then
    echo "✗ 没有处于 Booted 状态的模拟器。请先启动一个：" >&2
    echo "    open -a Simulator    # 或：xcrun simctl boot \"iPhone 15\"" >&2
    exit 1
  fi
  xcrun simctl install booted "${OUT_APP}"
  xcrun simctl launch booted "${BUNDLE_ID}"
  echo "✓ 已在模拟器中安装并启动：${BUNDLE_ID}"
fi
