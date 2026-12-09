#!/usr/bin/env bash
# One command to publish the current project to GitHub.
# Requires GitHub CLI authorization once: gh auth login
set -euo pipefail

cd "$(dirname "$0")"

if ! command -v gh >/dev/null 2>&1; then
  echo "GitHub CLI not found. Install it first (macOS): brew install gh"
  exit 1
fi

if ! gh auth status >/dev/null 2>&1; then
  echo "GitHub CLI is not authorized. Run this once, then repeat this script:"
  echo "  gh auth login"
  exit 1
fi

git branch -M main
if ! git remote get-url origin >/dev/null 2>&1; then
  git remote add origin https://github.com/TimaLivanov/SpotTrade.git
fi

git add -A
if git diff --cached --quiet; then
  echo "Nothing new to commit."
else
  git commit -m "Update spot trading platform"
fi

git push -u origin main
echo "Pushed to https://github.com/TimaLivanov/SpotTrade.git"
