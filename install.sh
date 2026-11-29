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
	staged=""
	trap 'cleanup' EXIT
	trap 'cleanup; exit 130' INT
	trap 'cleanup; exit 143' TERM

	download "$base/$asset" "$work/$asset"
	download "$base/SHA256SUMS" "$work/SHA256SUMS"
	verify "$work" "$asset"
	tar -xzf "$work/$asset" -C "$work" "$NAME" || fail "$asset does not hold $NAME"

	mkdir -p "$INSTALL_DIR" 2>/dev/null && [ -w "$INSTALL_DIR" ] ||
		fail "cannot write to $INSTALL_DIR. Choose a directory you own with CIRCUITNINJA_INSTALL_DIR=<dir>."
	INSTALL_DIR="$(cd "$INSTALL_DIR" && pwd)"
	# Staged beside the target, where it must be able to run anyway (a /tmp
	# mounted noexec does not matter), and run once there: only a binary that
	# starts replaces the previous one, by rename, so neither is left
	# half-written.
	staged="$INSTALL_DIR/.$NAME.new"
	cp "$work/$NAME" "$staged"
	chmod 755 "$staged"
	check "$staged" "$asset"
	mv -f "$staged" "$INSTALL_DIR/$NAME"
	staged=""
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

cleanup() {
	rm -rf "$work"
	if [ -n "$staged" ]; then rm -f "$staged"; fi
}

# Runs the new binary once; says why when it cannot start here.
check() {
	status=0
	"$1" --version >"$work/check" 2>&1 || status=$?
	[ "$status" -eq 0 ] && return 0
	if [ "$status" -gt 128 ]; then
		fail "the CLI stopped at start (signal $((status - 128))): this build does not run on this processor. Nothing was installed."
	fi
	if grep -qE "Error loading shared library|Error relocating" "$work/check"; then
		case "$2" in
		*-musl*) fail "the CLI needs the C++ runtime here; on Alpine: apk add libstdc++ libgcc. Nothing was installed." ;;
		esac
	fi
	fail "the CLI does not start on this machine: $(head -c 300 "$work/check"). Nothing was installed."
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
		libc=""
		if is_musl; then libc=-musl; fi
		echo "linux-$arch$libc$(baseline Linux "$arch")"
		;;
	Darwin)
		# A shell under Rosetta reports x86_64 on Apple silicon.
		if [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then
			arch=arm64
		fi
		echo "darwin-$arch$(baseline Darwin "$arch")"
		;;
	*) fail "no build for $system. See https://github.com/CircuitNinjaPCB/circuitninja-cli for other ways to install." ;;
	esac
}

# "-baseline" for an x64 processor without AVX2, which the default build needs.
baseline() {
	[ "$2" = x64 ] || return 0
	case "$1" in
	Linux) grep -q avx2 /proc/cpuinfo 2>/dev/null && return 0 ;;
	Darwin) sysctl -n machdep.cpu.leaf7_features 2>/dev/null | grep -q AVX2 && return 0 ;;
	esac
	echo -baseline
}

# musl only when the C library is musl: a glibc system may carry musl's
# loader too.
is_musl() {
	getconf GNU_LIBC_VERSION >/dev/null 2>&1 && return 1
	ldd --version 2>&1 | grep -qiE "gnu libc|glibc" && return 1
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
	[ "$actual" = "$expected" ] || fail "checksum mismatch for $2: the download is damaged. Nothing was installed."
}

main
