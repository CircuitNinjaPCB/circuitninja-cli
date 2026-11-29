#!/bin/sh
# Installs from a built release with its own install.sh, as `curl | sh` does,
# and checks that this machine got the expected platform's binary and that it
# runs. Used by the Release workflow on each platform.
#
#   scripts/smoke-install.sh <release-dir> <platform>
set -eu
release="$1"
platform="$2"
work="$(mktemp -d)"

# Port 0: the system picks a free one, and the server names it.
python3 -u -m http.server 0 --bind 127.0.0.1 --directory "$release" >"$work/server.log" 2>&1 &
server=$!
trap 'kill "$server" 2>/dev/null || true; rm -rf "$work"' EXIT
port=""
for _ in 1 2 3 4 5 6 7 8 9 10; do
	port="$(sed -n 's/.* port \([0-9][0-9]*\).*/\1/p' "$work/server.log" | head -n 1)"
	[ -n "$port" ] && break
	sleep 1
done
[ -n "$port" ] || { cat "$work/server.log" >&2; exit 1; }

export HOME="$work/home"
mkdir -p "$HOME"
curl -fsSL "http://127.0.0.1:$port/latest/download/install.sh" |
	CIRCUITNINJA_DOWNLOAD_URL="http://127.0.0.1:$port" sh

bin="$HOME/.local/bin"
"$bin/cn-cli" --version --json
[ -L "$bin/cn-cli" ]

tar -xzf "$release/latest/download/circuitninja-$platform.tar.gz" -C "$work" circuitninja
sum() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | awk '{ print $1 }'; }
[ "$(sum "$bin/circuitninja")" = "$(sum "$work/circuitninja")" ] || {
	echo "installed binary is not circuitninja-$platform" >&2
	exit 1
}
echo "ok: circuitninja-$platform"
