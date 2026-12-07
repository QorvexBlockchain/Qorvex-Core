#!/usr/bin/env bash
#
# Publish the three QORVEX repositories to the QorvexBlockchain organisation.
#
# This script NEVER force-pushes and never rewrites history. It:
#   1. creates the repositories if they do not exist;
#   2. pushes the core repository as-is;
#   3. uses `git subtree split` to publish apps/explorer and apps/wallet as standalone
#      repositories with real (not fabricated) history.
#
# Requirements:
#   - GitHub CLI installed (https://cli.github.com)
#   - you are logged in:            gh auth login
#   - git is configured for gh:     gh auth setup-git
#   - your account can create repos in the QorvexBlockchain organisation
#
# Usage:
#   bash scripts/publish-repos.sh --check     # print what would happen, change nothing
#   bash scripts/publish-repos.sh
#
set -euo pipefail

ORG="${ORG:-QorvexBlockchain}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CHECK=0
[ "${1:-}" = "--check" ] && CHECK=1

info() { printf '\033[36m%s\033[0m\n' "$*"; }
warn() { printf '\033[33m%s\033[0m\n' "$*"; }
fail() { printf '\033[31m%s\033[0m\n' "$*" >&2; exit 1; }

# Find gh even when its directory is missing from this shell's PATH (common on Windows
# right after installing it, because the running terminal keeps its old environment).
GH="$(command -v gh 2>/dev/null || true)"
if [ -z "$GH" ]; then
  for candidate in \
    "/c/Program Files/GitHub CLI/gh.exe" \
    "/c/Program Files (x86)/GitHub CLI/gh.exe" \
    "${LOCALAPPDATA:-}/GitHubCLI/bin/gh.exe" \
    /opt/homebrew/bin/gh /usr/local/bin/gh /usr/bin/gh; do
    if [ -x "$candidate" ]; then GH="$candidate"; break; fi
  done
fi
[ -n "$GH" ] || fail "GitHub CLI (gh) is not installed. Install it from https://cli.github.com, then run: gh auth login"
info "using gh: $GH"

if ! "$GH" auth status >/dev/null 2>&1; then
  cat >&2 <<'EOF'
Not signed in to GitHub.

Run these two commands yourself (the browser flow needs you):

    gh auth login --hostname github.com --git-protocol https --web
    gh auth setup-git

Then re-run: bash scripts/publish-repos.sh
EOF
  exit 1
fi

if ! "$GH" api "orgs/$ORG" >/dev/null 2>&1; then
  warn "Cannot see the organisation '$ORG' with this account."
  warn "Create it at https://github.com/organizations/plan (free), make sure you are an owner,"
  warn "then re-run. Or set ORG=your-username to publish under your account instead."
  exit 1
fi

cd "$ROOT"

ensure_repo() {
  local name="$1" description="$2"
  if "$GH" repo view "$ORG/$name" >/dev/null 2>&1; then
    info "repository $ORG/$name already exists — will push, not overwrite"
  elif [ "$CHECK" -eq 1 ]; then
    info "would create $ORG/$name ($description)"
  else
    info "creating $ORG/$name"
    "$GH" repo create "$ORG/$name" --public --description "$description"
  fi
}

push_branch() {
  local remote_url="$1" branch="$2" target="$3"
  if [ "$CHECK" -eq 1 ]; then
    info "would push $branch -> $remote_url ($target)"
    return
  fi
  git push "$remote_url" "$branch:$target"
}

# ---------------------------------------------------------------- core repo
ensure_repo "Qorvex-Core" "QORVEX Layer 1 node: post-quantum signatures, BFT consensus, no mining"
if ! git remote get-url origin >/dev/null 2>&1; then
  if [ "$CHECK" -eq 1 ]; then
    info "would add origin https://github.com/$ORG/Qorvex-Core.git and push main"
  else
    git remote add origin "https://github.com/$ORG/Qorvex-Core.git"
    git push -u origin HEAD:main
  fi
else
  info "origin already configured: $(git remote get-url origin)"
  push_branch "$(git remote get-url origin)" HEAD main
fi

# ------------------------------------------------------------ explorer repo
ensure_repo "Qorvex-Explorer" "QORVEX block explorer — static site, GitHub Pages ready"
if [ "$CHECK" -eq 1 ]; then
  info "would subtree-split apps/explorer and push it to $ORG/Qorvex-Explorer main"
else
  git subtree split --prefix apps/explorer -b qorvex-explorer-publish >/dev/null
  push_branch "https://github.com/$ORG/Qorvex-Explorer.git" qorvex-explorer-publish main
fi

# -------------------------------------------------------------- wallet repo
ensure_repo "Qorvex-Wallet" "QORVEX browser wallet — ML-DSA-65 keys generated locally, test coins only"
if [ "$CHECK" -eq 1 ]; then
  info "would subtree-split apps/wallet and push it to $ORG/Qorvex-Wallet main"
else
  git subtree split --prefix apps/wallet -b qorvex-wallet-publish >/dev/null
  push_branch "https://github.com/$ORG/Qorvex-Wallet.git" qorvex-wallet-publish main
fi

info "done."
info "Explorer Pages URL (after enabling Pages with 'GitHub Actions' as the source):"
info "  https://$(echo "$ORG" | tr '[:upper:]' '[:lower:]').github.io/Qorvex-Explorer/"
