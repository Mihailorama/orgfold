#!/bin/bash
# First-run Mac launcher. See docs/setup.md and ORGFOLD-89 / ORGFOLD-131.
set -euo pipefail
umask 077

fail() { printf '%s\n' "$*" >&2; exit 1; }
[ "$(uname -s)" = Darwin ] || fail 'This setup command is for macOS.'
case "$(uname -m)" in
  arm64)
    node_arch=arm64
    tool_arch=arm64
    node_sha=ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd
    sops_sha=b97c0d434aab577dc40310e8d22ff9e45eef4c80638ab978daae9b4681c59286
    age_sha=e2020b073c44f692685a24d6abc378817eb81ffaaf49fd0531ef8565f767f2f5
    ;;
  x86_64)
    node_arch=x64
    tool_arch=amd64
    node_sha=977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7
    sops_sha=42162d5cef10b74fcf80a045a70e658d7ce6e63d6ea1be6f347e44015714468d
    age_sha=1d1e4bc66e1427edad7739ae7616157de0e79db8b6d2a1497d7d9925fb06a539
    ;;
  *) fail 'This Mac architecture is unsupported.' ;;
esac

setup_dir=${ORGFOLD_SETUP_DIR:-"$HOME/.orgfold/setup"}
mkdir -p "$setup_dir"
setup_dir=$(cd "$setup_dir" && pwd -P)
lock="$setup_dir/.prepare"
mkdir "$lock" || fail 'Orgfold setup is already preparing this Mac.'
trap 'rm -rf "$lock"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

download() {
  curl --fail --silent --show-error --location --retry 2 --proto '=https' --proto-redir '=https' \
    --connect-timeout 15 --max-time 180 "$1" --output "$2"
}

verified_download() {
  download "$1" "$2"
  printf '%s  %s\n' "$3" "$2" | shasum -a 256 -c - >/dev/null ||
    fail 'A setup download failed its integrity check. Try again.'
}

printf '%s\n' 'Getting this Mac ready for Orgfold…'

if [ "${1:-}" = --ref ]; then
  ref=${2:-}
  [[ "$ref" =~ ^[0-9a-f]{40}$ ]] || fail 'The Orgfold setup link is missing a valid release reference.'
  release=${4:-}
  if [ "${3:-}" != --version ] || ! [[ "$release" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
    fail 'The Orgfold setup link is missing a valid release version.'
  fi
  export ORGFOLD_SETUP_RELEASE="$release"
  shift 4
  checkout="$setup_dir/orgfold-$ref"
  if [ ! -f "$checkout/scripts/infra.mjs" ]; then
    [ ! -e "$checkout" ] || fail 'Could not resume the incomplete Orgfold download.'
    download "https://codeload.github.com/Mihailorama/orgfold/tar.gz/$ref" "$lock/source.tar.gz"
    mkdir "$lock/checkout"
    tar -xzf "$lock/source.tar.gz" -C "$lock/checkout" --strip-components 1
    [ -f "$lock/checkout/scripts/infra.mjs" ] || fail 'The downloaded Orgfold release is incomplete.'
    mv "$lock/checkout" "$checkout"
  fi
else
  checkout=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
fi
[ -f "$checkout/scripts/infra.mjs" ] || fail 'Open the Orgfold project or use its release setup link.'

node_version=v24.22.3
node_dir="$setup_dir/node-$node_version-$node_arch"
if ! command -v npm >/dev/null || ! node -e \
  'const [major,minor]=process.versions.node.split(".").map(Number); process.exit(major>22 || major===22 && minor>=18 ? 0 : 1)' 2>/dev/null; then
  if [ ! -x "$node_dir/bin/node" ]; then
    node_file="node-$node_version-darwin-$node_arch.tar.gz"
    verified_download "https://nodejs.org/dist/$node_version/$node_file" "$lock/node.tar.gz" "$node_sha"
    tar -xzf "$lock/node.tar.gz" -C "$lock"
    mv "$lock/${node_file%.tar.gz}" "$node_dir"
  fi
  export PATH="$node_dir/bin:$PATH"
fi

tool_dir="$setup_dir/tools-$tool_arch"
mkdir -p "$tool_dir"
export PATH="$tool_dir:$PATH"
if ! command -v sops >/dev/null; then
  verified_download "https://github.com/getsops/sops/releases/download/v3.13.3/sops-v3.13.3.darwin.$tool_arch" \
    "$lock/sops" "$sops_sha"
  chmod 700 "$lock/sops"
  mv "$lock/sops" "$tool_dir/sops"
fi
if ! command -v age-keygen >/dev/null; then
  verified_download "https://github.com/FiloSottile/age/releases/download/v1.3.2/age-v1.3.2-darwin-$tool_arch.tar.gz" \
    "$lock/age.tar.gz" "$age_sha"
  tar -xzf "$lock/age.tar.gz" -C "$lock"
  mv "$lock/age/age" "$lock/age/age-keygen" "$tool_dir/"
fi

cd "$checkout"
pnpm_version=$(node -p 'require("./package.json").packageManager.match(/^pnpm@(\d+\.\d+\.\d+)(?:\+.+)?$/)[1]')
if [ "$(pnpm --version 2>/dev/null || true)" != "$pnpm_version" ]; then
  pnpm_dir="$setup_dir/pnpm-$pnpm_version"
  if [ ! -x "$pnpm_dir/node_modules/.bin/pnpm" ]; then
    npm install --ignore-scripts --no-audit --no-fund --prefix "$pnpm_dir" "pnpm@$pnpm_version" \
      >"$setup_dir/prepare.log" 2>&1 ||
      fail "Could not prepare Orgfold. Details: $setup_dir/prepare.log"
  fi
  export PATH="$pnpm_dir/node_modules/.bin:$PATH"
fi
pnpm --filter . install --frozen-lockfile --ignore-scripts >"$setup_dir/prepare.log" 2>&1 ||
  fail "Could not prepare Orgfold. Details: $setup_dir/prepare.log"

rm -rf "$lock"
trap - EXIT HUP INT TERM
export ORGFOLD_FIRST_RUN=1
printf '%s\n' 'This Mac is ready. Let’s connect your server.'
if [ -t 0 ] || [ "$#" -gt 0 ]; then
  exec node scripts/infra.mjs "$@"
fi
# The release command may pipe this script to bash. Prompts still belong to the terminal.
exec node scripts/infra.mjs </dev/tty
