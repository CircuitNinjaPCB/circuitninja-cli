import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { type AddressInfo, connect, createServer as createNetServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { main } from "../src/cli";
import { ExitCode } from "../src/errors";
import { CredentialStore } from "../src/store";
import { PLATFORM_INSTRUCTIONS, type Platform, type PlatformOptions, REGISTERED_CLIENT, startPlatform, TOKEN } from "./platform";

let platform: Platform;
let home: string;

beforeAll(async () => {
	platform = await startPlatform();
});
afterAll(async () => {
	await platform.close();
});
beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "circuitninja-cli-"));
	platform.calls.length = 0;
});
afterEach(async () => {
	await rm(home, { recursive: true, force: true });
});

type Run = { code: number; stdout: string; stderr: string };

async function run(
	argv: string[],
	options: {
		token?: string | null;
		tty?: boolean;
		stdin?: string;
		url?: string;
		browser?: boolean;
		onOpen?: (url: string) => Promise<boolean>;
		onStderr?: (text: string) => void;
	} = {}
): Promise<Run> {
	const out: string[] = [];
	const err: string[] = [];
	const environ: Record<string, string | undefined> = {
		CIRCUITNINJA_URL: options.url ?? platform.url,
		XDG_CONFIG_HOME: join(home, "config"),
		XDG_CACHE_HOME: join(home, "cache"),
	};
	if (options.token !== null) environ.CIRCUITNINJA_TOKEN = options.token ?? TOKEN;
	// A pipe gives its text once; a second read finds it drained.
	let stdin = options.stdin ?? "";
	const code = await main({
		argv,
		environ,
		stdout: (text) => out.push(text),
		stderr: (text) => {
			err.push(text);
			options.onStderr?.(text);
		},
		readStdin: async () => {
			const text = stdin;
			stdin = "";
			return text;
		},
		isTty: options.tty ?? false,
		openBrowser: options.onOpen ?? (async () => options.browser ?? false),
	});
	return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

describe("discovery", () => {
	test("list names every tool the server serves", async () => {
		const result = await run(["list"]);
		expect(result.code).toBe(ExitCode.OK);
		expect(JSON.parse(result.stdout)).toEqual([
			{ name: "get_price_quote", title: "Price a board" },
			{ name: "submit_order", title: "Submit an order" },
			{ name: "upload_gerber", title: "Upload Gerber file" },
			{ name: "get_amount_due", title: "Get amount due" },
		]);
	});

	test("search matches description text", async () => {
		const result = await run(["search", "submits"]);
		expect(JSON.parse(result.stdout).map((row: { name: string }) => row.name)).toEqual(["submit_order"]);
	});

	test("get prints the tool's schemas", async () => {
		const result = await run(["get", "get_price_quote"]);
		const tool = JSON.parse(result.stdout);
		expect(tool.inputSchema.required).toEqual(["quantity"]);
		expect(tool.outputSchema.properties.currency.type).toBe("string");
	});

	test("the tool list is cached and reused within a day", async () => {
		const before = platform.listCount();
		await run(["list"]);
		await run(["list"]);
		expect(platform.listCount() - before).toBe(1);
	});

	test("a tool's --help lists its flags from the schema", async () => {
		const result = await run(["get_price_quote", "--help"]);
		expect(result.stdout).toContain("--quantity <integer> (required)");
		expect(result.stdout).toContain("--layers <2|4>");
		expect(result.stdout).toContain("--organization-id <string>");
	});
});

describe("calling a tool", () => {
	test("flags become typed arguments and the structured result is printed", async () => {
		const result = await run([
			"get_price_quote",
			"--quantity",
			"5",
			"--layers=4",
			"--thickness",
			"1.6",
			"--organization-id",
			"acme",
			"--express",
			"--tags",
			"a",
			"--tags",
			"b",
		]);
		expect(result.code).toBe(ExitCode.OK);
		expect(JSON.parse(result.stdout)).toEqual({ total: 50, currency: "EUR" });
		expect(platform.calls).toEqual([
			{
				name: "get_price_quote",
				arguments: { quantity: 5, layers: "4", thickness: "1.6", organization_id: "acme", express: true, tags: ["a", "b"] },
			},
		]);
	});

	test("--input gives the whole input and flags override it", async () => {
		const result = await run(["get_price_quote", "--input", "-", "--quantity", "2"], {
			stdin: JSON.stringify({ quantity: 9, thickness: "1.6" }),
		});
		expect(result.code).toBe(ExitCode.OK);
		expect(platform.calls[0]?.arguments).toEqual({ quantity: 2, thickness: "1.6" });
	});

	test("a string flag reads a file with @path", async () => {
		const file = join(home, "thickness.txt");
		await writeFile(file, "0.8");
		await run(["get_price_quote", "--quantity", "1", "--thickness", `@${file}`]);
		expect(platform.calls[0]?.arguments).toEqual({ quantity: 1, thickness: "0.8" });
	});

	test("--dry-run prints the call without sending it", async () => {
		const result = await run(["get_price_quote", "--quantity", "3", "--dry-run"]);
		expect(JSON.parse(result.stdout)).toEqual({ tool: "get_price_quote", arguments: { quantity: 3 } });
		expect(platform.calls).toEqual([]);
	});

	test("a refusal exits 1 with the server's code and message on stderr", async () => {
		const result = await run(["submit_order", "--order", "ORD-1"]);
		expect(result.code).toBe(ExitCode.REFUSED);
		expect(result.stdout).toBe("");
		expect(JSON.parse(result.stderr)).toEqual({
			code: "BAD_REQUEST",
			message: "thickness: 0.4 is not currently available. Available: 1.6",
			retryable: false,
		});
	});
});

describe("usage errors fail before any request", () => {
	test.each([
		[["get_price_quote", "--quantity", "5", "--colour", "red"], "Unknown flag --colour"],
		[["get_price_quote", "--quantity", "five"], "--quantity takes a number"],
		[["get_price_quote", "--quantity", "1.5"], "--quantity takes a whole number"],
		[["get_price_quote", "--quantity", "1", "--layers", "6"], "--layers must be one of: 2, 4"],
		[["get_price_quote"], "Missing --quantity"],
		[["no_such_tool"], 'No tool named "no_such_tool"'],
	])("%p", async (argv, message) => {
		const result = await run(argv);
		expect(result.code).toBe(ExitCode.USAGE);
		expect(JSON.parse(result.stderr).message).toContain(message);
		expect(platform.calls).toEqual([]);
	});
});

describe("sign-in", () => {
	test("without a token or a stored sign-in the CLI asks to sign in, exit 3", async () => {
		const result = await run(["list"], { token: null });
		expect(result.code).toBe(ExitCode.AUTH);
		expect(JSON.parse(result.stderr).code).toBe("NOT_SIGNED_IN");
	});

	test("a token the server refuses exits 3 and says it was CIRCUITNINJA_TOKEN's", async () => {
		const result = await run(["list"], { token: "wrong" });
		expect(result.code).toBe(ExitCode.AUTH);
		expect(JSON.parse(result.stderr).message).toContain("CIRCUITNINJA_TOKEN");
	});

	test.each([
		["+login", "--device", ["+login", "--device"]],
		["+login", "--code", ["+login", "--code"]],
		["+login", "extra-arg", ["+login", "extra-arg"]],
		["+logout", "--bogus", ["+logout", "--bogus"]],
		["+logout", "extra-arg", ["+logout", "extra-arg"]],
		["+upload", "--bogus", ["+upload", "board.zip", "--order", "O1", "--bogus"]],
		["+upload", "extra-arg", ["+upload", "board.zip", "extra-arg", "--order", "O1"]],
		["+pay", "--bogus", ["+pay", "PAY-1", "--bogus"]],
		["+pay", "extra-arg", ["+pay", "PAY-1", "extra-arg"]],
	])("%s refuses %s like any argument its usage does not name, exit 2, before any request", async (command, argument, argv) => {
		const signIn = { client: { client_id: "kept" }, tokens: { access_token: "kept", token_type: "Bearer" } };
		await storeFor().update(platformKey(), () => signIn);
		const before = platform.registrations();
		const opened: string[] = [];
		const result = await run(argv, {
			token: null,
			onOpen: async (url) => {
				opened.push(url);
				return true;
			},
		});
		expect(result.code).toBe(ExitCode.USAGE);
		const error = JSON.parse(result.stderr);
		expect(error).toMatchObject({ code: "USAGE", retryable: false });
		expect(error.message).toContain(`'${argument}'`);
		expect(error.message).toContain(`Usage: circuitninja ${command}`);
		// Node's own hint to pass the flag after `--` would only be refused again.
		expect(error.message).not.toContain("after '--'");
		expect(opened).toEqual([]);
		expect(platform.registrations()).toBe(before);
		expect(platform.calls).toEqual([]);
		expect(await storeFor().get(platformKey())).toEqual(signIn);
	});

	test("help names no flag +login refuses", async () => {
		for (const argv of [["--help"], ["+login", "--help"]]) {
			const result = await run(argv);
			expect(result.code).toBe(ExitCode.OK);
			expect(result.stdout).toContain("+login [--no-browser]");
			expect(result.stdout).not.toContain("--device");
		}
	});

	test("+logout removes the stored sign-in", async () => {
		const environ = { XDG_CONFIG_HOME: join(home, "config") };
		const store = new CredentialStore(environ);
		const target = new URL(platform.url).host;
		await store.update(target, () => ({ tokens: { access_token: "x", token_type: "Bearer" } }));
		const result = await run(["+logout"], { token: null });
		expect(result.code).toBe(ExitCode.OK);
		expect(await store.get(target)).toEqual({});
	});
});

describe("output", () => {
	test("on a terminal, list prints aligned rows instead of JSON", async () => {
		const result = await run(["list"], { tty: true });
		expect(result.stdout.split("\n")).toEqual([
			"get_price_quote  Price a board",
			"submit_order     Submit an order",
			"upload_gerber    Upload Gerber file",
			"get_amount_due   Get amount due",
		]);
	});

	test("on a terminal, an error is one readable line", async () => {
		const result = await run(["get_price_quote"], { tty: true });
		expect(result.stderr).toBe("error: Missing --quantity.");
	});
});

describe("credential store", () => {
	test("the file is readable by the user only", async () => {
		const store = new CredentialStore({ XDG_CONFIG_HOME: join(home, "config") });
		await store.update("dev", () => ({ tokens: { access_token: "secret", token_type: "Bearer" } }));
		const mode = (await stat(store.path)).mode & 0o777;
		expect(mode).toBe(0o600);
		expect(JSON.parse(await readFile(store.path, "utf8")).dev.tokens.access_token).toBe("secret");
	});
});

const storeFor = () => new CredentialStore({ XDG_CONFIG_HOME: join(home, "config") });
const platformKey = () => new URL(platform.url).host;

async function storeSignIn(refreshToken: string, expiresAt?: number): Promise<void> {
	await storeFor().update(platformKey(), () => ({
		client: { client_id: "test-client" },
		tokens: { access_token: "stale", token_type: "Bearer", refresh_token: refreshToken },
		...(expiresAt === undefined ? {} : { expiresAt }),
	}));
}

describe("a stored sign-in", () => {
	beforeEach(() => {
		platform.refreshes.length = 0;
	});

	test("past its expiry is refreshed before the call, and the new tokens are kept", async () => {
		const refresh = platform.issueRefreshToken();
		await storeSignIn(refresh, 0);
		const result = await run(["list"], { token: null });
		expect(result.code).toBe(ExitCode.OK);
		expect(platform.refreshes).toEqual([refresh]);
		expect(platform.refreshResources.at(-1)).toBe(platform.url);
		const stored = await storeFor().get(platformKey());
		expect(stored.tokens?.refresh_token).not.toBe(refresh);
		expect(stored.expiresAt).toBeGreaterThan(Date.now());
	});

	test("refused with 401 although not known to be expired is refreshed too", async () => {
		const refresh = platform.issueRefreshToken();
		await storeSignIn(refresh);
		const result = await run(["list"], { token: null });
		expect(result.code).toBe(ExitCode.OK);
		expect(platform.refreshes).toEqual([refresh]);
	});

	test("refused with 401 in two commands at once is refreshed once, and both succeed", async () => {
		const refresh = platform.issueRefreshToken();
		await storeSignIn(refresh);
		const [first, second] = await Promise.all([run(["list"], { token: null }), run(["list"], { token: null })]);
		expect([first?.code, second?.code]).toEqual([ExitCode.OK, ExitCode.OK]);
		expect(platform.refreshes).toEqual([refresh]);
		expect((await storeFor().get(platformKey())).tokens?.access_token).not.toBe("stale");
	});

	test("whose refresh meets an outage exits 4, retryable, and keeps the sign-in", async () => {
		const refresh = platform.issueRefreshToken();
		await storeSignIn(refresh, 0);
		platform.tokenOutage(true);
		try {
			const result = await run(["list"], { token: null });
			expect(result.code).toBe(ExitCode.UNAVAILABLE);
			expect(JSON.parse(result.stderr).retryable).toBe(true);
			expect((await storeFor().get(platformKey())).tokens?.refresh_token).toBe(refresh);
		} finally {
			platform.tokenOutage(false);
		}
	});

	test("is not held up by a lock its dead owner left behind", async () => {
		const refresh = platform.issueRefreshToken();
		await storeSignIn(refresh, 0);
		await writeFile(`${storeFor().path}.lock`, "2147483646 left-behind");
		const started = Date.now();
		const result = await run(["list"], { token: null });
		expect(result.code).toBe(ExitCode.OK);
		expect(Date.now() - started).toBeLessThan(3000);
	});

	test("is refreshed once when two commands start together", async () => {
		const refresh = platform.issueRefreshToken();
		await storeSignIn(refresh, 0);
		const [first, second] = await Promise.all([run(["list"], { token: null }), run(["list"], { token: null })]);
		expect([first?.code, second?.code]).toEqual([ExitCode.OK, ExitCode.OK]);
		expect(platform.refreshes).toEqual([refresh]);
	});

	test("whose refresh the server refuses asks to sign in again, exit 3, and registers nothing", async () => {
		const before = platform.registrations();
		await storeSignIn("refresh-never-issued", 0);
		const result = await run(["list"], { token: null });
		expect(result.code).toBe(ExitCode.AUTH);
		expect(JSON.parse(result.stderr).message).toContain("+login");
		expect(platform.registrations()).toBe(before);
	});

	test("in a damaged credentials file asks to sign in again without echoing the file", async () => {
		await mkdir(join(home, "config", "circuitninja"), { recursive: true });
		await writeFile(join(home, "config", "circuitninja", "credentials.json"), '{"x":{"tokens":{"access_token":eySECRET}}');
		const result = await run(["list"], { token: null });
		expect(result.code).toBe(ExitCode.AUTH);
		expect(result.stderr).not.toContain("SECRET");
	});
});

describe("more usage errors, exit 2", () => {
	test("a missing @file", async () => {
		const result = await run(["get_price_quote", "--quantity", "1", "--thickness", `@${join(home, "nope.txt")}`]);
		expect(result.code).toBe(ExitCode.USAGE);
		expect(JSON.parse(result.stderr).message).toContain("nope.txt");
	});

	test("an enum item of a nullable array is checked", async () => {
		const bad = await run(["get_price_quote", "--quantity", "1", "--kinds", "zzz"]);
		expect(bad.code).toBe(ExitCode.USAGE);
		const good = await run(["get_price_quote", "--quantity", "1", "--kinds", "smd"]);
		expect(good.code).toBe(ExitCode.OK);
		expect(platform.calls[0]?.arguments).toEqual({ quantity: 1, kinds: ["smd"] });
	});

	test("Infinity is not a number", async () => {
		const result = await run(["get_price_quote", "--quantity", "Infinity"]);
		expect(result.code).toBe(ExitCode.USAGE);
	});

	test.each([
		[{ quantity: 1, colour: "red" }, "colour"],
		[{ quantity: "many" }, "quantity"],
	])("--input %p is checked against the schema", async (input, field) => {
		const result = await run(["get_price_quote", "--input", JSON.stringify(input)]);
		expect(result.code).toBe(ExitCode.USAGE);
		expect(JSON.parse(result.stderr).message).toContain(field);
		expect(platform.calls).toEqual([]);
	});

	test("an unknown environment, even one named like an object key", async () => {
		const result = await run(["list", "--env", "toString"], { url: "" });
		expect(result.code).toBe(ExitCode.USAGE);
	});

	test("a platform address with no MCP endpoint", async () => {
		const empty = createServer((_request, response) => response.writeHead(404).end());
		await new Promise<void>((ok) => empty.listen(0, "127.0.0.1", ok));
		const result = await run(["list"], { url: `http://127.0.0.1:${(empty.address() as AddressInfo).port}` });
		empty.close();
		expect(result.code).toBe(ExitCode.USAGE);
		expect(JSON.parse(result.stderr).retryable).toBe(false);
	});
});

test("+login with no browser on this machine stops at once and names the ways in, exit 3", async () => {
	const result = await run(["+login"], { token: null, browser: false });
	expect(result.code).toBe(ExitCode.AUTH);
	const error = JSON.parse(result.stderr);
	expect(error.code).toBe("NO_BROWSER");
	expect(error.message).toContain("--no-browser");
	expect(error.message).not.toContain("--device");
});

test("+login --no-browser prints the port to forward, and a browser behind the forward signs in", async () => {
	// The browser runs on another machine; `ssh -L <port>:127.0.0.1:<port>`
	// carries its redirect to the CLI. Here the forward is a TCP relay.
	const relays: Server[] = [];
	let printedPort: number | undefined;
	let forwardedTo: string | undefined;
	const result = await run(["+login", "--no-browser"], {
		token: null,
		onOpen: async () => {
			throw new Error("--no-browser must not open a browser");
		},
		onStderr: (text) => {
			const link = text.match(/https?:\/\/\S+\/authorize\S*/)?.[0];
			const forward = text.match(/ssh -L (\d+):127\.0\.0\.1:(\d+)/);
			if (!link || !forward) return;
			printedPort = Number(forward[1]);
			expect(Number(forward[2])).toBe(printedPort);
			setTimeout(async () => {
				const relay = createNetServer((socket) => {
					const upstream = connect(printedPort ?? 0, "127.0.0.1");
					socket.pipe(upstream).pipe(socket);
					upstream.on("error", () => socket.destroy());
					socket.on("error", () => upstream.destroy());
				});
				relays.push(relay);
				await new Promise<void>((ok) => relay.listen(0, "127.0.0.1", ok));
				// The platform sends the browser back to 127.0.0.1:<printed port>.
				const consent = await fetch(link, { redirect: "manual" });
				const back = new URL(consent.headers.get("location") ?? "");
				expect(Number(back.port)).toBe(printedPort ?? -1);
				back.port = String((relay.address() as AddressInfo).port);
				forwardedTo = back.href;
				await fetch(back);
			}, 10);
		},
	});
	for (const relay of relays) relay.close();
	expect(result.code).toBe(ExitCode.OK);
	expect(printedPort).toBeGreaterThan(0);
	expect(forwardedTo).toContain("/callback?code=");
	const stored = await storeFor().get(platformKey());
	expect(stored.client?.client_id).toBe(REGISTERED_CLIENT);
	expect(stored.tokens?.access_token).toMatch(/^access-/);
});

test("checking a schema with formats prints nothing beside the result", async () => {
	const warn = spyOn(console, "warn");
	const error = spyOn(console, "error");
	const log = spyOn(console, "log");
	try {
		const result = await run([
			"get_price_quote",
			"--quantity",
			"1",
			"--project-id",
			"01936f2e-7a00-7000-8000-000000000000",
		]);
		expect(result.code).toBe(ExitCode.OK);
		expect(result.stderr).toBe("");
		expect([...warn.mock.calls, ...error.mock.calls, ...log.mock.calls]).toEqual([]);
	} finally {
		warn.mockRestore();
		error.mockRestore();
		log.mockRestore();
	}
});

async function withPlatform<T>(options: PlatformOptions, work: (other: Platform) => Promise<T>): Promise<T> {
	const other = await startPlatform(options);
	try {
		return await work(other);
	} finally {
		await other.close();
	}
}

const credentialsPath = () => join(home, "config", "circuitninja", "credentials.json");

async function damageCredentials(): Promise<void> {
	await mkdir(join(home, "config", "circuitninja"), { recursive: true });
	await writeFile(credentialsPath(), "{ broken");
}

describe("a credentials file the CLI cannot use", () => {
	test("+logout sets a damaged file aside and signs out", async () => {
		await damageCredentials();
		const result = await run(["+logout"], { token: null });
		expect(result.code).toBe(ExitCode.OK);
		expect(await readFile(`${credentialsPath()}.damaged`, "utf8")).toBe("{ broken");
		expect(await stat(credentialsPath()).catch(() => undefined)).toBeUndefined();
	});

	test("+login sets a damaged file aside and goes on to the browser", async () => {
		await damageCredentials();
		let opened: URL | undefined;
		const result = await run(["+login"], {
			token: null,
			onOpen: async (href) => {
				opened = new URL(href);
				// The user declines in the browser, which ends the sign-in at once.
				const redirect = new URL(opened.searchParams.get("redirect_uri") ?? "");
				redirect.searchParams.set("error", "access_denied");
				redirect.searchParams.set("state", opened.searchParams.get("state") ?? "");
				setTimeout(() => void fetch(redirect), 10);
				return true;
			},
		});
		expect(opened?.pathname).toBe("/authorize");
		// stderr first says the browser was opened, then reports the error.
		expect(JSON.parse(result.stderr.split("\n").at(-1) ?? "").message).toContain("access_denied");
		expect(await readFile(`${credentialsPath()}.damaged`, "utf8")).toBe("{ broken");
	});

	test("valid JSON that is not an object is damaged too, and never written back", async () => {
		await mkdir(join(home, "config", "circuitninja"), { recursive: true });
		await writeFile(credentialsPath(), "[]");
		const result = await run(["list"], { token: null });
		expect(result.code).toBe(ExitCode.AUTH);
		expect(JSON.parse(result.stderr).code).toBe("CREDENTIALS_DAMAGED");
		expect((await run(["+logout"], { token: null })).code).toBe(ExitCode.OK);
		expect(await readFile(`${credentialsPath()}.damaged`, "utf8")).toBe("[]");
	});

	test("one the CLI cannot read exits 3, names it, and is not retryable", async () => {
		await mkdir(credentialsPath(), { recursive: true });
		const result = await run(["list"], { token: null });
		expect(result.code).toBe(ExitCode.AUTH);
		const error = JSON.parse(result.stderr);
		expect(error.message).toContain(credentialsPath());
		expect(error.retryable).toBe(false);
	});
});

describe("a tool list cached before a deploy", () => {
	const cachePath = () => join(home, "cache", "circuitninja", `tools-${new URL(platform.url).host}.json`);

	async function editCache(change: (tools: { name: string; inputSchema: { properties: Record<string, unknown> } }[]) => unknown) {
		expect((await run(["list"])).code).toBe(ExitCode.OK);
		const cache = JSON.parse(await readFile(cachePath(), "utf8"));
		cache.tools = change(cache.tools);
		await writeFile(cachePath(), JSON.stringify(cache));
	}

	test("a tool it does not know is looked up in a fresh list", async () => {
		await editCache((tools) => tools.filter((tool) => tool.name !== "get_amount_due"));
		const result = await run(["get_amount_due", "--order-id", "PAY-1"]);
		expect(result.code).toBe(ExitCode.OK);
		expect(JSON.parse(result.stdout).payment_page_url).toContain("https://");
	});

	test("a flag it does not know is looked up in a fresh list, and stdin is read once", async () => {
		await editCache((tools) =>
			tools.map((tool) => {
				if (tool.name === "get_price_quote") delete tool.inputSchema.properties.layers;
				return tool;
			})
		);
		const result = await run(["get_price_quote", "--input", "-", "--layers", "2"], { stdin: '{"quantity":3}' });
		expect(result.code).toBe(ExitCode.OK);
		expect(platform.calls.at(-1)?.arguments).toEqual({ quantity: 3, layers: "2" });
	});

	test("a file named with @ is read once, even a pipe that gives its text once", async () => {
		await editCache((tools) =>
			tools.map((tool) => {
				if (tool.name === "get_price_quote") delete tool.inputSchema.properties.layers;
				return tool;
			})
		);
		const fifo = join(home, "thickness");
		Bun.spawnSync(["mkfifo", fifo]);
		const writer = Bun.spawn(["sh", "-c", `printf 1.6 > "${fifo}"`]);
		const result = await run(["get_price_quote", "--quantity", "1", "--thickness", `@${fifo}`, "--layers", "2"]);
		writer.kill();
		expect(result.code).toBe(ExitCode.OK);
		expect(platform.calls.at(-1)?.arguments).toEqual({ quantity: 1, thickness: "1.6", layers: "2" });
	}, 3000);

	test("a flag unknown to the fresh list too is a usage error, exit 2", async () => {
		const result = await run(["get_price_quote", "--quantity", "1", "--no-such-flag", "x"]);
		expect(result.code).toBe(ExitCode.USAGE);
	});
});

test("on a terminal, control characters in the server's refusal are dropped", async () => {
	await withPlatform({ refusal: "NOT_FOUND: No order nope\u001b[31m." }, async (other) => {
		const result = await run(["submit_order", "--order", "x"], { url: other.url, tty: true });
		expect(result.code).toBe(ExitCode.REFUSED);
		expect(result.stderr).toBe("error: No order nope[31m.");
	});
});

test("a call answered 401 whose refresh then fails stays retryable: the tool never ran", async () => {
	await withPlatform({ unauthorizedCalls: true }, async (other) => {
		const store = new CredentialStore({ XDG_CONFIG_HOME: join(home, "config") });
		await store.update(new URL(other.url).host, () => ({
			client: { client_id: "test-client" },
			tokens: { access_token: TOKEN, token_type: "Bearer", refresh_token: other.issueRefreshToken() },
		}));
		other.tokenOutage(true);
		const result = await run(["get_price_quote", "--quantity", "1"], { url: other.url, token: null });
		expect(result.code).toBe(ExitCode.UNAVAILABLE);
		const error = JSON.parse(result.stderr);
		expect(error.code).toBe("REFRESH_FAILED");
		expect(error.retryable).toBe(true);
	});
});

describe("a call that fails after it was sent", () => {
	test.each(["internal", "drop"] as const)(
		"(%s) to a tool listed read-only stays retryable, with no warning to check the state",
		async (how) => {
			await withPlatform({ failTool: { name: "get_price_quote", how } }, async (failing) => {
				const result = await run(["get_price_quote", "--quantity", "1"], { url: failing.url });
				expect(result.code).toBe(ExitCode.UNAVAILABLE);
				expect(JSON.parse(result.stderr).retryable).toBe(true);
				expect(result.stderr).not.toContain("may have acted");
				expect(failing.calls.length).toBe(1);
			});
		}
	);
});

describe("guide", () => {
	test("prints the platform's guide, then every tool marked read when it only reads", async () => {
		const result = await run(["guide"], { tty: true });
		expect(result.code).toBe(ExitCode.OK);
		expect(result.stdout).toStartWith(`${PLATFORM_INSTRUCTIONS}\n`);
		expect(result.stdout).toMatch(/get_price_quote +read +Price a board/);
		expect(result.stdout).toMatch(/submit_order +Submit an order/);
		expect(result.stdout).not.toMatch(/submit_order +read/);
	});

	test("answers JSON with the instructions and each tool's read_only", async () => {
		const result = await run(["guide", "--json"]);
		const data = JSON.parse(result.stdout);
		expect(data.instructions).toBe(PLATFORM_INSTRUCTIONS);
		expect(data.tools).toContainEqual({ name: "get_price_quote", title: "Price a board", read_only: true });
		expect(data.tools).toContainEqual({ name: "submit_order", title: "Submit an order", read_only: false });
	});

	test("prints the tools alone when the server sends no guide", async () => {
		await withPlatform({ instructions: null }, async (platform) => {
			const result = await run(["guide"], { url: platform.url, tty: true });
			expect(result.code).toBe(ExitCode.OK);
			expect(result.stdout).toStartWith("Tools");
			expect(JSON.parse((await run(["guide", "--json"], { url: platform.url })).stdout).instructions).toBeNull();
		});
	});
});

test("help --skill prints the repository's skill followed by the guide", async () => {
	const skill = await readFile(join(import.meta.dir, "..", "skills", "circuitninja", "SKILL.md"), "utf8");
	const result = await run(["help", "--skill"]);
	expect(result.code).toBe(ExitCode.OK);
	expect(result.stdout).toStartWith(skill);
	expect(result.stdout).toContain(PLATFORM_INSTRUCTIONS);
	expect(result.stdout).toMatch(/get_price_quote +read +Price a board/);
});

test("a tool's --help lists the fields inside an array of objects", async () => {
	const result = await run(["get_price_quote", "--help"]);
	expect(result.stdout).toContain("--boards <array of objects>");
	expect(result.stdout).toMatch(/\n {6}layers <number> \(required\)  Copper layers\./);
	expect(result.stdout).toMatch(/\n {6}finish <hasl\|enig>\n/);
	expect(result.stdout).toContain("      lead_time <integer 24..240, step 24>");
});
