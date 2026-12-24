# RP-Hub 一体化镜像：nginx 静态站点 + 跨设备同步服务
#
# 为什么要合并：同步服务只需在容器内部监听 127.0.0.1，由 nginx 反代 /api 就能同源访问。
# 因此不需要对外暴露第二个端口，也不再有 CORS 问题。
#
# 镜像自带站点文件与 nginx 配置，开箱即用；需要自定义时再用 bind mount 覆盖（挂载优先于镜像内文件）。
#
# 构建上下文必须是仓库根目录：
#   docker build --build-arg AGY_CACHE_BUST="$(date +%s)" -f docker/Dockerfile -t rp-hub:local .
# 直接拉取预构建镜像（本仓库推送到 main 时自动构建）：
#   docker pull ghcr.io/wlgh01/rp:latest

FROM node:24-bookworm-slim AS node-runtime
FROM nginx:stable

LABEL net.unraid.docker.icon="https://github.com/WLGH01.png" \
      net.unraid.docker.webui="http://[IP]:[PORT:80]/"

# 同步服务只用 Node 内置模块（零 npm 依赖）；基础系统依赖独立成层，长期命中构建缓存。
COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
RUN apt-get update \
    && apt-get install -y --no-install-recommends bash curl ca-certificates tar gzip libstdc++6 \
    && rm -rf /var/lib/apt/lists/* \
    && node -e "require('node:sqlite')" \
    && mkdir -p /data /app /usr/local/bin

# 官方 Linux CLI 依赖 glibc，使用 Debian 版 nginx，安装脚本按架构校验 SHA-512，
# 让 Unraid / Docker 容器开箱即可使用原生 Google Antigravity ACP Provider。
# 每次构建由 BuildKit 检查官方平台清单，版本或校验值变化后自动重新执行安装层。
# 保留 AGY_CACHE_BUST 供本地手动强制重装。清单地址与官方 install.sh 一致。
ARG TARGETARCH
ADD https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_${TARGETARCH}.json /tmp/agy-release.json
ARG AGY_CACHE_BUST=local
RUN echo "Installing official agy CLI (cache-bust=${AGY_CACHE_BUST})..." \
    && node -e "const m=require('/tmp/agy-release.json'); if (!m.version || !m.sha512) process.exit(1); console.log('Official agy release:', m.version)" \
    && curl -fsSL --retry 3 --connect-timeout 20 https://antigravity.google/cli/install.sh -o /tmp/install-agy.sh \
    && bash /tmp/install-agy.sh --dir /usr/local/bin \
    && rm -rf /root/.cache/antigravity \
    && agy_version="$(/usr/local/bin/agy --version)" \
    && test "$agy_version" = "$(node -p "require('/tmp/agy-release.json').version")" \
    && rm -f /tmp/install-agy.sh /tmp/agy-release.json \
    && echo "Installed agy version: $agy_version" \
    && /usr/local/bin/agy --help >/dev/null

# 站点文件与 nginx 配置烘焙进镜像（bind mount 可覆盖它们）。
COPY index.html /usr/share/nginx/html/index.html
COPY manifest.webmanifest /usr/share/nginx/html/manifest.webmanifest
COPY sw.js /usr/share/nginx/html/sw.js
COPY assets /usr/share/nginx/html/assets
COPY character /usr/share/nginx/html/character
COPY novel /usr/share/nginx/html/novel
COPY docker/default.conf /etc/nginx/conf.d/default.conf

# 多租户 C/S 服务端（含共享 ACP 协议核心模块）
COPY server /app/server
COPY sync-server/acp-*.js /app/sync-server/
COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

# 服务端仅监听容器内的 127.0.0.1，由 nginx 统一反代 /api；
# 数据库 rphub.db、按用户隔离的媒体文件与独立 ACP 目录统一落在 DATA_DIR。
ENV SYNC_PORT=3000 \
    DATA_DIR=/data \
    ACP_BINARY=/usr/local/bin/agy \
    ALLOW_REGISTRATION=false \
    TRUST_PROXY=true \
    NODE_ENV=production

VOLUME ["/data"]

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD curl -fsS http://127.0.0.1/api/v1/health >/dev/null 2>&1 || exit 1

ENTRYPOINT ["/entrypoint.sh"]
