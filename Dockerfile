# syntax=docker/dockerfile:1

# ── cloudflared：仅用于把官方静态二进制带入最终镜像 ───────────────────────────
# CLOUDFLARED_VERSION 可通过 --build-arg 固定到具体发行版本；默认跟随 GitHub latest。
FROM node:22-bookworm-slim AS cloudflared
ARG TARGETARCH
ARG CLOUDFLARED_VERSION=latest
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && case "${TARGETARCH}" in amd64|arm64) ;; *) echo "unsupported TARGETARCH=${TARGETARCH}; cloudflared supports amd64/arm64" >&2; exit 1 ;; esac \
 && if [ "${CLOUDFLARED_VERSION}" = "latest" ]; then release="latest/download"; else release="download/${CLOUDFLARED_VERSION}"; fi \
 && curl --fail --silent --show-error --location --retry 3 \
      --output /tmp/cloudflared \
      "https://github.com/cloudflare/cloudflared/releases/${release}/cloudflared-linux-${TARGETARCH}" \
 && chmod 0755 /tmp/cloudflared \
 && /tmp/cloudflared --version

# ── 核心服务端：按锁文件安装依赖并编译 TypeScript ──────────────────────────────
FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN npm install --global pnpm@12.26.0 --no-audit --no-fund \
 && npm cache clean --force
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
RUN pnpm run build:core \
 && ./node_modules/.bin/tsc --noEmit -p tsconfig.json

# ── 仅生产依赖：最终镜像不带 TypeScript / Vitest 等构建期包 ─────────────────────
FROM node:22-bookworm-slim AS prod-deps
WORKDIR /app
RUN npm install --global pnpm@12.26.0 --no-audit --no-fund \
 && npm cache clean --force
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod --ignore-scripts

# ── 内置 Web 伴侣页：独立锁定依赖并离线打包为静态资源 ───────────────────────────
FROM node:22-bookworm-slim AS web-build
WORKDIR /app/apps/web
COPY apps/web/package.json apps/web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY apps/web/index.html apps/web/tsconfig.json apps/web/vite.config.ts ./
COPY apps/web/src ./src
RUN npm run build

# ── 生产运行时 ────────────────────────────────────────────────────────────────
FROM node:22-bookworm-slim AS runtime
ARG CLOUDFLARED_VERSION=latest
LABEL org.opencontainers.image.title="PocketAgent" \
      org.opencontainers.image.description="7x24 personal agent server with optional fixed-domain Cloudflare Tunnel" \
      io.pocketagent.cloudflared.version="${CLOUDFLARED_VERSION}"

# 容器内必须监听所有网卡，发布到宿主机时再由 compose 默认仅绑定 127.0.0.1。
ENV NODE_ENV=production \
    POCKETAGENT_HOME=/data/.pocketagent \
    POCKETAGENT_HOST=0.0.0.0 \
    POCKETAGENT_PORT=4318

WORKDIR /app

# gosu 只用于入口脚本把进程从 root 降权到专用用户；运行时仍由非 root 进程执行。
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates gosu \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 10001 pocketagent \
 && useradd --system --uid 10001 --gid 10001 --no-create-home --home-dir /data/.pocketagent --shell /usr/sbin/nologin pocketagent \
 && install -d -o pocketagent -g pocketagent -m 0700 /data/.pocketagent

COPY --from=cloudflared /tmp/cloudflared /usr/local/bin/cloudflared
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=web-build /app/apps/web/dist ./apps/web/dist
COPY package.json ./
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod 0755 /usr/local/bin/docker-entrypoint.sh \
 && test -x /usr/local/bin/cloudflared \
 && test -f dist/cli.js && test -f dist/serve.js \
 && test -f apps/web/dist/index.html

EXPOSE 4318

# 健康探针访问本机 /health；该端点不需要访问口令，也不会触发模型调用。
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4318/health').then((r) => { if (!r.ok) process.exit(1); }).catch(() => process.exit(1));"

# 入口脚本只负责准备持久化目录并降权；主命令是 node 时，它按 POCKETAGENT_HOME 动态加入
# --env-file-if-exists，使状态目录里的密钥（模型 Key、访问口令等）在容器重启后继续生效。
# 云隧道本身的令牌由服务直接读写该文件；不要依赖 Node 向 cloudflared 注入。
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "dist/cli.js", "serve"]
