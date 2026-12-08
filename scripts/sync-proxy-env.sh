#!/usr/bin/env bash
# 从 ClawHive 代理环境同步 DeepSeek 配置到本地 .env
#
# 用法（需在 ClawHive 提供的终端/环境中执行，能读到 CLAWHIVE_APP_PROXY_TOKEN）：
#   bash scripts/sync-proxy-env.sh
#
# 产物 .env 为 600 权限且已被 .gitignore 忽略，token 不会进版本库。

set -euo pipefail

token="${CLAWHIVE_APP_PROXY_TOKEN:-}"
if [ -z "$token" ]; then
  echo "未找到 CLAWHIVE_APP_PROXY_TOKEN。" >&2
  echo "该变量仅在 ClawHive 应用环境中存在；请让助手执行本脚本，或改用你自己的 DeepSeek key。" >&2
  exit 1
fi

base_url="${DEEPSEEK_BASE_URL:-http://127.0.0.1:61057/v1}"
model="${DEEPSEEK_MODEL:-DeepSeek-V4-1-Flash}"

umask 077
cat > .env <<EOF
DEEPSEEK_API_KEY=$token
DEEPSEEK_BASE_URL=$base_url
DEEPSEEK_MODEL=$model
EOF
chmod 600 .env

echo ".env 已写入（600，已 gitignore）："
echo "  base_url=$base_url"
echo "  model=$model"
echo "  api_key=<已写入，不在终端回显>"
