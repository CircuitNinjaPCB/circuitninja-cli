/** +upload and +pay against the test platform. See docs/contract.md "Upload And Pay". */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { main } from "../src/cli";
import { ExitCode } from "../src/errors";
import { type Platform, type PlatformOptions, startPlatform, TOKEN } from "./platform";

let platform: Platform;
let home: string;
let board: string;
let bytes: Buffer;

beforeAll(async () => {
	platform = await startPlatform();
});
afterAll(async () => {
	await platform.close();
});
beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "circuitninja-hand-"));
	platform.calls.length = 0;
	bytes = randomBytes(3000);
	board = join(home, "board.zip");
	await writeFile(board, bytes);
});
afterEach(async () => {
	await rm(home, { recursive: true, force: true });
});

type Run = { code: number; stdout: string; stderr: string; opened: string[] };

async function run(argv: string[], options: { browser?: boolean; tty?: boolean; on?: Platform } = {}): Promise<Run> {
	const out: string[] = [];
	const err: string[] = [];
	const opened: string[] = [];
	const code = await main({
		argv,
		environ: {
			CIRCUITNINJA_URL: (options.on ?? platform).url,
			CIRCUITNINJA_TOKEN: TOKEN,
			XDG_CONFIG_HOME: join(home, "config"),
			XDG_CACHE_HOME: join(home, "cache"),
		},
		stdout: (text) => out.push(text),
		stderr: (text) => err.push(text),
		readStdin: async () => "",
		isTty: options.tty ?? false,
		openBrowser: async (url) => {
			opened.push(url);
			return options.browser ?? true;
		},
	});
	return { code, stdout: out.join("\n"), stderr: err.join("\n"), opened };
}

async function withPlatform<T>(options: PlatformOptions, work: (other: Platform) => Promise<T>): Promise<T> {
	const other = await startPlatform(options);
	try {
		return await work(other);
	} finally {
		await other.close();
	}
}

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

describe("+upload", () => {
	test("sends the file's name, its bytes as base64 and their SHA-256, and prints the answer", async () => {
		const result = await run(["+upload", board, "--order", "ORD-7"]);
		expect(result.stderr).toBe("");
		expect(result.code).toBe(ExitCode.OK);
		expect(platform.calls).toEqual([
			{ name: "upload_gerber", arguments: { order_uid: "ORD-7", name: "board.zip", content: bytes.toString("base64"), sha256: sha256(bytes) } },
		]);
		expect(JSON.parse(result.stdout)).toMatchObject({ status: "completed", file_id: expect.any(String) });
	});

	test("--item attaches the file to that item", async () => {
		const item = "0190a000-0000-7000-8000-0000000000aa";
		await run(["+upload", board, "--order", "ORD-7", "--item", item]);
		expect(platform.calls[0]?.arguments).toMatchObject({ item_id: item });
	});

	test("never prints the file's content", async () => {
		const result = await run(["+upload", board, "--order", "ORD-7"]);
		expect(result.stdout + result.stderr).not.toContain(bytes.toString("base64").slice(0, 40));
	});

	test("--dry-run sends nothing and shows the size in place of the content", async () => {
		const result = await run(["+upload", board, "--order", "ORD-7", "--dry-run"]);
		expect(result.code).toBe(ExitCode.OK);
		expect(platform.calls).toEqual([]);
		expect(JSON.parse(result.stdout)).toEqual({
			tool: "upload_gerber",
			arguments: { order_uid: "ORD-7", name: "board.zip", content: `<${bytes.length} bytes>`, sha256: sha256(bytes) },
		});
	});

	test("a missing file, a missing --order or an unknown flag is a usage error", async () => {
		expect((await run(["+upload", join(home, "nope.zip"), "--order", "ORD-7"])).code).toBe(ExitCode.USAGE);
		expect((await run(["+upload", board])).code).toBe(ExitCode.USAGE);
		expect((await run(["+upload", "--order", "ORD-7"])).code).toBe(ExitCode.USAGE);
		expect((await run(["+upload", board, "--order", "ORD-7", "--colour", "red"])).code).toBe(ExitCode.USAGE);
		const flagsFirst = await run(["--json", "+upload", "--order", "ORD-7", board, "--dry-run"]);
		expect(flagsFirst.code).toBe(ExitCode.OK);
		expect(JSON.parse(flagsFirst.stdout).tool).toBe("upload_gerber");
		expect(platform.calls).toEqual([]);
	});

	test("an --item that is not an item id fails before anything is sent", async () => {
		const result = await run(["+upload", board, "--order", "ORD-7", "--item", "first"]);
		expect(result.code).toBe(ExitCode.USAGE);
		expect(platform.calls).toEqual([]);
	});

	test("a server whose upload_gerber changed under the CLI exits 5 and sends nothing", async () => {
		await withPlatform({ driftedUpload: true }, async (drifted) => {
			const result = await run(["+upload", board, "--order", "ORD-7"], { on: drifted });
			expect(result.code).toBe(ExitCode.OUTDATED);
			expect(JSON.parse(result.stderr)).toMatchObject({ code: "SCHEMA_DRIFT", retryable: false });
			expect(result.stderr).toContain("content");
			// The message names the update command itself.
			expect(result.stderr).toContain("install.sh | sh");
			expect(drifted.calls).toEqual([]);
		});
	});

	test("checks the live tool list, not a cached one, before it sends", async () => {
		await withPlatform({ driftedUpload: true }, async (drifted) => {
			// A day-fresh cache written for this server before it changed.
			await run(["list"], { on: drifted });
			const cache = join(home, "cache", "circuitninja");
			const [file] = await readdir(cache);
			await run(["list"]);
			const fresh = (await readdir(cache)).find((name) => name !== file) ?? "";
			await writeFile(join(cache, file ?? ""), await readFile(join(cache, fresh)));
			const result = await run(["+upload", board, "--order", "ORD-7"], { on: drifted });
			expect(result.code).toBe(ExitCode.OUTDATED);
			expect(drifted.calls).toEqual([]);
		});
	});

	test("a failure after the upload was sent is never retryable, and says to check first", async () => {
		for (const failUpload of ["internal", "drop"] as const) {
			await withPlatform({ failTool: { name: "upload_gerber", how: failUpload } }, async (failing) => {
				const result = await run(["+upload", board, "--order", "ORD-7"], { on: failing });
				expect({ failUpload, code: result.code, retryable: JSON.parse(result.stderr).retryable }).toEqual({
					failUpload,
					code: ExitCode.UNAVAILABLE,
					retryable: false,
				});
				expect(result.stderr).toContain("may have acted");
				expect(failing.calls.length).toBe(1);
			});
		}
	});

	test("an answer without structured content is still printed, exit 0", async () => {
		await withPlatform({ unstructuredUpload: true }, async (other) => {
			const result = await run(["+upload", board, "--order", "ORD-7"], { on: other });
			expect(result.code).toBe(ExitCode.OK);
			expect(JSON.parse(result.stdout)).toMatchObject({ status: "completed" });
		});
	});

	test("--help prints the usage and sends nothing", async () => {
		const result = await run(["+upload", board, "--order", "ORD-7", "--help"]);
		expect(result.code).toBe(ExitCode.OK);
		expect(result.stdout).toContain("+upload <file> --order <order>");
		expect(platform.calls).toEqual([]);
	});

	test("an empty file is a usage error", async () => {
		await writeFile(board, "");
		const result = await run(["+upload", board, "--order", "ORD-7"]);
		expect(result.code).toBe(ExitCode.USAGE);
		expect(result.stderr).toContain("empty");
		expect(platform.calls).toEqual([]);
	});

	test("a file larger than the endpoint accepts exits 2 and says so", async () => {
		await withPlatform({ maxBodyBytes: 2000 }, async (small) => {
			const result = await run(["+upload", board, "--order", "ORD-7"], { on: small });
			expect(result.code).toBe(ExitCode.USAGE);
			expect(result.stderr).toContain("too large");
		});
	});
});

describe("+pay", () => {
	test("prints the payment page and opens it", async () => {
		const result = await run(["+pay", "PAY-1"]);
		expect(result.code).toBe(ExitCode.OK);
		expect(JSON.parse(result.stdout)).toMatchObject({ payment_page_url: "https://pay.example.test/invoices/1", invoice: { status: "AWAITING_PAYMENT" } });
		expect(result.opened).toEqual(["https://pay.example.test/invoices/1"]);
		expect(platform.calls).toEqual([{ name: "get_amount_due", arguments: { order_id: "PAY-1" } }]);
	});

	test("in a terminal it prints the page and the invoice's status", async () => {
		const result = await run(["+pay", "PAY-1"], { tty: true });
		expect(result.stdout).toContain("https://pay.example.test/invoices/1");
		expect(result.stdout).toContain("AWAITING_PAYMENT");
	});

	test.each([
		[["--json", "+pay", "PAY-1", "--no-browser"]],
		[["+pay", "--no-browser", "PAY-1", "--json"]],
		[["--no-browser", "+pay", "PAY-1"]],
	])("the CLI's own flags anywhere on the line still pay: %p", async (argv) => {
		const result = await run(argv);
		expect(result.code).toBe(ExitCode.OK);
		expect(JSON.parse(result.stdout).payment_page_url).toBe("https://pay.example.test/invoices/1");
		expect(result.opened).toEqual([]);
	});

	test("--no-browser only prints, and a browser that does not open is no failure", async () => {
		const quiet = await run(["+pay", "PAY-1", "--no-browser"]);
		expect(quiet.code).toBe(ExitCode.OK);
		expect(quiet.opened).toEqual([]);
		const none = await run(["+pay", "PAY-1"], { browser: false });
		expect(none.code).toBe(ExitCode.OK);
		expect(none.stdout).toContain("https://pay.example.test/invoices/1");
	});

	test("--help prints the usage and calls nothing", async () => {
		const result = await run(["--help", "+pay", "PAY-1"]);
		expect(result.code).toBe(ExitCode.OK);
		expect(result.stdout).toContain("+pay <order>");
		expect(platform.calls).toEqual([]);
		expect(result.opened).toEqual([]);
	});

	test("a settled document is nothing to pay, with its status, and the answer is still printed", async () => {
		const result = await run(["+pay", "PAID-1"]);
		expect(result.code).toBe(ExitCode.REFUSED);
		expect(JSON.parse(result.stdout)).toMatchObject({ invoice: { status: "PAID" }, payment_page_url: null });
		expect(JSON.parse(result.stderr)).toMatchObject({ code: "NOTHING_TO_PAY" });
		expect(result.stderr).toContain("PAID");
		expect(result.opened).toEqual([]);
	});

	test("an order without an invoice is nothing to pay yet", async () => {
		const result = await run(["+pay", "NEW-1"]);
		expect(result.code).toBe(ExitCode.REFUSED);
		expect(result.stderr).toContain("no invoice yet");
	});

	test("opens only an https page, and still prints another", async () => {
		const result = await run(["+pay", "ODD-1"]);
		expect(result.code).toBe(ExitCode.OK);
		expect(result.opened).toEqual([]);
		expect(JSON.parse(result.stdout).payment_page_url).toBe("file:///etc/passwd");
	});

	test("an unknown order is the server's refusal, and a missing order a usage error", async () => {
		expect((await run(["+pay", "NOPE"])).code).toBe(ExitCode.REFUSED);
		expect((await run(["+pay"])).code).toBe(ExitCode.USAGE);
	});
});
