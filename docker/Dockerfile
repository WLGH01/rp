# RP-Hub 一体化镜像：nginx 静态站点 + 跨设备同步服务
#
# 为什么要合并：同步服务只需在容器内部监听 127.0.0.1，由 nginx 反代 /api 就能同源访问。
# 因此不需要对外暴露第二个端口，也不再有 CORS 问题。
#
# 镜像自带站点文件与 nginx 配置，开箱即用；需要自定义时再用 bind mount 覆盖（挂载优先于镜像内文件）。
#
# 构建上下文必须是仓库根目录：
#   docker build -f docker/Dockerfile -t rp-hub:local .
# 直接拉取预构建镜像（本仓库推送到 main 时自动构建）：
#   docker pull ghcr.io/wlgh01/rp:latest

FROM nginx:alpine

# 同步服务只用 Node 内置模块（零 npm 依赖）；同时通过 Google 官方安装脚本内置
# Antigravity CLI（agy，官方自动匹配 linux_amd64_musl / linux_arm64_musl 并校验 SHA-512），
# 让 Unraid / Docker 容器开箱即可使用原生 Google Antigravity ACP Provider。
RUN apk add --no-cache nodejs bash curl ca-certificates tar libstdc++ libgcc \
    && mkdir -p /data /app /usr/local/bin \
    && curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --dir /usr/local/bin \
    && rm -rf /root/.cache/antigravity \
    && /usr/local/bin/agy --help >/dev/null

# 站点文件与 nginx 配置烘焙进镜像（bind mount 可覆盖它们）。
COPY index.html /usr/share/nginx/html/index.html
COPY assets /usr/share/nginx/html/assets
COPY character /usr/share/nginx/html/character
COPY novel /usr/share/nginx/html/novel
COPY docker/default.conf /etc/nginx/conf.d/default.conf

COPY sync-server/server.js /app/server.js
COPY sync-server/acp-runtime.js /app/acp-runtime.js
COPY sync-server/acp-http-handler.js /app/acp-http-handler.js
COPY sync-server/acp-message-adapter.js /app/acp-message-adapter.js
COPY sync-server/json-scan.js /app/json-scan.js
COPY sync-server/base64-stream.js /app/base64-stream.js
COPY sync-server/stream-store.js /app/stream-store.js
COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

# 同步服务只监听容器内的 127.0.0.1，端口不对外发布；
# ACP 官方 CLI 路径与配置目录指向 /data/acp-home，保证容器重建/更新后登录态不丢失。
ENV SYNC_PORT=3000 \
    DATA_DIR=/data \
    ACP_BINARY=/usr/local/bin/agy \
    XDG_CONFIG_HOME=/data/acp-home/.config \
    XDG_DATA_HOME=/data/acp-home/.local/share \
    NODE_ENV=production

VOLUME ["/data"]

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD wget -qO- http://127.0.0.1/api/v1/health >/dev/null 2>&1 || exit 1

ENTRYPOINT ["/entrypoint.sh"]
