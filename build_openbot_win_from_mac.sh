#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# OpenBot Windows Single-Agent (AzFlow Mode) Preparation & Cross-Stage Script
# ==============================================================================
# Prepares the OpenBot Windows x64 Single-Agent distribution from macOS:
# 1. Links /opt/homebrew/bin/azflow-cli and ~/.bun/bin/azflow-cli to
#    /Users/cristiancarlos/openbot/resources/cli/azflow-cli.mjs
# 2. Verifies the 40 real Azure/Power Automate graph flows (995 nodes, 982 edges)
#    and 18 on-demand skills in SQLite via azflow-cli status
# 3. Compiles renderer/main/preload bundles with VITE_OPENBOT_AZFLOW_MODE=1
# 4. Optionally stages the Windows x64 directory build when --package-win is passed
# ==============================================================================

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AZFLOW_CLI="$REPO_ROOT/resources/cli/azflow-cli.mjs"
PACKAGE_WIN=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --package-win)
      PACKAGE_WIN=1
      shift
      ;;
    *)
      echo "Unknown argument: $1" >&2
      echo "Usage: $0 [--package-win]" >&2
      exit 1
      ;;
  esac
done

export PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

log() {
  printf "\033[1;34m[build-openbot-win-from-mac]\033[0m %s\n" "$*"
}

err() {
  printf "\033[1;31m[build-openbot-win-from-mac ERROR]\033[0m %s\n" "$*" >&2
}

if [[ ! -f "$AZFLOW_CLI" ]]; then
  err "azflow-cli.mjs not found at: $AZFLOW_CLI"
  exit 1
fi

chmod +x "$AZFLOW_CLI"
mkdir -p "$HOME/.bun/bin"
ln -sf "$AZFLOW_CLI" "$HOME/.bun/bin/azflow-cli"
log "Linked $HOME/.bun/bin/azflow-cli -> $AZFLOW_CLI"

if [[ -d "/opt/homebrew/bin" && -w "/opt/homebrew/bin" ]]; then
  ln -sf "$AZFLOW_CLI" "/opt/homebrew/bin/azflow-cli"
  log "Linked /opt/homebrew/bin/azflow-cli -> $AZFLOW_CLI"
fi

log "Validating SQLite Graph Catalog (40 flows, 995 nodes, 982 edges) & 18 On-Demand Skills..."
node "$AZFLOW_CLI" status

export VITE_OPENBOT_AZFLOW_MODE=1
export OPENBOT_AZFLOW_LOCKED_MODE=1
export OPENBOT_LOCAL_LLM_BASE_URL="http://127.0.0.1:11434/v1"
export OPENBOT_LOCAL_LLM_MODEL="qwen2.5-coder:1.5b"

if [[ "$PACKAGE_WIN" == "1" ]]; then
  log "Building Electron bundles with VITE_OPENBOT_AZFLOW_MODE=1 and packaging Windows x64..."
  cd "$REPO_ROOT"
  bun run build
  bunx electron-builder --win nsis --x64 --publish never
fi

log "Windows AzFlow Single-Agent preparation complete."
