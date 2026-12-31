#!/usr/bin/env bash
set -euo pipefail

# Locate a Node.js >= 22 binary (prefer Antigravity's bundled agy-node for GUI reliability)
find_node() {
  if [[ -n "${ANTIGRAVITY_NODE_PATH:-}" && -x "${ANTIGRAVITY_NODE_PATH}" ]]; then
    printf '%s\n' "${ANTIGRAVITY_NODE_PATH}"
    return 0
  fi
  local agy_mac="$HOME/Library/Application Support/Antigravity/bin/agy-node"
  if [[ -x "$agy_mac" ]]; then
    printf '%s\n' "$agy_mac"
    return 0
  fi
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  for candidate in /opt/homebrew/bin/node /usr/local/bin/node "$HOME"/.nvm/versions/node/v2*/bin/node; do
    if [[ -x "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  echo "agy-feishu: could not locate a Node.js >= 22 binary" >&2
  exit 1
}

NODE_BIN="$(find_node)"
exec "$NODE_BIN" --no-warnings=ExperimentalWarning "$@"
