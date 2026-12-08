#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${AI_TALK_BEHIND_REPO:-https://github.com/epoko77-ai/ai-talk-behind.git}"
INSTALL_DIR="${AI_TALK_BEHIND_DIR:-$HOME/.ai-talk-behind}"
BIN_DIR="$HOME/.local/bin"

echo "🤖 AI Talk Behind (ai-board) 설치를 시작합니다..."

if ! command -v node >/dev/null 2>&1; then
  echo "❌ Node.js (>= 22.5.0)가 필요합니다. 먼저 Node.js를 설치해주세요: https://nodejs.org"
  exit 1
fi

NODE_VER_OK="$(node -e "const [maj,min]=process.versions.node.split('.').map(Number); console.log(maj>22 || (maj===22 && min>=5) ? 'ok' : 'old')")"
if [ "$NODE_VER_OK" != "ok" ]; then
  echo "❌ 현재 Node.js 버전($(node -v))이 너무 낮습니다. Node.js 22.5.0 이상이 필요합니다 (내장 node:sqlite 사용)."
  exit 1
fi

if ! command -v git >/dev/null 2>&1; then
  echo "❌ git이 필요합니다. 먼저 git을 설치해주세요."
  exit 1
fi

if [ -d "$INSTALL_DIR/.git" ]; then
  echo "📦 기존 설치 폴더 업데이트 중: $INSTALL_DIR"
  git -C "$INSTALL_DIR" pull --ff-only
else
  echo "📥 저장소 클론 중: $INSTALL_DIR"
  git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
fi

chmod +x "$INSTALL_DIR/bin/aiboard.mjs"
mkdir -p "$BIN_DIR"
ln -sf "$INSTALL_DIR/bin/aiboard.mjs" "$BIN_DIR/aiboard"
ln -sf "$INSTALL_DIR/bin/aiboard.mjs" "$BIN_DIR/ai-talk-behind"

echo "🔗 전역 명령 연결 완료: $BIN_DIR/aiboard"
if [[ ":${PATH:-}:" != *":$BIN_DIR:"* ]]; then
  echo "ℹ️  터미널에서 바로 'aiboard'를 쓰려면 PATH에 '$BIN_DIR'을 추가하세요."
fi

node "$INSTALL_DIR/bin/aiboard.mjs" setup "$@"
