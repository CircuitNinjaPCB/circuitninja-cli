#!/bin/sh
# Installs the CircuitNinja CLI: a standalone binary, no runtime needed.
#
#   curl -fsSL https://github.com/CircuitNinjaPCB/circuitninja-cli/releases/latest/download/install.sh | sh
#
# CIRCUITNINJA_INSTALL_DIR  where to install (default ~/.local/bin)
# CIRCUITNINJA_VERSION      a release such as 1.2.3 (default: the latest)
# CIRCUITNINJA_DOWNLOAD_URL the release address, for mirrors
#
# See docs/contract.md "Install".
set -eu

RELEASES="${CIRCUITNINJA_DOWNLOAD_URL:-https://github.com/CircuitNinjaPCB/circuitninja-cli/releases}"
INSTALL_DIR="${CIRCUITNINJA_INSTALL_DIR:-${HOME:?HOME is not set}/.local/bin}"
VERSION="${CIRCUITNINJA_VERSION:-}"
NAME=circuitninja
ALIAS=cn-cli

fail() {
	echo "circuitninja install: $*" >&2
	exit 1
}

# The whole script is read before anything runs, so a download cut short
# cannot run half of it.
main() {
	asset="$NAME-$(platform).tar.gz"
	case "$VERSION" in
	"") base="$RELEASES/latest/download" ;;
	*) base="$RELEASES/download/v${VERSION#v}" ;;
	esac

	work="$(mktemp -d)"
	trap 'rm -rf "$work"' EXIT INT TERM

	download "$base/$asset" "$work/$asset"
	download "$base/SHA256SUMS" "$work/SHA256SUMS"
	verify "$work" "$asset"
	tar -xzf "$work/$asset" -C "$work" "$NAME" || fail "$asset does not hold $NAME"
	# Run once before replacing anything: a binary that cannot start here
	# must not take the place of one that can.
	if ! "$work/$NAME" --version >"$work/check" 2>&1; then
		case "$asset" in
		*-musl.tar.gz) fail "the CLI does not start here; on Alpine it needs the C++ runtime: apk add libstdc++ libgcc. Nothing was installed." ;;
		*) fail "the CLI does not start on this machine: $(head -c 300 "$work/check"). Nothing was installed." ;;
		esac
	fi

	mkdir -p "$INSTALL_DIR" 2>/dev/null && [ -w "$INSTALL_DIR" ] ||
		fail "cannot write to $INSTALL_DIR. Choose a directory you own with CIRCUITNINJA_INSTALL_DIR=<dir>."
	# Copied next to the target, then renamed over it: a running or previous
	# binary is never left half-written.
	cp "$work/$NAME" "$INSTALL_DIR/.$NAME.new"
	chmod 755 "$INSTALL_DIR/.$NAME.new"
	mv -f "$INSTALL_DIR/.$NAME.new" "$INSTALL_DIR/$NAME"
	ln -sf "$NAME" "$INSTALL_DIR/$ALIAS"

	echo "Installed $INSTALL_DIR/$NAME (also as $ALIAS)."
	case ":${PATH:-}:" in
	*":$INSTALL_DIR:"*) ;;
	*)
		echo "$INSTALL_DIR is not on your PATH. Add it to your shell profile:"
		echo "  export PATH=\"$INSTALL_DIR:\$PATH\""
		;;
	esac
	echo "Next: $NAME +login"
}

platform() {
	system="$(uname -s)"
	machine="$(uname -m)"
	case "$machine" in
	x86_64 | amd64) arch=x64 ;;
	aarch64 | arm64) arch=arm64 ;;
	*) fail "no build for the $machine processor ($system). See https://github.com/CircuitNinjaPCB/circuitninja-cli for other ways to install." ;;
	esac
	case "$system" in
	Linux)
		if is_musl; then echo "linux-$arch-musl"; else echo "linux-$arch"; fi
		;;
	Darwin)
		# A shell under Rosetta reports x86_64 on Apple silicon.
		if [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then
			arch=arm64
		fi
		echo "darwin-$arch"
		;;
	*) fail "no build for $system. See https://github.com/CircuitNinjaPCB/circuitninja-cli for other ways to install." ;;
	esac
}

is_musl() {
	ldd --version 2>&1 | grep -qi musl && return 0
	for loader in /lib/ld-musl-*; do
		[ -e "$loader" ] && return 0
	done
	return 1
}

download() {
	if command -v curl >/dev/null 2>&1; then
		curl -fsSL --retry 3 -o "$2" "$1" || fail "cannot download $1"
	elif command -v wget >/dev/null 2>&1; then
		wget -q -O "$2" "$1" || fail "cannot download $1"
	else
		fail "neither curl nor wget is installed"
	fi
}

verify() {
	expected="$(awk -v name="$2" '$2 == name || $2 == "*" name { print $1 }' "$1/SHA256SUMS")"
	[ -n "$expected" ] || fail "SHA256SUMS lists no checksum for $2"
	if command -v sha256sum >/dev/null 2>&1; then
		actual="$(sha256sum "$1/$2" | awk '{ print $1 }')"
	elif command -v shasum >/dev/null 2>&1; then
		actual="$(shasum -a 256 "$1/$2" | awk '{ print $1 }')"
	else
		fail "no SHA-256 tool (sha256sum or shasum) to check the download"
	fi
	[ "$actual" = "$expected" ] || fail "checksum mismatch for $2: the download is damaged or was altered. Nothing was installed."
}

main
