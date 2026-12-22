#!/bin/sh
# RP-Hub 一体化容器入口：同时拉起多租户服务端与 nginx，并正确转发 SIGTERM/SIGINT 实现优雅退出。

set -eu

SYNC_PORT="${SYNC_PORT:-3000}"
DATA_DIR="${DATA_DIR:-/data}"
NODE_PID_FILE="/tmp/rphub-node.pid"
STOP_FILE="/tmp/rphub-stopping"

rm -f "${NODE_PID_FILE}" "${STOP_FILE}"

echo "[entrypoint] 数据目录: ${DATA_DIR}"
mkdir -p "${DATA_DIR}" "${DATA_DIR}/users" "${DATA_DIR}/logs" "${DATA_DIR}/backups"

NGINX_PID=""
SUPERVISOR_PID=""

shutdown() {
    if [ -f "${STOP_FILE}" ]; then
        return
    fi
    touch "${STOP_FILE}"
    echo "[entrypoint] 收到退出信号，正在优雅关闭服务..."
    if [ -n "${NGINX_PID}" ]; then
        kill -QUIT "${NGINX_PID}" 2>/dev/null || true
    fi
    if [ -f "${NODE_PID_FILE}" ]; then
        NPID="$(cat "${NODE_PID_FILE}" 2>/dev/null || true)"
        if [ -n "${NPID}" ]; then
            kill -TERM "${NPID}" 2>/dev/null || true
        fi
    fi
    if [ -n "${SUPERVISOR_PID}" ]; then
        wait "${SUPERVISOR_PID}" 2>/dev/null || true
    fi
    if [ -n "${NGINX_PID}" ]; then
        wait "${NGINX_PID}" 2>/dev/null || true
    fi
    rm -f "${NODE_PID_FILE}" "${STOP_FILE}"
    exit 0
}

trap shutdown TERM INT

# 后台守护多租户 C/S 服务端：只监听回环地址，由 nginx 反代 /api 访问，不对外暴露端口。
start_node_loop() {
    # NAS 常驻服务优先回收大请求产生的临时对象，不设置可能导致导入失败的堆硬上限。
    set --
    if [ "${RP_HUB_LOW_MEMORY:-true}" = "true" ] && node --optimize-for-size -e '' 2>/dev/null; then
        set -- --optimize-for-size
    fi
    while [ ! -f "${STOP_FILE}" ]; do
        echo "[entrypoint] 启动 RP-Hub 多租户服务端 (127.0.0.1:${SYNC_PORT})"
        PORT="${SYNC_PORT}" HOST=127.0.0.1 DATA_DIR="${DATA_DIR}" node "$@" /app/server/index.js &
        NPID=$!
        echo "${NPID}" > "${NODE_PID_FILE}"
        wait "${NPID}" || {
            CODE=$?
            if [ -f "${STOP_FILE}" ]; then
                break
            fi
            echo "[entrypoint] 服务端退出（code ${CODE}），3 秒后重启" >&2
        }
        rm -f "${NODE_PID_FILE}"
        [ ! -f "${STOP_FILE}" ] && sleep 3
    done
}

start_node_loop &
SUPERVISOR_PID=$!

# 等待多租户服务端就绪后再启动 nginx，避免容器重启瞬间前端请求 /api/v1/health 命中 502 竞态
READY_TRIES=0
while [ "${READY_TRIES}" -lt 30 ] && [ ! -f "${STOP_FILE}" ]; do
    if curl -fsS "http://127.0.0.1:${SYNC_PORT}/v1/health" >/dev/null 2>&1; then
        echo "[entrypoint] 多租户服务端已就绪"
        break
    fi
    READY_TRIES=$((READY_TRIES + 1))
    sleep 0.5
done

# 启动 nginx 并在主 shell 中等待，以便接收并转发容器停止信号
nginx -g 'daemon off;' &
NGINX_PID=$!

wait "${NGINX_PID}"
shutdown
