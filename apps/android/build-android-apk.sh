#!/usr/bin/env bash
set -euo pipefail

# PocketAgent Android 安装包（APK）构建与签名脚本
# 直接调用本机 Android SDK (aapt2 + javac + d8 + zipalign + apksigner) 秒级生成标准签名 APK，
# 无需等待数百 MB 的 Gradle 依赖下载；签名密钥持久化在 ~/.pocketagent/android-keystore.jks，
# 保证后续升级安装可无缝覆盖、保留 App 内已保存的服务器地址与口令。

ROOT_DIR="$(node -e 'console.log(require("path").resolve(process.argv[1], "../../.."))' "${BASH_SOURCE[0]}")"
APP_SRC="${ROOT_DIR}/apps/android/app/src/main"
OUT_DIR="${ROOT_DIR}/dist"
OUT_APK="${OUT_DIR}/PocketAgent-v0.8.0-android.apk"
rm -f "${OUT_DIR}/PocketAgent-android-v0.5.0.apk" "${OUT_DIR}/PocketAgent-android-v0.5.1.apk" "${OUT_DIR}/PocketAgent-v0.5.1-android.apk" "${OUT_DIR}/PocketAgent-v0.5.2-android.apk"

# 1. 探测 Android SDK 与 JDK
SDK_ROOT="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
if [[ ! -d "${SDK_ROOT}" ]]; then
  echo "✗ 未找到 Android SDK（检查了 ${SDK_ROOT}），请设置 ANDROID_HOME" >&2
  exit 1
fi

BUILD_TOOLS_DIR="$(ls -d "${SDK_ROOT}"/build-tools/* 2>/dev/null | sort -V | tail -n 1)"
PLATFORM_JAR="$(ls "${SDK_ROOT}"/platforms/android-*/android.jar 2>/dev/null | sort -V | tail -n 1)"
if [[ -z "${BUILD_TOOLS_DIR}" || -z "${PLATFORM_JAR}" ]]; then
  echo "✗ Android SDK 缺少 build-tools 或 platforms/android-*/android.jar" >&2
  exit 1
fi

JAVA_BIN_DIR=""
for candidate in \
  "/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home/bin" \
  "/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home/bin" \
  "/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin"; do
  if [[ -x "${candidate}/javac" ]]; then
    JAVA_BIN_DIR="${candidate}"
    break
  fi
done
JAVAC="${JAVA_BIN_DIR:+${JAVA_BIN_DIR}/}javac"
KEYTOOL="${JAVA_BIN_DIR:+${JAVA_BIN_DIR}/}keytool"

AAPT2="${BUILD_TOOLS_DIR}/aapt2"
D8="${BUILD_TOOLS_DIR}/d8"
ZIPALIGN="${BUILD_TOOLS_DIR}/zipalign"
APKSIGNER="${BUILD_TOOLS_DIR}/apksigner"

WORK="$(mktemp -d)"
trap 'rm -rf "${WORK}"' EXIT
mkdir -p "${WORK}/compiled_res" "${WORK}/gen" "${WORK}/classes" "${WORK}/dex" "${OUT_DIR}"

echo "▸ [1/4] 编译 Android 资源与自适应桌面图标…"
"${AAPT2}" compile --dir "${APP_SRC}/res" -o "${WORK}/compiled_res/res.zip"
"${AAPT2}" link \
  -I "${PLATFORM_JAR}" \
  --manifest "${APP_SRC}/AndroidManifest.xml" \
  --java "${WORK}/gen" \
  --min-sdk-version 26 \
  --target-sdk-version 35 \
  --version-code 14 \
  --version-name "0.8.0" \
  -o "${WORK}/unaligned.apk" \
  "${WORK}/compiled_res/res.zip"

echo "▸ [2/4] 编译 Java 字节码并转换为 DEX…"
find "${APP_SRC}/java" "${WORK}/gen" -name "*.java" > "${WORK}/sources.txt"
"${JAVAC}" --release 17 -encoding UTF-8 -cp "${PLATFORM_JAR}" -d "${WORK}/classes" @"${WORK}/sources.txt"
find "${WORK}/classes" -name "*.class" > "${WORK}/classes.txt"
if [[ -n "${JAVA_BIN_DIR}" ]]; then
  JAVA_HOME="$(dirname "${JAVA_BIN_DIR}")" PATH="${JAVA_BIN_DIR}:${PATH}" \
    "${D8}" --min-api 26 --lib "${PLATFORM_JAR}" --output "${WORK}/dex" $(cat "${WORK}/classes.txt")
else
  "${D8}" --min-api 26 --lib "${PLATFORM_JAR}" --output "${WORK}/dex" $(cat "${WORK}/classes.txt")
fi

(cd "${WORK}/dex" && zip -q "${WORK}/unaligned.apk" classes.dex)

echo "▸ [3/4] 执行 4 字节对齐（zipalign）…"
"${ZIPALIGN}" -f -p 4 "${WORK}/unaligned.apk" "${WORK}/aligned.apk"

echo "▸ [4/4] 执行 APK V1+V2+V3 签名与校验…"
mkdir -p "${HOME}/.pocketagent"
KEYSTORE="${HOME}/.pocketagent/android-keystore.jks"
KS_PASS="pocketagent2026"
if [[ ! -f "${KEYSTORE}" ]]; then
  "${KEYTOOL}" -genkeypair -v \
    -keystore "${KEYSTORE}" \
    -alias pocketagent \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -storepass "${KS_PASS}" -keypass "${KS_PASS}" \
    -dname "CN=PocketAgent, OU=Personal, O=mcuking, L=Shanghai, S=SH, C=CN" >/dev/null 2>&1
  chmod 600 "${KEYSTORE}"
fi

if [[ -n "${JAVA_BIN_DIR}" ]]; then
  JAVA_HOME="$(dirname "${JAVA_BIN_DIR}")" PATH="${JAVA_BIN_DIR}:${PATH}" \
    "${APKSIGNER}" sign \
      --ks "${KEYSTORE}" \
      --ks-key-alias pocketagent \
      --ks-pass "pass:${KS_PASS}" \
      --key-pass "pass:${KS_PASS}" \
      --out "${OUT_APK}" \
      "${WORK}/aligned.apk"
  JAVA_HOME="$(dirname "${JAVA_BIN_DIR}")" PATH="${JAVA_BIN_DIR}:${PATH}" \
    "${APKSIGNER}" verify "${OUT_APK}"
else
  "${APKSIGNER}" sign \
    --ks "${KEYSTORE}" \
    --ks-key-alias pocketagent \
    --ks-pass "pass:${KS_PASS}" \
    --key-pass "pass:${KS_PASS}" \
    --out "${OUT_APK}" \
    "${WORK}/aligned.apk"
  "${APKSIGNER}" verify "${OUT_APK}"
fi

ls -lh "${OUT_APK}"
echo "✓ Android 安装包已就绪：${OUT_APK}"
