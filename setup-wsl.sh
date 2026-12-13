#!/usr/bin/env bash
set -euo pipefail

if ! grep -qi microsoft /proc/version; then
  echo "Run this script from a WSL distribution."
  exit 1
fi

if ! command -v curl >/dev/null 2>&1; then
  echo "curl is required. Install it with: sudo apt-get update && sudo apt-get install -y curl"
  exit 1
fi

export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
if [ ! -s "$NVM_DIR/nvm.sh" ]; then
  nvm_installer="$(mktemp)"
  curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh -o "$nvm_installer"
  expected_sha256="2d8359a64a3cb07c02389ad88ceecd43f2fa469c06104f92f98df5b6f315275f"
  actual_sha256="$(sha256sum "$nvm_installer" | awk '{print $1}')"
  if [ "$actual_sha256" != "$expected_sha256" ]; then
    rm -f "$nvm_installer"
    echo "nvm installer checksum mismatch."
    exit 1
  fi
  PROFILE=/dev/null bash "$nvm_installer"
  rm -f "$nvm_installer"
fi

# nvm is a shell function, so load it for this script explicitly.
. "$NVM_DIR/nvm.sh"
nvm install 22
nvm alias default 22

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd "$repo_root"

if [ -f package-lock.json ]; then
  npm ci --ignore-scripts
  npm rebuild esbuild
else
  npm install
fi

echo "WSL development environment is ready."
echo "Node: $(node --version)"
echo "npm:  $(npm --version)"
echo "Project: $repo_root"
echo "Open this folder in VS Code from WSL with: code ."
