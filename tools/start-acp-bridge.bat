@echo off
chcp 65001 >nul
title RPHub - Google Antigravity ACP 本地桥接服务（方案二）
cd /d "%~dp0\.."

where node >nul 2>nul
if errorlevel 1 (
    echo [错误] 未检测到 Node.js，请先安装 Node.js 20 或以上版本。
    pause
    exit /b 1
)

echo 正在启动 RPHub 桌面端 Google Antigravity ACP 桥接服务...
echo 提示：如需设置局域网访问令牌，可在启动前设置环境变量 ACP_BRIDGE_TOKEN，或运行：
echo       node tools/acp-bridge.mjs --port 8791 --token 你的令牌
echo.
node tools/acp-bridge.mjs %*
pause
