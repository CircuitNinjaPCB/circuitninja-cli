/**
 * Builds the release assets: one standalone binary per platform, packed as
 * `circuitninja-<platform>.tar.gz` (`.zip` holding `circuitninja.exe` on
 * Windows), with `SHA256SUMS`, `install.sh` and `install.ps1`. See
 * docs/contract.md "Install".
 *
 *   bun scripts/release.ts [--out dist/release] [--platform linux-x64 …]
 */
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative as relativePath, resolve } from "node:path";
import { parseArgs } from "node:util";

/** Release platform → Bun's compile target. */
export const PLATFORMS = {
	"linux-x64": "bun-linux-x64",
	"linux-x64-musl": "bun-linux-x64-musl",
	"linux-arm64": "bun-linux-arm64",
	"linux-arm64-musl": "bun-linux-arm64-musl",
	"darwin-x64": "bun-darwin-x64",
	"darwin-arm64": "bun-darwin-arm64",
	"windows-x64": "bun-windows-x64",
	"windows-arm64": "bun-windows-arm64",
} as const;
export type Platform = keyof typeof PLATFORMS;

const ROOT = resolve(import.meta.dir, "..");
const NAME = "circuitninja";

async function run(command: string[], cwd = ROOT): Promise<void> {
	const child = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe" });
	const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	if (status !== 0) throw new Error(`${command.join(" ")} failed:\n${stderr}`);
}

const isWithin = (child: string, parent: string) => {
	const relative = relativePath(parent, child);
	return relative === "" || (!relative.startsWith("..") && !isAbsolute(relative));
};

/**
 * The directory is emptied first, so it must be one of its own: outside the
 * checkout, or below its ignored `dist/`.
 */
export function assertReleaseDir(out: string): void {
	const target = resolve(out);
	const dist = join(ROOT, "dist");
	const ownDirectory = !isWithin(target, ROOT) || (isWithin(target, dist) && target !== dist);
	if (isWithin(ROOT, target) || !ownDirectory) {
		throw new Error(`refusing to empty ${out}: it is part of the checkout; use a directory outside it or below dist/`);
	}
}

export async function buildRelease(out: string, platforms: Platform[] = Object.keys(PLATFORMS) as Platform[]): Promise<string[]> {
	assertReleaseDir(out);
	await rm(out, { recursive: true, force: true });
	await mkdir(out, { recursive: true });
	const sums: string[] = [];
	for (const platform of platforms) {
		const stage = await mkdtemp(join(tmpdir(), `${NAME}-${platform}-`));
		try {
			const windows = platform.startsWith("windows-");
			const binary = windows ? `${NAME}.exe` : NAME;
			await run(["bun", "build", "src/main.ts", "--compile", "--minify", `--target=${PLATFORMS[platform]}`, `--outfile=${join(stage, binary)}`]);
			const asset = `${NAME}-${platform}${windows ? ".zip" : ".tar.gz"}`;
			// Windows opens a zip without extra tools; python3 writes one on any build host.
			if (windows) await run(["python3", "-m", "zipfile", "-c", join(out, asset), binary], stage);
			else await run(["tar", "-czf", join(out, asset), "-C", stage, NAME]);
			sums.push(`${createHash("sha256").update(await readFile(join(out, asset))).digest("hex")}  ${asset}`);
		} finally {
			await rm(stage, { recursive: true, force: true });
		}
	}
	await Bun.write(join(out, "SHA256SUMS"), `${sums.join("\n")}\n`);
	await copyFile(join(ROOT, "install.sh"), join(out, "install.sh"));
	await copyFile(join(ROOT, "install.ps1"), join(out, "install.ps1"));
	return sums;
}

if (import.meta.main) {
	const { values } = parseArgs({
		options: { out: { type: "string", default: "dist/release" }, platform: { type: "string", multiple: true } },
	});
	const requested = values.platform ?? (Object.keys(PLATFORMS) as Platform[]);
	for (const platform of requested) {
		if (!Object.hasOwn(PLATFORMS, platform)) throw new Error(`unknown platform ${platform}; one of ${Object.keys(PLATFORMS).join(", ")}`);
	}
	const sums = await buildRelease(resolve(ROOT, values.out), requested as Platform[]);
	console.log(sums.join("\n"));
}
