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

# A free port the system picks; the server is ready once it answers.
port="$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
python3 -m http.server "$port" --bind 127.0.0.1 --directory "$release" >"$work/server.log" 2>&1 &
server=$!
trap 'kill "$server" 2>/dev/null || true; rm -rf "$work"' EXIT
ready=""
for _ in $(seq 1 30); do
	if curl -fsS -o /dev/null "http://127.0.0.1:$port/latest/download/SHA256SUMS" 2>/dev/null; then
		ready=1
		break
	fi
	sleep 1
done
[ -n "$ready" ] || {
	echo "the release server did not start" >&2
	cat "$work/server.log" >&2
	exit 1
}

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
