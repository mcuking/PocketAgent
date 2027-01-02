#!/usr/bin/env bash
set -euo pipefail

# PocketAgent iOS 模拟器中文字体资产修复脚本
#
# 背景（2027-01-02 实测定论）：
# - 部分 iOS 模拟器 Runtime（本例：Intel 主机 + iOS 26.3.1 Universal Runtime）把中文字体
#   做成「按需下载的 MobileAsset 资产」且从未自动下发，运行时内只有日文 Hiragino / 韩文字体；
#   CTFontCopyDefaultCascadeListForLanguages(zh-Hans) 返回空列表，WebKit（含 Safari）中文渲染为缺字方块。
# - Runtime 以 APFS sealed / read-only 挂载，无法直接补写系统字体目录。
# - 官方资产仍可手动安装到「已启动模拟器」的可写资产库：
#     <UDID>/data/private/var/MobileAsset/AssetsV2/com_apple_MobileAsset_Font(8)/
#   本脚本完成：拉取苹果资产目录 → 下载 STSongti（兜底回退）与 PingFang SC/TC/HK/MO（系统中文正身）
#   → 解包放入资产库 → 重启 mobileassetd / fontservicesd 使其生效。
# - 生效后：默认 serif 回退（Songti）与按名引用 "PingFang SC" 均正常；
#   WebKit 的 -apple-system 中文回退仍要求系统域 PingFang（只读，无法修），
#   故 apps/ios/Sources/main.swift 在「仅模拟器」构建里注入了一份把 "PingFang SC" 提前的样式兜底。
#
# 用法：bash apps/ios/install-sim-cjk-fonts.sh [设备UDID]
#   不传 UDID 时自动取当前唯一处于 Booted 状态的模拟器。

ROOT_DIR="$(node -e 'console.log(require("path").resolve(process.argv[1], "../../.."))' "${BASH_SOURCE[0]}")" 2>/dev/null || ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

# ---------- 1. 定位已启动的模拟器设备 ----------
DEVICE_UDID="${1:-}"
if [[ -z "${DEVICE_UDID}" ]]; then
  DEVICE_UDID="$(xcrun simctl list devices | awk '/\(Booted\)/{gsub(/[()]/,"",$2); print $2; exit}')"
fi
if [[ -z "${DEVICE_UDID}" ]]; then
  echo "✗ 没有处于 Booted 状态的模拟器。请先 xcrun simctl boot <UDID>，或以参数传入 UDID。" >&2
  exit 1
fi
ASSETS_ROOT="${HOME}/Library/Developer/CoreSimulator/Devices/${DEVICE_UDID}/data/private/var/MobileAsset/AssetsV2"
if [[ ! -d "${ASSETS_ROOT}" ]]; then
  echo "✗ 未找到设备资产库目录：${ASSETS_ROOT}（确认 UDID 与首次启动完成）" >&2
  exit 1
fi
echo "▸ 目标设备：${DEVICE_UDID}"
echo "▸ 资产库：${ASSETS_ROOT}"

WORK="$(mktemp -d)"
trap 'rm -rf "${WORK}"' EXIT

# ---------- 2. 下载资产目录 ----------
FONT_CATALOG_URL="https://mesu.apple.com/assets/com_apple_MobileAsset_Font/com_apple_MobileAsset_Font.xml"
FONT8_CATALOG_URL="https://mesu.apple.com/assets/com_apple_MobileAsset_Font8/com_apple_MobileAsset_Font8.xml"
echo "▸ [1/4] 拉取苹果字体资产目录…"
curl -fsSL --max-time 120 "${FONT_CATALOG_URL}" -o "${WORK}/font.xml"
curl -fsSL --max-time 120 "${FONT8_CATALOG_URL}" -o "${WORK}/font8.xml"

# ---------- 3. 解析出目标资产的下载地址（python3 解析 plist，避免脆弱的正则） ----------
read -r SONGTI_URL PINGFANG_URL < <(python3 - <<'EOF'
import plistlib
def find(catalog_path, needle_ps):
    with open(catalog_path, "rb") as f:
        cat = plistlib.load(f)
    for a in cat.get("Assets", []):
        if needle_ps in str(a):
            return a["__BaseURL"] + a["__RelativePath"]
    return ""
songti = find(f"${WORK}/font.xml", "STSongti-SC-Regular")
pingfang = find(f"${WORK}/font8.xml", "PingFangSC")
print(songti, pingfang)
EOF
)
if [[ -z "${SONGTI_URL}" || -z "${PINGFANG_URL}" ]]; then
  echo "✗ 资产目录中未找到 STSongti / PingFang 条目（苹果目录结构可能已变更）。" >&2
  exit 1
fi

# ---------- 4. 下载并安装两个资产 ----------
install_asset() {
  local name="$1" url="$2" type_dir="$3"
  echo "▸ [${name}] 下载 ${url##*/} …"
  curl -fsSL --max-time 900 "${url}" -o "${WORK}/asset.zip"
  rm -rf "${WORK}/x" && mkdir -p "${WORK}/x"
  (cd "${WORK}/x" && unzip -q "${WORK}/asset.zip")
  local hash dest
  hash="$(basename "${url}" .zip)"
  dest="${ASSETS_ROOT}/${type_dir}/${hash}.asset"
  rm -rf "${dest}"
  mkdir -p "${dest}"
  cp -R "${WORK}/x/AssetData" "${dest}/AssetData"
  cp "${WORK}/x/Info.plist" "${dest}/Info.plist"
  [[ -d "${WORK}/x/META-INF" ]] && cp -R "${WORK}/x/META-INF" "${dest}/META-INF"
  [[ -f "${WORK}/x/version.plist" ]] && cp "${WORK}/x/version.plist" "${dest}/version.plist"
  echo "  → 已安装到 ${dest}"
}

install_asset "2/4 兜底回退 STSongti" "${SONGTI_URL}" "com_apple_MobileAsset_Font"
install_asset "3/4 系统中文 PingFang" "${PINGFANG_URL}" "com_apple_MobileAsset_Font"

# 目录副本：fontservicesd 按类型目录扫描对应 catalog xml
cp "${WORK}/font.xml" "${ASSETS_ROOT}/com_apple_MobileAsset_Font/com_apple_MobileAsset_Font.xml"
cp "${WORK}/font8.xml" "${ASSETS_ROOT}/com_apple_MobileAsset_Font/com_apple_MobileAsset_Font8.xml" 2>/dev/null || true

# ---------- 5. 重启资产与字体服务使资产生效 ----------
echo "▸ [4/4] 重启 mobileassetd / fontservicesd …"
xcrun simctl spawn "${DEVICE_UDID}" launchctl kill SIGKILL system/com.apple.mobileassetd 2>/dev/null || true
xcrun simctl spawn "${DEVICE_UDID}" launchctl kill SIGKILL system/com.apple.fontservicesd 2>/dev/null || true
sleep 3

echo "✓ 完成。验证方式："
echo "  ① Safari / 任意 App 的默认 serif 中文页面应显示宋体；"
echo "  ② PocketAgent 等使用 -apple-system 的应用，经 main.swift 模拟器样式兜底后应显示苹方；"
echo "  ③ 如需复核：CTFontCreateWithName(\"PingFangSC-Regular\") 应返回真身而非 Helvetica 替身。"
