#!/bin/sh
# 开一个只给雪球用的 Chrome：用户资料在 ~/.lunhui/xueqiu-chrome（和你平常的 Chrome 分开），
# 调试端口 9333 只在本机（127.0.0.1）。第一次开时在里面登录一次雪球，之后让它开着，
# 工作台每 30 分钟通过这个端口读一次段永平、但斌的帖子（xueqiu-chrome.mjs）。
# 注意：端口开着时，本机任何程序都能操纵这个 Chrome，所以别在里面登录雪球以外的网站。
set -e
DIR="$HOME/.lunhui/xueqiu-chrome"
PORT=9333
if curl -s --max-time 2 "http://127.0.0.1:$PORT/json/version" >/dev/null 2>&1; then
  echo "雪球专用 Chrome 已经开着了（127.0.0.1:$PORT）。"
  exit 0
fi
mkdir -p "$DIR"
open -na "Google Chrome" --args \
  --user-data-dir="$DIR" \
  --remote-debugging-port="$PORT" \
  --remote-debugging-address=127.0.0.1 \
  --no-first-run --no-default-browser-check \
  "https://xueqiu.com/u/1247347556" "https://xueqiu.com/u/1102105103"
echo "开了。在弹出来的 Chrome 里登录一次雪球，然后让它开着。"
