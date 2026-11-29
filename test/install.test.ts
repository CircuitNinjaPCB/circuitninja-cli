/**
 * install.sh, run as `curl … | sh` runs it: read by `sh` from standard input,
 * against a release served from a local directory. See docs/contract.md
 * "Install".
 */
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assertReleaseDir, buildRelease, type Platform } from "../scripts/release";
import packageJson from "../package.json";

const SCRIPT = join(import.meta.dir, "..", "install.sh");
const homes: string[] = [];

afterEach(async () => {
	for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

type Release = { url: string; requests: string[]; stop: () => void };

/** A release whose assets are fake binaries that print which asset they are. */
type ReleaseOptions = {
	/** An asset served with a byte appended, so its checksum no longer matches. */
	corrupt?: string;
	/** The fake binary's script, instead of one that prints its asset. */
	binary?: string;
	/** Writes SHA256SUMS from its proper lines. */
	sums?: (lines: string[]) => string;
};

async function serveRelease(root: string, assets: string[], options: ReleaseOptions = {}): Promise<Release> {
	const files = new Map<string, Buffer>();
	const sums: string[] = [];
	for (const asset of assets) {
		const stage = join(root, "stage", asset);
		await mkdir(stage, { recursive: true });
		const binary = join(stage, "circuitninja");
		await writeFile(binary, `#!/bin/sh\n${options.binary ?? `echo "${asset} $*"`}\n`);
		await chmod(binary, 0o755);
		const archive = join(root, `${asset}.tar.gz`);
		const tar = Bun.spawnSync(["tar", "-czf", archive, "-C", stage, "circuitninja"]);
		if (tar.exitCode !== 0) throw new Error(tar.stderr.toString());
		const bytes = await readFile(archive);
		const name = `${asset}.tar.gz`;
		files.set(name, name === options.corrupt ? Buffer.concat([bytes, Buffer.from("x")]) : bytes);
		sums.push(`${createHash("sha256").update(bytes).digest("hex")}  ${name}`);
	}
	files.set("SHA256SUMS", Buffer.from(options.sums ? options.sums(sums) : `${sums.join("\n")}\n`));
	const requests: string[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request) {
			const path = new URL(request.url).pathname;
			requests.push(path);
			const match = /^\/(?:latest\/download|download\/v[^/]+)\/([^/]+)$/.exec(path);
			const body = match ? files.get(match[1] ?? "") : undefined;
			return body ? new Response(body) : new Response("not found", { status: 404 });
		},
	});
	return { url: `http://127.0.0.1:${server.port}`, requests, stop: () => server.stop(true) };
}

/** Commands that stand in for the system's, so a test can play another platform. */
async function shims(dir: string, commands: Record<string, string>): Promise<string> {
	await mkdir(dir, { recursive: true });
	for (const [name, body] of Object.entries(commands)) {
		await writeFile(join(dir, name), `#!/bin/sh\n${body}\n`);
		await chmod(join(dir, name), 0o755);
	}
	return dir;
}

const fakeUname = (system: string, machine: string) =>
	`case "$1" in -s) echo ${system} ;; -m) echo ${machine} ;; *) echo ${system} ;; esac`;

/**
 * A PATH holding only the named system commands, for a system that lacks the
 * others.
 */
async function toolbox(dir: string, commands: string[]): Promise<string> {
	await mkdir(dir, { recursive: true });
	for (const command of commands) {
		const real = Bun.which(command);
		if (!real) throw new Error(`${command} is not installed here`);
		await symlink(real, join(dir, command));
	}
	return dir;
}

/** What install.sh calls besides curl, wget and the SHA-256 tools. */
const BASE_COMMANDS = ["sh", "uname", "grep", "awk", "tar", "gzip", "mktemp", "rm", "mkdir", "cp", "chmod", "mv", "ln", "head", "cat"];

const SH = Bun.which("sh") ?? "/bin/sh";

async function install(env: Record<string, string>, shimDir?: string, options: { onlyPath?: string } = {}) {
	const script = await readFile(SCRIPT);
	const path = [shimDir, options.onlyPath ?? process.env.PATH].filter(Boolean).join(":");
	// Asynchronous: the release is served from this process, which must keep
	// answering while the script downloads.
	const run = Bun.spawn([SH], { stdin: script, stdout: "pipe", stderr: "pipe", env: { PATH: path, ...env } });
	const [status, stdout, stderr] = await Promise.all([run.exited, new Response(run.stdout).text(), new Response(run.stderr).text()]);
	return { status, stdout, stderr };
}

async function setup() {
	const home = await mkdtemp(join(tmpdir(), "circuitninja-install-"));
	homes.push(home);
	return home;
}

const MUSL_LDD = "echo 'musl libc (x86_64)' >&2; exit 1";

/** macOS's sysctl: whether the shell runs under Rosetta. */
const fakeSysctl = (translated: 0 | 1) => `case "$2" in sysctl.proc_translated) echo ${translated} ;; *) exit 1 ;; esac`;

const linuxX64 = (dir: string) => shims(dir, { uname: fakeUname("Linux", "x86_64"), ldd: "echo 'ldd (GNU libc) 2.40'" });

test("installs the binary and the cn-cli link into ~/.local/bin, and prints the full path", async () => {
	const home = await setup();
	const release = await serveRelease(home, ["circuitninja-linux-x64"]);
	try {
		const result = await install({ HOME: home, CIRCUITNINJA_DOWNLOAD_URL: release.url }, await linuxX64(join(home, "shims")));
		expect(result.stderr).toBe("");
		expect(result.status).toBe(0);
		const bin = join(home, ".local", "bin");
		expect(result.stdout).toContain(join(bin, "circuitninja"));
		const run = Bun.spawnSync([join(bin, "circuitninja"), "--version"]);
		expect(run.stdout.toString()).toBe("circuitninja-linux-x64 --version\n");
		expect((await lstat(join(bin, "cn-cli"))).isSymbolicLink()).toBe(true);
		expect(await readlink(join(bin, "cn-cli"))).toBe("circuitninja");
		expect(release.requests).toContain("/latest/download/circuitninja-linux-x64.tar.gz");
	} finally {
		release.stop();
	}
});

test("a directory off PATH gets the line that adds it", async () => {
	const home = await setup();
	const release = await serveRelease(home, ["circuitninja-linux-x64"]);
	try {
		const result = await install({ HOME: home, CIRCUITNINJA_DOWNLOAD_URL: release.url }, await linuxX64(join(home, "shims")));
		expect(result.stdout).toContain(`export PATH="${join(home, ".local", "bin")}:$PATH"`);
	} finally {
		release.stop();
	}
});

test("CIRCUITNINJA_INSTALL_DIR and CIRCUITNINJA_VERSION choose where and which release", async () => {
	const home = await setup();
	const release = await serveRelease(home, ["circuitninja-linux-x64"]);
	const dir = join(home, "tools");
	try {
		const result = await install(
			{ HOME: home, CIRCUITNINJA_DOWNLOAD_URL: release.url, CIRCUITNINJA_INSTALL_DIR: dir, CIRCUITNINJA_VERSION: "1.2.3" },
			await linuxX64(join(home, "shims"))
		);
		expect(result.status).toBe(0);
		expect(release.requests).toContain("/download/v1.2.3/circuitninja-linux-x64.tar.gz");
		expect(release.requests).toContain("/download/v1.2.3/SHA256SUMS");
		expect(Bun.spawnSync([join(dir, "circuitninja")]).exitCode).toBe(0);
	} finally {
		release.stop();
	}
});

test("each platform gets its own binary", async () => {
	const cases: { asset: string; uname: string; ldd?: string; sysctl?: string; getconf?: string }[] = [
		{ uname: fakeUname("Linux", "aarch64"), ldd: "echo 'ldd (GNU libc) 2.40'", asset: "circuitninja-linux-arm64" },
		{ uname: fakeUname("Linux", "x86_64"), getconf: "exit 1", ldd: MUSL_LDD, asset: "circuitninja-linux-x64-musl" },
		// A glibc system with musl's tools installed is still glibc.
		{ uname: fakeUname("Linux", "x86_64"), getconf: "echo glibc 2.40", ldd: MUSL_LDD, asset: "circuitninja-linux-x64" },
		{ uname: fakeUname("Darwin", "arm64"), asset: "circuitninja-darwin-arm64" },
		{ uname: fakeUname("Darwin", "x86_64"), sysctl: fakeSysctl(0), asset: "circuitninja-darwin-x64" },
		// A shell under Rosetta reports x86_64 on Apple silicon.
		{ uname: fakeUname("Darwin", "x86_64"), sysctl: fakeSysctl(1), asset: "circuitninja-darwin-arm64" },
	];
	for (const [index, { asset, ...commands }] of cases.entries()) {
		const home = await setup();
		const release = await serveRelease(home, [asset]);
		try {
			const result = await install({ HOME: home, CIRCUITNINJA_DOWNLOAD_URL: release.url }, await shims(join(home, `shims-${index}`), Object.fromEntries(Object.entries(commands).filter(([, body]) => body !== undefined)) as Record<string, string>));
			expect({ asset, status: result.status, stderr: result.stderr }).toEqual({ asset, status: 0, stderr: "" });
			expect(Bun.spawnSync([join(home, ".local", "bin", "circuitninja")]).stdout.toString()).toStartWith(asset);
		} finally {
			release.stop();
		}
	}
});

test("an unsupported platform exits non-zero and names it", async () => {
	const home = await setup();
	const result = await install({ HOME: home, CIRCUITNINJA_DOWNLOAD_URL: "http://127.0.0.1:9" }, await shims(join(home, "shims"), { uname: fakeUname("FreeBSD", "amd64") }));
	expect(result.status).not.toBe(0);
	expect(result.stderr).toContain("FreeBSD");
});

test("a checksum mismatch installs nothing and keeps the previous binary", async () => {
	const home = await setup();
	const bin = join(home, ".local", "bin");
	await mkdir(bin, { recursive: true });
	await writeFile(join(bin, "circuitninja"), "previous");
	const release = await serveRelease(home, ["circuitninja-linux-x64"], { corrupt: "circuitninja-linux-x64.tar.gz" });
	try {
		const result = await install({ HOME: home, CIRCUITNINJA_DOWNLOAD_URL: release.url }, await linuxX64(join(home, "shims")));
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("checksum");
		expect(await readFile(join(bin, "circuitninja"), "utf8")).toBe("previous");
	} finally {
		release.stop();
	}
});

test("a failed download exits non-zero and keeps the previous binary", async () => {
	const home = await setup();
	const bin = join(home, ".local", "bin");
	await mkdir(bin, { recursive: true });
	await writeFile(join(bin, "circuitninja"), "previous");
	const release = await serveRelease(home, ["circuitninja-darwin-arm64"]);
	try {
		const result = await install({ HOME: home, CIRCUITNINJA_DOWNLOAD_URL: release.url }, await linuxX64(join(home, "shims")));
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("circuitninja-linux-x64.tar.gz");
		expect(await readFile(join(bin, "circuitninja"), "utf8")).toBe("previous");
	} finally {
		release.stop();
	}
});

test("running it again replaces the installed binary", async () => {
	const home = await setup();
	const bin = join(home, ".local", "bin");
	await mkdir(bin, { recursive: true });
	await writeFile(join(bin, "circuitninja"), "previous");
	const release = await serveRelease(home, ["circuitninja-linux-x64"]);
	try {
		const shimDir = await linuxX64(join(home, "shims"));
		expect((await install({ HOME: home, CIRCUITNINJA_DOWNLOAD_URL: release.url }, shimDir)).status).toBe(0);
		expect((await install({ HOME: home, CIRCUITNINJA_DOWNLOAD_URL: release.url }, shimDir)).status).toBe(0);
		expect(Bun.spawnSync([join(bin, "cn-cli"), "x"]).stdout.toString()).toBe("circuitninja-linux-x64 x\n");
	} finally {
		release.stop();
	}
});

test("a directory the user cannot write fails with its name, without sudo", async () => {
	const home = await setup();
	const locked = join(home, "locked");
	await mkdir(locked, { mode: 0o555 });
	const release = await serveRelease(home, ["circuitninja-linux-x64"]);
	try {
		const result = await install(
			{ HOME: home, CIRCUITNINJA_DOWNLOAD_URL: release.url, CIRCUITNINJA_INSTALL_DIR: join(locked, "bin") },
			await linuxX64(join(home, "shims"))
		);
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain(join(locked, "bin"));
		expect(result.stderr + result.stdout).not.toContain("sudo ");
	} finally {
		release.stop();
		await chmod(locked, 0o755);
	}
});

/** Serves a release directory built by scripts/release.ts. */
function serveDirectory(dir: string): Release {
	const requests: string[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request) {
			const path = new URL(request.url).pathname;
			requests.push(path);
			const match = /^\/latest\/download\/([^/]+)$/.exec(path);
			const file = match ? Bun.file(join(dir, match[1] ?? "")) : undefined;
			return file && (await file.exists()) ? new Response(file) : new Response("not found", { status: 404 });
		},
	});
	return { url: `http://127.0.0.1:${server.port}`, requests, stop: () => server.stop(true) };
}

const hostPlatform = `${process.platform}-${process.arch}` as Platform;

test("the release built for this machine installs with its own install.sh and runs", async () => {
	const home = await setup();
	const out = join(home, "release");
	await buildRelease(out, [hostPlatform]);
	const release = serveDirectory(out);
	try {
		// The script as published in the release, read from standard input.
		const script = await readFile(join(out, "install.sh"));
		const child = Bun.spawn([SH], {
			stdin: script,
			stdout: "pipe",
			stderr: "pipe",
			env: { PATH: process.env.PATH ?? "", HOME: home, CIRCUITNINJA_DOWNLOAD_URL: release.url },
		});
		const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
		expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
		const installed = Bun.spawnSync([join(home, ".local", "bin", "cn-cli"), "--version", "--json"], { env: { HOME: home } });
		expect(JSON.parse(installed.stdout.toString())).toEqual({ version: packageJson.version });
		expect(release.requests).toContain(`/latest/download/circuitninja-${hostPlatform}.tar.gz`);
	} finally {
		release.stop();
	}
}, 60_000);

test("a binary that does not start here is not installed, and on musl the script names the missing runtime", async () => {
	const home = await setup();
	const bin = join(home, ".local", "bin");
	await mkdir(bin, { recursive: true });
	await writeFile(join(bin, "circuitninja"), "previous");
	// As musl's loader words a missing library.
	const release = await serveRelease(home, ["circuitninja-linux-x64-musl"], {
		binary: "echo 'Error loading shared library libstdc++.so.6: No such file or directory' >&2; exit 127",
	});
	try {
		const shimDir = await shims(join(home, "shims"), { uname: fakeUname("Linux", "x86_64"), getconf: "exit 1", ldd: MUSL_LDD });
		const result = await install({ HOME: home, CIRCUITNINJA_DOWNLOAD_URL: release.url }, shimDir);
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("apk add libstdc++ libgcc");
		expect(await readFile(join(bin, "circuitninja"), "utf8")).toBe("previous");
		expect(await Bun.file(join(bin, ".circuitninja.new")).exists()).toBe(false);
	} finally {
		release.stop();
	}
});

test("another start failure on musl names its own reason, not the C++ runtime", async () => {
	const home = await setup();
	const release = await serveRelease(home, ["circuitninja-linux-x64-musl"], { binary: "echo 'something else broke' >&2; exit 1" });
	try {
		const shimDir = await shims(join(home, "shims"), { uname: fakeUname("Linux", "x86_64"), getconf: "exit 1", ldd: MUSL_LDD });
		const result = await install({ HOME: home, CIRCUITNINJA_DOWNLOAD_URL: release.url }, shimDir);
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("something else broke");
		expect(result.stderr).not.toContain("apk add");
	} finally {
		release.stop();
	}
});

test("a binary the processor cannot run is reported as such and not installed", async () => {
	const home = await setup();
	// The way a build ends on a processor it was not made for.
	const release = await serveRelease(home, ["circuitninja-linux-x64"], { binary: "kill -ILL $$" });
	try {
		const result = await install({ HOME: home, CIRCUITNINJA_DOWNLOAD_URL: release.url }, await linuxX64(join(home, "shims")));
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("processor");
		expect(await Bun.file(join(home, ".local", "bin", "circuitninja")).exists()).toBe(false);
		expect(await Bun.file(join(home, ".local", "bin", ".circuitninja.new")).exists()).toBe(false);
	} finally {
		release.stop();
	}
});

test("a relative CIRCUITNINJA_INSTALL_DIR is printed as an absolute path", async () => {
	const home = await setup();
	const release = await serveRelease(home, ["circuitninja-linux-x64"]);
	try {
		const script = await readFile(SCRIPT);
		const child = Bun.spawn([SH], {
			cwd: home,
			stdin: script,
			stdout: "pipe",
			stderr: "pipe",
			env: {
				PATH: `${await linuxX64(join(home, "shims"))}:${process.env.PATH}`,
				HOME: home,
				CIRCUITNINJA_DOWNLOAD_URL: release.url,
				CIRCUITNINJA_INSTALL_DIR: "tools",
			},
		});
		const [status, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
		expect(status).toBe(0);
		expect(stdout).toContain(`Installed ${join(home, "tools", "circuitninja")}`);
		expect(stdout).toContain(`export PATH="${join(home, "tools")}:$PATH"`);
	} finally {
		release.stop();
	}
});

test("SHA256SUMS in binary mode (`*name`) is read", async () => {
	const home = await setup();
	const release = await serveRelease(home, ["circuitninja-linux-x64"], {
		sums: (lines) => `${lines.map((line) => line.replace("  ", " *")).join("\n")}\n`,
	});
	try {
		const result = await install({ HOME: home, CIRCUITNINJA_DOWNLOAD_URL: release.url }, await linuxX64(join(home, "shims")));
		expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
	} finally {
		release.stop();
	}
});

test("an archive SHA256SUMS does not list is not installed", async () => {
	const home = await setup();
	const release = await serveRelease(home, ["circuitninja-linux-x64"], { sums: () => "" });
	try {
		const result = await install({ HOME: home, CIRCUITNINJA_DOWNLOAD_URL: release.url }, await linuxX64(join(home, "shims")));
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("no checksum for circuitninja-linux-x64.tar.gz");
	} finally {
		release.stop();
	}
});

test("wget is used when curl is missing, and shasum when sha256sum is", async () => {
	const home = await setup();
	const release = await serveRelease(home, ["circuitninja-linux-x64"]);
	try {
		const path = await toolbox(join(home, "tools"), [...BASE_COMMANDS, "wget", "shasum", "perl"]);
		const result = await install({ HOME: home, CIRCUITNINJA_DOWNLOAD_URL: release.url }, await linuxX64(join(home, "shims")), { onlyPath: path });
		expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
	} finally {
		release.stop();
	}
});

test("without a SHA-256 tool nothing is installed", async () => {
	const home = await setup();
	const release = await serveRelease(home, ["circuitninja-linux-x64"]);
	try {
		const path = await toolbox(join(home, "tools"), [...BASE_COMMANDS, "curl"]);
		const result = await install({ HOME: home, CIRCUITNINJA_DOWNLOAD_URL: release.url }, await linuxX64(join(home, "shims")), { onlyPath: path });
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("no SHA-256 tool");
		expect(await Bun.file(join(home, ".local", "bin", "circuitninja")).exists()).toBe(false);
	} finally {
		release.stop();
	}
});

test("the release build refuses an output directory that holds the checkout", async () => {
	const root = join(import.meta.dir, "..");
	await expect(buildRelease(root, [hostPlatform])).rejects.toThrow("refusing");
	await expect(buildRelease(join(root, ".."), [hostPlatform])).rejects.toThrow("refusing");
});

test("the release directory is never one of the checkout's own", () => {
	const root = join(import.meta.dir, "..");
	for (const inside of [root, join(root, "src"), join(root, ".git"), join(root, "dist")]) {
		expect(() => assertReleaseDir(inside)).toThrow("refusing to empty");
	}
	expect(() => assertReleaseDir(join(root, "dist", "release"))).not.toThrow();
	expect(() => assertReleaseDir(join(tmpdir(), "circuitninja-release"))).not.toThrow();
});

test("a Windows release is a zip holding circuitninja.exe, listed in SHA256SUMS, beside install.ps1", async () => {
	const home = await setup();
	const out = join(home, "release");
	const [sum] = await buildRelease(out, ["windows-x64"]);
	expect(sum).toMatch(/^[0-9a-f]{64}  circuitninja-windows-x64\.zip$/);
	const listing = Bun.spawnSync(["python3", "-m", "zipfile", "-l", join(out, "circuitninja-windows-x64.zip")]);
	expect(listing.stdout.toString()).toMatch(/^File Name.*\ncircuitninja\.exe /s);
	expect(await readFile(join(out, "install.ps1"), "utf8")).toBe(await readFile(join(import.meta.dir, "..", "install.ps1"), "utf8"));
}, 60_000);
