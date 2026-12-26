#!/bin/sh
# PocketAgent 容器入口：准备挂载的状态目录、降到专用非 root 用户并 exec 主进程。
# Compose 的 init: true 提供 tini 作为 PID 1 转发 SIGTERM；直接 docker run 未启用 init 时
# Node 自己作为 PID 1 接收信号。两种方式都经过 exec，不额外套一层忽略信号的 shell。
set -eu

STATE_DIR="${POCKETAGENT_HOME:-/data/.pocketagent}"
# 去掉冗余尾斜杠（但保留 “/” 本身以便下面拒绝）。
while [ "$STATE_DIR" != "/" ] && [ "${STATE_DIR%/}" != "$STATE_DIR" ]; do
  STATE_DIR="${STATE_DIR%/}"
done
case "$STATE_DIR" in
  /)
    echo "POCKETAGENT_HOME must not be the filesystem root" >&2
    exit 64
    ;;
  /*) ;;
  *)
    echo "POCKETAGENT_HOME must be an absolute path" >&2
    exit 64
    ;;
esac

# Node 的 --env-file-if-exists 按实际状态目录读取，跟随 POCKETAGENT_HOME，不写死挂载点。
# 只有主命令是 node 时才注入；运行其他排障命令不会意外加载 .env。
if [ "$#" -gt 0 ] && [ "$1" = "node" ]; then
  shift
  set -- node --disable-warning=ExperimentalWarning --env-file-if-exists="$STATE_DIR/.env" "$@"
fi

if [ "$(id -u)" = "0" ]; then
  mkdir -p "$STATE_DIR"
  # 仅用于专用状态卷/空目录：递归 chown 整个 STATE_DIR（含其中的会话、数据库、密钥文件与
  # 历史宿主属主），让容器内服务用户能读写。不要把 POCKETAGENT_HOME 指向 /、系统目录或混有
  # 无关文件的目录；已有文件属主会被改变，见部署文档备份与权限说明。
  chown -R pocketagent:pocketagent "$STATE_DIR"
  exec gosu pocketagent "$@"
fi

exec "$@"
