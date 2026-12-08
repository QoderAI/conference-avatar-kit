#!/usr/bin/env bash
set -euo pipefail

SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEMPLATE_DIR="$SKILL_DIR/assets/template"

if [[ ! -d "$TEMPLATE_DIR" ]]; then
  echo "❌ 未找到模板目录：$TEMPLATE_DIR" >&2
  exit 1
fi

TARGET_DIR=""
FORCE=0
START=0
PORT="43921"
NAME=""
SHORT_NAME=""
BADGE=""
ORGANIZER=""
VENUE=""
DATE_LABEL=""
WEBSITE=""
ACCENT=""
SECONDARY=""
SUBJECT_POLICY=""
EASTER_KEYWORD=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --force) FORCE=1; shift ;;
    --start) START=1; shift ;;
    --port) PORT="$2"; shift 2 ;;
    --name) NAME="$2"; shift 2 ;;
    --short-name) SHORT_NAME="$2"; shift 2 ;;
    --badge) BADGE="$2"; shift 2 ;;
    --organizer) ORGANIZER="$2"; shift 2 ;;
    --venue) VENUE="$2"; shift 2 ;;
    --date-label) DATE_LABEL="$2"; shift 2 ;;
    --website) WEBSITE="$2"; shift 2 ;;
    --accent) ACCENT="$2"; shift 2 ;;
    --secondary) SECONDARY="$2"; shift 2 ;;
    --subject-policy) SUBJECT_POLICY="$2"; shift 2 ;;
    --easter-keyword) EASTER_KEYWORD="$2"; shift 2 ;;
    -h|--help)
      echo "用法: scaffold.sh <目标目录> [--name 活动名] [--badge 标语] [--venue 地点] [--website 官网URL] [--subject-policy any|single_person] [--port 43921] [--start] [--force]"
      exit 0
      ;;
    -*)
      echo "❌ 未知参数: $1" >&2
      exit 1
      ;;
    *)
      if [[ -z "$TARGET_DIR" ]]; then
        TARGET_DIR="$1"
      else
        echo "❌ 多余的位置参数: $1" >&2
        exit 1
      fi
      shift
      ;;
  esac
done

if [[ -z "$TARGET_DIR" ]]; then
  echo "❌ 请指定目标目录，例如: bash scaffold.sh ./my-annual-gala --name \"2027 年度盛典\" --start" >&2
  exit 1
fi

if [[ -d "$TARGET_DIR" ]] && [[ -n "$(ls -A "$TARGET_DIR" 2>/dev/null || true)" ]] && [[ "$FORCE" -ne 1 ]]; then
  echo "❌ 目标目录非空：$TARGET_DIR（如需覆盖请显式传入 --force）" >&2
  exit 1
fi

mkdir -p "$TARGET_DIR"
TARGET_DIR="$(cd "$TARGET_DIR" && pwd)"
cp -R "$TEMPLATE_DIR/." "$TARGET_DIR/"

APPLY_ARGS=("$TARGET_DIR")
[[ -n "$NAME" ]] && APPLY_ARGS+=(--name "$NAME")
[[ -n "$SHORT_NAME" ]] && APPLY_ARGS+=(--short-name "$SHORT_NAME")
[[ -n "$BADGE" ]] && APPLY_ARGS+=(--badge "$BADGE")
[[ -n "$ORGANIZER" ]] && APPLY_ARGS+=(--organizer "$ORGANIZER")
[[ -n "$VENUE" ]] && APPLY_ARGS+=(--venue "$VENUE")
[[ -n "$DATE_LABEL" ]] && APPLY_ARGS+=(--date-label "$DATE_LABEL")
[[ -n "$WEBSITE" ]] && APPLY_ARGS+=(--website "$WEBSITE")
[[ -n "$ACCENT" ]] && APPLY_ARGS+=(--accent "$ACCENT")
[[ -n "$SECONDARY" ]] && APPLY_ARGS+=(--secondary "$SECONDARY")
[[ -n "$SUBJECT_POLICY" ]] && APPLY_ARGS+=(--subject-policy "$SUBJECT_POLICY")
[[ -n "$EASTER_KEYWORD" ]] && APPLY_ARGS+=(--easter-keyword "$EASTER_KEYWORD")

if [[ ${#APPLY_ARGS[@]} -gt 1 ]]; then
  node "$SKILL_DIR/scripts/apply-config.mjs" "${APPLY_ARGS[@]}"
fi

cd "$TARGET_DIR"
ADMIN_KEY="${ADMIN_KEY:-dev-local-admin-key-change-me-before-prod}" npm run build
npm run preflight

echo "✅ 独立项目已生成并完成构建自检：$TARGET_DIR"

if [[ "$START" -eq 1 ]]; then
  LOG_FILE="$TARGET_DIR/.preview-server.log"
  nohup env VENUE_PREVIEW_PORT="$PORT" npm run dev >"$LOG_FILE" 2>&1 &
  SERVER_PID=$!
  for _ in $(seq 1 30); do
    if curl -fsS "http://127.0.0.1:$PORT/join" >/dev/null 2>&1; then
      echo "🚀 本地预览服务已启动 (PID=$SERVER_PID)："
      echo "   - 导播配置台: http://127.0.0.1:$PORT/admin"
      echo "   - 现场主大屏: http://127.0.0.1:$PORT/screen"
      echo "   - 手机扫码页: http://127.0.0.1:$PORT/join"
      echo "   - 独立扫码屏: http://127.0.0.1:$PORT/qr"
      exit 0
    fi
    sleep 0.25
  done
  echo "❌ 本地预览服务启动超时，请查看日志：$LOG_FILE" >&2
  exit 1
fi
