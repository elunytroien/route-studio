#!/bin/zsh
# 双击运行：在本目录启动一个本地静态服务器并打开浏览器。
# file:// 下浏览器会拦截 fetch，所以必须走 http。
cd "$(dirname "$0")" || exit 1
PORT=8765
echo "Route Studio 已启动：http://127.0.0.1:$PORT/"
echo "支持格式：GPX / FIT；海拔请求走 Open-Meteo。"
echo "关闭这个终端窗口即可停止。"
open "http://127.0.0.1:$PORT/"
exec python3 -m http.server "$PORT" --bind 127.0.0.1
