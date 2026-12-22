#!/usr/bin/env bash
# HIT Paint 起動用ショートカット (WSL / Linux / macOS)
# 依存が無ければ npm install し、開発サーバを起動して既定ブラウザで開く。
#   使い方:  ./start.sh           開発サーバ (http://localhost:5173)
#            ./start.sh build     本番ビルド -> dist/
#            ./start.sh preview   ビルド結果をプレビュー
set -euo pipefail
cd "$(dirname "$0")"

LOG_FILE="/tmp/hit-paint-launch.log"
on_exit() {
  local status=$?
  if [ "$status" -ne 0 ]; then
    echo "[HIT Paint] エラーで終了しました (exit $status) / ログ: $LOG_FILE" >&2
    [ -t 0 ] && read -r -p "Enter キーで閉じます..." _ || true
  fi
}
trap on_exit EXIT

if [ ! -d node_modules ]; then
  echo "[HIT Paint] 依存パッケージを導入します (npm install)..."
  npm install
fi

mode="${1:-dev}"

open_url() {
  local url="$1"
  if [ -n "${WSL_DISTRO_NAME:-}" ] && command -v explorer.exe >/dev/null 2>&1; then explorer.exe "$url" >/dev/null 2>&1 || true  # WSL
  elif command -v xdg-open >/dev/null 2>&1; then xdg-open "$url" >/dev/null 2>&1 || true
  elif command -v open >/dev/null 2>&1; then open "$url" >/dev/null 2>&1 || true
  elif command -v explorer.exe >/dev/null 2>&1; then explorer.exe "$url" >/dev/null 2>&1 || true
  fi
}

case "$mode" in
  dev)
    url="http://localhost:5173"
    echo "[HIT Paint] 開発サーバを起動します -> $url"
    export CHOKIDAR_USEPOLLING="${CHOKIDAR_USEPOLLING:-1}"
    ( sleep 2; open_url "$url" ) &
    npm run dev 2>&1 | tee "$LOG_FILE"
    ;;
  build)
    echo "[HIT Paint] 本番ビルドを実行します -> dist/"
    npm run build 2>&1 | tee "$LOG_FILE"
    ;;
  preview)
    if [ ! -f dist/index.html ]; then
      echo "[HIT Paint] 本番ビルドを作成します -> dist/"
      npm run build 2>&1 | tee "$LOG_FILE"
    fi
    url="http://localhost:4173"
    echo "[HIT Paint] HIT Paint を起動します -> $url"
    ( sleep 1; open_url "$url" ) &
    npm run preview -- --port 4173 2>&1 | tee "$LOG_FILE"
    ;;
  *)
    echo "使い方: ./start.sh [dev|build|preview]" >&2
    exit 1
    ;;
esac
