#!/usr/bin/env bash
#
# new-api 一键启动脚本（Node.js 技术栈，不依赖 Go 工具链）
#
# 用法：
#   ./start.sh            开发模式：后端 API + 前端 dev server，前台运行，Ctrl+C 退出
#   ./start.sh prod       生产模式：构建前后端，单进程同时提供 API 与页面
#   ./start.sh stop       停止由本脚本启动的进程
#   ./start.sh status     查看运行状态
#   ./start.sh help       显示本帮助
#
# 可选环境变量：
#   API_PORT   后端端口，默认 3000；被占用时自动顺延
#   WEB_PORT   前端 dev server 端口，默认 5173；被占用时自动顺延
#   HOST       后端监听地址，默认 127.0.0.1
#
set -euo pipefail

# 后台作业各自独立进程组，退出时能整组回收（bun -> rsbuild 这类子孙进程）
set -m

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
API_DIR="$SCRIPT_DIR/server-node"
WEB_DIR="$SCRIPT_DIR/web"
RUN_DIR="$SCRIPT_DIR/.start"
LOG_DIR="$RUN_DIR/logs"

API_LOG="$LOG_DIR/api.log"
WEB_LOG="$LOG_DIR/web.log"
API_PID_FILE="$RUN_DIR/api.pid"
WEB_PID_FILE="$RUN_DIR/web.pid"
STATE_FILE="$RUN_DIR/state"

API_PID=""
WEB_PID=""
STOPPING=0

# ---------------------------------------------------------------- 输出函数

c_info() { printf '\033[36m[start]\033[0m %s\n' "$*"; }
c_ok()   { printf '\033[32m[ ok ]\033[0m %s\n' "$*"; }
c_warn() { printf '\033[33m[warn]\033[0m %s\n' "$*" >&2; }
c_err()  { printf '\033[31m[fail]\033[0m %s\n' "$*" >&2; }

die() { c_err "$*"; exit 1; }

usage() {
  sed -n '3,16p' "$0" | sed 's/^#\{1,\} \{0,1\}//'
}

# ---------------------------------------------------------------- 基础工具

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "缺少命令 $1，请先安装后重试"
}

# 端口是否已被监听
port_busy() {
  lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
}

# 从 $1 起找一个没人监听的端口，最多顺延 20 次
find_free_port() {
  local port="$1" limit=$(( $1 + 20 ))
  while [ "$port" -le "$limit" ]; do
    if ! port_busy "$port"; then
      echo "$port"
      return 0
    fi
    port=$(( port + 1 ))
  done
  return 1
}

# 等待 HTTP 服务就绪
wait_http() {
  local url="$1" tries="${2:-90}" i=0
  while [ "$i" -lt "$tries" ]; do
    if curl -fsS -m 2 -o /dev/null "$url" 2>/dev/null; then
      return 0
    fi
    i=$(( i + 1 ))
    sleep 1
  done
  return 1
}

# 进程是否存活
alive() {
  if [ -n "$1" ]; then
    kill -0 "$1" 2>/dev/null
  else
    return 1
  fi
}

# 结束进程组（回退到结束单进程）
kill_tree() {
  local pid="$1"
  if [ -z "$pid" ]; then
    return 0
  fi
  if ! kill -TERM -"$pid" 2>/dev/null; then
    kill -TERM "$pid" 2>/dev/null || true
  fi
}

# ---------------------------------------------------------------- 环境准备

check_tools() {
  need_cmd node
  need_cmd npm
  need_cmd curl

  local node_major
  node_major="$(node -p 'process.versions.node.split(".")[0]')"
  if [ "$node_major" -lt 22 ]; then
    die "Node.js 版本过低（当前 $(node -v)），需要 22 或更高"
  fi

  # 前端 dev server 与前端构建都依赖 bun
  need_cmd bun
  c_ok "工具链就绪：node $(node -v) / npm $(npm -v) / bun $(bun -v)"
}

# .env 不会被服务端自动读取（Node 侧没有 dotenv），这里手动导入到环境变量
load_env_file() {
  local env_file="$SCRIPT_DIR/.env"
  if [ ! -f "$env_file" ]; then
    return 0
  fi
  c_info "导入 .env"
  set +u
  set -a
  # shellcheck disable=SC1090
  . "$env_file" || true
  set +a
  set -u
}

ensure_server_deps() {
  if [ -d "$API_DIR/node_modules" ]; then
    return 0
  fi
  c_info "安装后端依赖 (npm ci)..."
  ( cd "$API_DIR" && npm ci ) || die "后端依赖安装失败"
  c_ok "后端依赖安装完成"
}

ensure_web_deps() {
  if [ -d "$WEB_DIR/node_modules" ]; then
    return 0
  fi
  c_info "安装前端依赖 (bun install)..."
  if ! ( cd "$WEB_DIR" && bun install --frozen-lockfile ); then
    c_warn "锁定文件安装失败，改用 bun install 重试"
    ( cd "$WEB_DIR" && bun install ) || die "前端依赖安装失败"
  fi
  c_ok "前端依赖安装完成"
}

ensure_prisma_clients() {
  local d
  for d in sqlite postgres mysql log; do
    if [ ! -d "$API_DIR/generated/$d" ]; then
      c_info "生成 Prisma 客户端..."
      ( cd "$API_DIR" && npm run prisma:generate ) || die "Prisma 客户端生成失败"
      c_ok "Prisma 客户端生成完成"
      return 0
    fi
  done
}

# src 比 dist 新时重新构建后端
build_api() {
  local stale=0
  if [ ! -f "$API_DIR/dist/main.js" ]; then
    stale=1
  elif [ -n "$(find "$API_DIR/src" -name '*.ts' -newer "$API_DIR/dist/main.js" -print -quit 2>/dev/null)" ]; then
    stale=1
  fi

  if [ "$stale" -eq 1 ]; then
    c_info "构建后端 (tsc)..."
    ( cd "$API_DIR" && npm run build ) || die "后端构建失败"
    c_ok "后端构建完成"
  else
    c_ok "后端已是最新，跳过构建"
  fi
}

build_web() {
  c_info "构建前端 (rsbuild)..."
  local version=""
  if [ -f "$SCRIPT_DIR/VERSION" ]; then
    version="$(cat "$SCRIPT_DIR/VERSION")"
  fi
  (
    cd "$WEB_DIR" &&
      DISABLE_ESLINT_PLUGIN='true' VITE_REACT_APP_VERSION="$version" bun run build
  ) || die "前端构建失败"
  c_ok "前端构建完成"
}

# ---------------------------------------------------------------- 进程管理

cleanup() {
  if [ "$STOPPING" -eq 1 ]; then
    return 0
  fi
  STOPPING=1
  trap - EXIT INT TERM

  kill_tree "$WEB_PID"
  kill_tree "$API_PID"
  sleep 1
  kill_tree "$WEB_PID"
  kill_tree "$API_PID"

  rm -f "$API_PID_FILE" "$WEB_PID_FILE" "$STATE_FILE"
  echo ""
  c_info "已停止"
}

install_trap() {
  trap cleanup EXIT
  trap 'cleanup; exit 130' INT
  trap 'cleanup; exit 143' TERM
}

# 启动子进程：输出实时打到终端（带前缀）并落盘到日志文件
start_api() {
  c_info "启动后端 :$API_PORT ..."
  (
    cd "$API_DIR"
    exec env PORT="$API_PORT" HOST="$API_HOST" FRONTEND_PATH="$SCRIPT_DIR/web/dist" \
      node dist/main.js
  ) > >(sed -u "s/^/[api] /" | tee -a "$API_LOG") 2>&1 &
  API_PID=$!
  echo "$API_PID" >"$API_PID_FILE"
}

start_web_dev() {
  c_info "启动前端 dev server :$WEB_PORT ..."
  (
    cd "$WEB_DIR"
    exec env VITE_REACT_APP_SERVER_URL="http://127.0.0.1:$API_PORT" \
      bun run dev -- --port "$WEB_PORT"
  ) > >(sed -u "s/^/[web] /" | tee -a "$WEB_LOG") 2>&1 &
  WEB_PID=$!
  echo "$WEB_PID" >"$WEB_PID_FILE"
}

# 解析后端端口：显式指定优先，否则从 3000 起自动避让
resolve_api_port() {
  local candidate=""
  if [ -n "${API_PORT:-}" ]; then
    candidate="$API_PORT"
  elif [ -n "${PORT:-}" ]; then
    candidate="$PORT"
  else
    candidate="$(find_free_port 3000)" || die "3000-3020 之间没有空闲端口"
  fi

  if port_busy "$candidate"; then
    die "端口 $candidate 已被占用，请用 API_PORT 指定其他端口"
  fi
  API_PORT="$candidate"
}

# ---------------------------------------------------------------- 子命令

cmd_dev() {
  check_tools
  load_env_file

  API_HOST="${HOST:-127.0.0.1}"
  resolve_api_port
  if [ -n "${WEB_PORT:-}" ]; then
    if port_busy "$WEB_PORT"; then
      die "端口 $WEB_PORT 已被占用，请用 WEB_PORT 指定其他端口"
    fi
  else
    WEB_PORT="$(find_free_port 5173)" || die "5173-5193 之间没有空闲端口"
  fi

  mkdir -p "$LOG_DIR"
  : >"$API_LOG"
  : >"$WEB_LOG"

  ensure_server_deps
  ensure_web_deps
  ensure_prisma_clients
  build_api

  install_trap
  start_api

  if ! wait_http "http://127.0.0.1:$API_PORT/api/status" 90; then
    c_err "后端启动失败，日志末尾："
    tail -n 30 "$API_LOG" >&2
    exit 1
  fi
  c_ok "后端就绪 :$API_PORT"

  start_web_dev

  if ! wait_http "http://127.0.0.1:$WEB_PORT/" 120; then
    c_err "前端启动失败，日志末尾："
    tail -n 30 "$WEB_LOG" >&2
    exit 1
  fi
  c_ok "前端就绪 :$WEB_PORT"

  printf 'API_PORT=%s\nWEB_PORT=%s\nMODE=dev\n' "$API_PORT" "$WEB_PORT" >"$STATE_FILE"

  echo ""
  c_ok "new-api 已启动（开发模式）"
  echo "  控制台   http://127.0.0.1:$WEB_PORT"
  echo "  接口     http://127.0.0.1:$API_PORT"
  echo "  后端日志 $API_LOG"
  echo "  前端日志 $WEB_LOG"
  echo "  停止     Ctrl+C，或另开终端执行 ./start.sh stop"
  echo ""

  # 任一子进程退出都视为异常结束，交给 cleanup 收尾
  while alive "$API_PID" && alive "$WEB_PID"; do
    sleep 2
  done
}

cmd_prod() {
  check_tools
  load_env_file

  API_HOST="${HOST:-0.0.0.0}"
  resolve_api_port

  mkdir -p "$LOG_DIR"
  : >"$API_LOG"

  ensure_server_deps
  ensure_web_deps
  ensure_prisma_clients
  build_api
  build_web

  install_trap
  start_api

  if ! wait_http "http://127.0.0.1:$API_PORT/api/status" 90; then
    c_err "后端启动失败，日志末尾："
    tail -n 30 "$API_LOG" >&2
    exit 1
  fi

  printf 'API_PORT=%s\nWEB_PORT=%s\nMODE=prod\n' "$API_PORT" "$API_PORT" >"$STATE_FILE"

  echo ""
  c_ok "new-api 已启动（生产模式，前后端同源）"
  echo "  控制台   http://127.0.0.1:$API_PORT"
  echo "  后端日志 $API_LOG"
  echo "  停止     Ctrl+C，或另开终端执行 ./start.sh stop"
  echo ""

  while alive "$API_PID"; do
    sleep 2
  done
}

cmd_stop() {
  local stopped=0 pid
  for pid_file in "$WEB_PID_FILE" "$API_PID_FILE"; do
    if [ ! -f "$pid_file" ]; then
      continue
    fi
    pid="$(cat "$pid_file")"
    if alive "$pid"; then
      kill_tree "$pid"
      stopped=1
    fi
    rm -f "$pid_file"
  done
  rm -f "$STATE_FILE"
  if [ "$stopped" -eq 1 ]; then
    c_ok "已停止"
  else
    c_info "没有正在运行的实例"
  fi
}

cmd_status() {
  if [ ! -f "$STATE_FILE" ]; then
    c_info "没有记录到运行中的实例"
    return 0
  fi
  # shellcheck disable=SC1090
  . "$STATE_FILE"
  echo "模式     ${MODE:-未知}"
  echo "API 端口 ${API_PORT:-?}"
  echo "WEB 端口 ${WEB_PORT:-?}"
  if [ -f "$API_PID_FILE" ] && alive "$(cat "$API_PID_FILE")"; then
    echo "后端     运行中 (pid $(cat "$API_PID_FILE"))"
  else
    echo "后端     未运行"
  fi
  if [ -f "$WEB_PID_FILE" ] && alive "$(cat "$WEB_PID_FILE")"; then
    echo "前端     运行中 (pid $(cat "$WEB_PID_FILE"))"
  else
    echo "前端     未运行"
  fi
}

case "${1:-dev}" in
  dev)    cmd_dev ;;
  prod)   cmd_prod ;;
  stop)   cmd_stop ;;
  status) cmd_status ;;
  help|-h|--help) usage ;;
  *)      usage; exit 1 ;;
esac
