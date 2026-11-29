/**
 * Builds the release assets: one standalone binary per platform, packed as
 * `circuitninja-<platform>.tar.gz`, with `SHA256SUMS` and `install.sh`. See
 * docs/contract.md "Install".
 *
 *   bun scripts/release.ts [--out dist/release] [--platform linux-x64 …]
 */
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative as relativePath, resolve } from "node:path";
import { parseArgs } from "node:util";

/** Release platform → Bun's compile target. `-baseline` runs on x64 without AVX2. */
export const PLATFORMS = {
	"linux-x64": "bun-linux-x64",
	"linux-x64-baseline": "bun-linux-x64-baseline",
	"linux-x64-musl": "bun-linux-x64-musl",
	"linux-x64-musl-baseline": "bun-linux-x64-musl-baseline",
	"linux-arm64": "bun-linux-arm64",
	"linux-arm64-musl": "bun-linux-arm64-musl",
	"darwin-x64": "bun-darwin-x64",
	"darwin-x64-baseline": "bun-darwin-x64-baseline",
	"darwin-arm64": "bun-darwin-arm64",
} as const;
export type Platform = keyof typeof PLATFORMS;

const ROOT = resolve(import.meta.dir, "..");
const NAME = "circuitninja";

async function run(command: string[]): Promise<void> {
	const child = Bun.spawn(command, { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
	const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	if (status !== 0) throw new Error(`${command.join(" ")} failed:\n${stderr}`);
}

export async function buildRelease(out: string, platforms: Platform[] = Object.keys(PLATFORMS) as Platform[]): Promise<string[]> {
	// The directory is emptied first, so it must be one of its own.
	const relative = relativePath(out, ROOT);
	if (relative === "" || !relative.startsWith("..")) throw new Error(`refusing to empty ${out}: it holds the checkout`);
	await rm(out, { recursive: true, force: true });
	await mkdir(out, { recursive: true });
	const sums: string[] = [];
	for (const platform of platforms) {
		const stage = await mkdtemp(join(tmpdir(), `${NAME}-${platform}-`));
		try {
			await run(["bun", "build", "src/main.ts", "--compile", "--minify", `--target=${PLATFORMS[platform]}`, `--outfile=${join(stage, NAME)}`]);
			const asset = `${NAME}-${platform}.tar.gz`;
			await run(["tar", "-czf", join(out, asset), "-C", stage, NAME]);
			sums.push(`${createHash("sha256").update(await readFile(join(out, asset))).digest("hex")}  ${asset}`);
		} finally {
			await rm(stage, { recursive: true, force: true });
		}
	}
	await assertDistinctBaselines(out, platforms);
	await Bun.write(join(out, "SHA256SUMS"), `${sums.join("\n")}\n`);
	await copyFile(join(ROOT, "install.sh"), join(out, "install.sh"));
	return sums;
}

/**
 * For the host's own target Bun copies the running bun, whichever build that
 * is; on a host whose bun is a baseline build the default asset would come out
 * as baseline too. The two must differ.
 */
async function assertDistinctBaselines(out: string, platforms: Platform[]): Promise<void> {
	for (const platform of platforms) {
		const baseline = `${platform}-baseline`;
		if (!platforms.includes(baseline as Platform)) continue;
		const binaries = await Promise.all(
			[platform, baseline].map(async (name) => {
				const stage = await mkdtemp(join(tmpdir(), `${NAME}-check-`));
				try {
					await run(["tar", "-xzf", join(out, `${NAME}-${name}.tar.gz`), "-C", stage, NAME]);
					return createHash("sha256").update(await readFile(join(stage, NAME))).digest("hex");
				} finally {
					await rm(stage, { recursive: true, force: true });
				}
			})
		);
		if (binaries[0] === binaries[1]) {
			throw new Error(`${NAME}-${platform} came out as the baseline build: this machine's bun is a baseline build. Build the release with a default bun, as CI does.`);
		}
	}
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
