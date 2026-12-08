/** The command line: global flags, discovery commands, `+` commands, and one command per tool. */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { parseArgs } from "node:util";

import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";

import snapshot from "../schema/tools.json";
import { checkArguments, describeFlags, type InputSources, type JsonSchema, toolArguments } from "./arguments";
import { assertFits } from "./drift";
import { login, printable } from "./auth";
import { deviceLogin } from "./device";
import { CLI_VERSION, callFailure, Connection, connectionFailure } from "./connection";
import { CliError, ErrorKind, ExitCode, type ExitCodeValue, toolRefusal, usage } from "./errors";
import { guideOf, guideText, skillDocument } from "./skill";
import { CredentialStore } from "./store";
import { resolveTarget, type Target } from "./target";
import { PAY, type ToolUse, UPLOAD } from "./uses";

/** The tools the hand-written commands were written against. */
const RECORDED = snapshot as unknown as Tool[];

export type Io = {
	argv: string[];
	environ: Record<string, string | undefined>;
	stdout: (text: string) => void;
	stderr: (text: string) => void;
	readStdin: () => Promise<string>;
	/** Whether stdout is a terminal. */
	isTty: boolean;
	/** Opens a URL in the user's browser; false when there is none. */
	openBrowser: (url: string) => Promise<boolean>;
	now?: () => number;
	/** Waits; ends early when the signal aborts. Real time unless a test supplies its own. */
	sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
	/** Runs the handler on Ctrl-C until the returned function is called. Absent: Ctrl-C ends the process. */
	onInterrupt?: (handler: () => void) => () => void;
};

type Globals = {
	json: boolean;
	dryRun: boolean;
	help: boolean;
	env: string | undefined;
	noBrowser: boolean;
	device: boolean;
};

const HELP = `circuitninja ${CLI_VERSION}: CircuitNinja from the command line.

Usage:
  circuitninja <command> [flags]

Commands:
  +login [--device] [--no-browser]   Sign in. --device: no browser here; answer a code on any device.
  +logout                            Forget the stored sign-in.
  +upload <file> --order <order> [--item <item>]
                                     Upload a Gerber archive to an order.
  +pay <order> [--no-browser]        Print and open the order's payment page.
  list                               List the platform's tools.
  search <text>                      Find tools by name or description.
  get <tool>                         Show a tool's input and output schema.
  guide                              The platform's ordering guide and every tool.
  help --skill                       Print the agent skill with the guide, as one SKILL.md.
  <tool> [--flags] [--input <json>]  Call a tool. <tool> --help lists its flags.

Global flags:
  --json          Data on stdout as JSON, errors on stderr as JSON (default without a terminal).
  --env <name>    prod (default), stage or dev. CIRCUITNINJA_URL sets any other platform.
  --dry-run       Check a tool call and print it without sending it.

Exit codes: 0 ok, 1 refused, 2 usage, 3 sign-in, 4 unavailable, 5 CLI too old.
Contract: https://github.com/CircuitNinjaPCB/circuitninja-cli/blob/main/docs/contract.md`;

/** Splits off the flags the CLI owns; everything else belongs to the command. */
function splitGlobals(argv: string[]): { globals: Globals; rest: string[] } {
	const globals: Globals = { json: false, dryRun: false, help: false, env: undefined, noBrowser: false, device: false };
	const rest: string[] = [];
	for (let index = 0; index < argv.length; index++) {
		const token = argv[index] ?? "";
		if (token === "--json") globals.json = true;
		else if (token === "--dry-run") globals.dryRun = true;
		else if (token === "--help" || token === "-h") globals.help = true;
		else if (token === "--no-browser") globals.noBrowser = true;
		else if (token === "--device") globals.device = true;
		else if (token === "--env") {
			globals.env = argv[++index];
			if (!globals.env) throw usage("--env needs a value.");
		} else if (token.startsWith("--env=")) globals.env = token.slice("--env=".length);
		else rest.push(token);
	}
	return { globals, rest };
}

/** Text from the server, kept from driving the terminal: lines stay, control characters go. */
const terminalText = (text: string) => text.split("\n").map(printable).join("\n");

const toolTitle = (tool: Tool) => tool.title ?? tool.annotations?.title ?? "";

function toolHelp(tool: Tool): string {
	const lines = [`circuitninja ${tool.name}${toolTitle(tool) ? `: ${toolTitle(tool)}` : ""}`];
	if (tool.description) lines.push("", tool.description);
	const flags = describeFlags(tool.inputSchema as JsonSchema);
	lines.push("", "Flags:", ...(flags.length ? flags : ["  (none)"]));
	lines.push("  --input <json|@file|->  The whole input as one JSON object; flags override its fields.");
	return lines.join("\n");
}

/** A tool's result: its structured content, or the JSON its text carries. */
function resultData(result: CallToolResult): unknown {
	if (result.structuredContent) return result.structuredContent;
	const text = result.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
	try {
		return JSON.parse(text);
	} catch {
		return { text };
	}
}

function refusalText(result: CallToolResult): string {
	return result.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

class Runner {
	private readonly store: CredentialStore;
	private readonly target: Target;
	private readonly asJson: boolean;

	constructor(
		private readonly io: Io,
		private readonly globals: Globals
	) {
		this.store = new CredentialStore(io.environ);
		this.target = resolveTarget(globals.env, io.environ);
		this.asJson = globals.json || !io.isTty;
	}

	private print(data: unknown, text?: string): void {
		this.io.stdout(this.asJson || text === undefined ? JSON.stringify(data, null, 2) : terminalText(text));
	}

	private async withConnection<T>(work: (connection: Connection) => Promise<T>): Promise<T> {
		const connection = await Connection.open({
			target: this.target,
			store: this.store,
			environ: this.io.environ,
			now: this.io.now,
		});
		try {
			return await work(connection);
		} finally {
			await connection.close();
		}
	}

	private stdin: Promise<string> | undefined;
	private readonly files = new Map<string, Promise<string>>();

	/**
	 * Each input is read once, so arguments built twice (over a stale tool
	 * list, then a fresh one) get the same text even from a pipe.
	 */
	private sources(): InputSources {
		return {
			readFile: (path) => {
				let text = this.files.get(path);
				if (!text) {
					text = readFile(path, "utf8");
					this.files.set(path, text);
				}
				return text;
			},
			readStdin: () => {
				this.stdin ??= this.io.readStdin();
				return this.stdin;
			},
		};
	}

	/**
	 * Runs work over the tool list. A usage error from a cached list, such as
	 * an unknown tool or flag, is tried once more over a fresh one: the tool
	 * may have been deployed since the list was cached.
	 */
	private async overTools<T>(connection: Connection, work: (tools: Tool[]) => Promise<T>): Promise<T> {
		try {
			return await work(await connection.tools());
		} catch (error) {
			if (!(error instanceof CliError) || error.kind !== ErrorKind.USAGE || connection.toolsAreLive) throw error;
			// The fresh list only might help; when it cannot be had, the usage error stands.
			const fresh = await connection.tools({ fresh: true }).catch(() => undefined);
			if (!fresh) throw error;
			return work(fresh);
		}
	}

	async run(command: string | undefined, args: string[]): Promise<void> {
		if (command === "help" && args[0] === "--skill") {
			return this.withConnection(async (connection) =>
				this.io.stdout(terminalText(skillDocument(guideOf(connection.instructions, await connection.tools({ fresh: true })))))
			);
		}
		if (command === undefined || command === "help") {
			this.io.stdout(HELP);
			return;
		}
		if (command === "--version" || command === "version") {
			this.print({ version: CLI_VERSION }, CLI_VERSION);
			return;
		}
		const commandUsage = this.globals.help && Object.hasOwn(COMMAND_USAGE, command) ? COMMAND_USAGE[command] : undefined;
		if (commandUsage) {
			this.io.stdout(commandUsage);
			return;
		}
		switch (command) {
			case "+login":
				return this.login(args);
			case "+upload":
				return this.upload(args);
			case "+pay":
				return this.pay(args);
			case "+logout":
				parseCommand(args, {}, LOGOUT_USAGE, 0);
				await this.store.setAsideDamaged();
				await this.store.forget(this.target.key);
				this.print({ signed_out: true }, "Signed out.");
				return;
			case "guide":
				return this.withConnection(async (connection) => {
					const guide = guideOf(connection.instructions, await connection.tools());
					this.print(guide, terminalText(guideText(guide)));
				});
			case "list":
				return this.list(undefined);
			case "search":
				if (!args[0]) throw usage("search needs a text to look for.");
				return this.list(args.join(" ").toLowerCase());
			case "get":
				if (!args[0]) throw usage("get needs a tool name. `circuitninja list` names them.");
				return this.withConnection(async (connection) =>
					this.print(await this.overTools(connection, async (tools) => this.findTool(tools, args[0] ?? "")))
				);
		}
		if (command.startsWith("+")) throw usage(`Unknown command ${command}. Run \`circuitninja help\`.`);
		return this.callTool(command, args);
	}

	private findTool(tools: Tool[], name: string): Tool {
		const tool = tools.find((candidate) => candidate.name === name);
		if (!tool) throw usage(`No tool named "${name}". \`circuitninja list\` names them.`);
		return tool;
	}

	private async list(query: string | undefined): Promise<void> {
		await this.withConnection(async (connection) => {
			const tools = (await connection.tools()).filter(
				(tool) =>
					!query ||
					tool.name.toLowerCase().includes(query) ||
					toolTitle(tool).toLowerCase().includes(query) ||
					(tool.description ?? "").toLowerCase().includes(query)
			);
			const rows = tools.map((tool) => ({ name: tool.name, title: toolTitle(tool) }));
			const width = Math.max(0, ...rows.map((row) => row.name.length));
			this.print(rows, rows.map((row) => `${row.name.padEnd(width)}  ${row.title}`).join("\n"));
		});
	}

	private async callTool(name: string, flags: string[]): Promise<void> {
		await this.withConnection(async (connection) => {
			if (this.globals.help) {
				const tool = await this.overTools(connection, async (tools) => this.findTool(tools, name));
				this.io.stdout(terminalText(toolHelp(tool)));
				return;
			}
			const { tool, args } = await this.overTools(connection, async (tools) => {
				const found = this.findTool(tools, name);
				return { tool: found, args: await toolArguments(found.inputSchema as JsonSchema, flags, this.sources()) };
			});
			if (this.globals.dryRun) {
				this.print({ tool: name, arguments: args });
				return;
			}
			this.print(await this.invoke(connection, tool, args));
		});
	}

	/**
	 * Calls a tool; its refusal becomes the matching exit code. A failure once
	 * the request may have reached the server is never retryable, unless the
	 * tool is listed read-only.
	 */
	private async invoke(
		connection: Connection,
		tool: Tool,
		args: Record<string, unknown>,
		timeoutMs?: number
	): Promise<unknown> {
		let result: CallToolResult;
		try {
			result = await connection.call(tool.name, args, timeoutMs);
		} catch (error) {
			throw callFailure(connectionFailure(error), error, tool);
		}
		if (result.isError) throw callFailure(toolRefusal(refusalText(result)), undefined, tool);
		return resultData(result);
	}

	/**
	 * A hand-written command's call: the live tool must still fit the command
	 * (exit 5 otherwise), and the arguments must fit the live tool. Returns
	 * undefined on --dry-run, after printing the call as `shown`.
	 */
	private async callFitting(
		connection: Connection,
		use: ToolUse,
		args: Record<string, unknown>,
		shown: Record<string, unknown> = args,
		timeoutMs?: number
	): Promise<unknown> {
		const tool = assertFits(use, RECORDED, await connection.tools({ fresh: true }));
		checkArguments(tool.inputSchema as JsonSchema, args);
		if (this.globals.dryRun) {
			this.print({ tool: use.tool, arguments: shown });
			return undefined;
		}
		return this.invoke(connection, tool, args, timeoutMs);
	}

	private async upload(argv: string[]): Promise<void> {
		const { positionals, values } = parseCommand(argv, { order: { type: "string" }, item: { type: "string" } }, UPLOAD_USAGE, 1);
		const [path] = positionals;
		if (!path || !values.order) throw usage(UPLOAD_USAGE);
		let bytes: Buffer;
		try {
			bytes = await readFile(path);
		} catch (error) {
			throw usage(`Cannot read ${path}: ${(error as NodeJS.ErrnoException).code ?? String(error)}.`);
		}
		if (bytes.length === 0) throw usage(`${path} is empty.`);
		const args: Record<string, unknown> = {
			order_uid: values.order,
			...(values.item === undefined ? {} : { item_id: values.item }),
			name: basename(path),
			content: bytes.toString("base64"),
			sha256: createHash("sha256").update(bytes).digest("hex"),
		};
		await this.withConnection(async (connection) => {
			// The content is never printed: only its size stands in for it.
			const answer = await this.callFitting(
				connection,
				UPLOAD,
				args,
				{ ...args, content: `<${bytes.length} bytes>` },
				UPLOAD_TIMEOUT_MS
			);
			if (answer !== undefined) this.print(answer);
		});
	}

	private async pay(argv: string[]): Promise<void> {
		const [order] = parseCommand(argv, {}, PAY_USAGE, 1).positionals;
		if (!order) throw usage(PAY_USAGE);
		await this.withConnection(async (connection) => {
			const answer = (await this.callFitting(connection, PAY, { order_id: order })) as AmountDue | undefined;
			if (answer === undefined) return;
			const url = answer.payment_page_url;
			if (typeof url !== "string") {
				const reason = answer.invoice == null ? "it has no invoice yet" : `its invoice is ${answer.invoice.status}`;
				// The answer still tells the agent what the document is.
				this.print(answer, `Invoice status: ${answer.invoice?.status ?? "no invoice yet"}`);
				throw new CliError(ErrorKind.REFUSED, "NOTHING_TO_PAY", `Nothing to pay on order ${order}: ${reason}.`);
			}
			this.print(answer, `Pay at: ${url}\nInvoice status: ${answer.invoice?.status ?? "unknown"}`);
			// The page is printed first: a browser that does not open costs nothing.
			// Only a web page is opened: the opener would run any other scheme.
			if (!this.globals.noBrowser && isWebPage(url)) await this.io.openBrowser(url);
		});
	}

	private async login(argv: string[]): Promise<void> {
		// --device and --no-browser are the CLI's own flags, split off before.
		parseCommand(argv, {}, LOGIN_USAGE, 0);
		await this.store.setAsideDamaged();
		if (this.globals.device) {
			await deviceLogin(this.store, this.target, {
				show: (text) => this.io.stderr(text),
				now: this.io.now,
				sleep: this.io.sleep,
				onInterrupt: this.io.onInterrupt,
			});
			this.print({ signed_in: true, environment: this.target.key }, `Signed in to ${this.target.mcpUrl.origin}.`);
			return;
		}
		await login(this.store, this.target, async (url) => {
			if (this.globals.noBrowser) {
				this.io.stderr(`Open this link on this machine to sign in:\n${printable(url.href)}`);
				return;
			}
			if (!(await this.io.openBrowser(url.href))) {
				throw new CliError(
					ErrorKind.AUTH,
					"NO_BROWSER",
					"No browser on this machine. Run `circuitninja +login --device` and answer the code on any device, " +
						"run `circuitninja +login --no-browser` and open the link where 127.0.0.1 is this machine, or set CIRCUITNINJA_TOKEN."
				);
			}
			this.io.stderr(`Opened the browser to sign in. If it did not open, visit:\n${printable(url.href)}`);
		});
		this.print({ signed_in: true, environment: this.target.key }, `Signed in to ${this.target.mcpUrl.origin}.`);
	}
}

const LOGIN_USAGE = "Usage: circuitninja +login [--device] [--no-browser]";
const LOGOUT_USAGE = "Usage: circuitninja +logout";
const UPLOAD_USAGE = "Usage: circuitninja +upload <file> --order <order> [--item <item>]";
const PAY_USAGE = "Usage: circuitninja +pay <order> [--no-browser]";

/** The usage `--help` prints for each command the CLI owns. */
const COMMAND_USAGE: Record<string, string> = {
	"+login": LOGIN_USAGE,
	"+logout": LOGOUT_USAGE,
	"+upload": UPLOAD_USAGE,
	"+pay": PAY_USAGE,
	list: "Usage: circuitninja list",
	search: "Usage: circuitninja search <text>",
	get: "Usage: circuitninja get <tool>",
};

function isWebPage(url: string): boolean {
	try {
		return new URL(url).protocol === "https:";
	} catch {
		return false;
	}
}

/** Room for the server to store the file and wait for its finalization. */
const UPLOAD_TIMEOUT_MS = 5 * 60 * 1000;

/** The fields of get_amount_due's answer that +pay reads (PAY.reads). */
type AmountDue = { invoice: { status: string } | null; payment_page_url: string | null };

type CommandOptions = Record<string, { type: "string" | "boolean" }>;

/**
 * A hand-written command's own flags and at most `positionals` arguments;
 * anything else is a usage error that names it. The CLI's own flags are split
 * off before.
 */
function parseCommand(argv: string[], options: CommandOptions, usageText: string, positionals: number) {
	const refuse = (message: string) => usage(`${message}\n${usageText}`);
	// Unknown flags are named here: Node's own message suggests passing the
	// flag after `--`, which this command would refuse as well.
	const { tokens } = parseArgs({ args: argv, options, allowPositionals: true, strict: false, tokens: true });
	const unknown = tokens.find((token) => token.kind === "option" && !Object.hasOwn(options, token.name));
	if (unknown?.kind === "option") throw refuse(`Unknown flag '${unknown.rawName}'.`);
	let parsed: { positionals: string[]; values: Record<string, string | undefined> };
	try {
		parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true }) as typeof parsed;
	} catch (error) {
		throw refuse(error instanceof Error ? error.message : String(error));
	}
	const extra = parsed.positionals[positionals];
	if (extra !== undefined) throw refuse(`Unexpected argument '${extra}'.`);
	return parsed;
}

function reportError(io: Io, error: CliError, asJson: boolean): void {
	io.stderr(
		asJson
			? JSON.stringify({ code: error.code, message: error.message, retryable: error.retryable })
			: `error: ${terminalText(error.message)}`
	);
}

export async function main(io: Io): Promise<ExitCodeValue> {
	let asJson = !io.isTty;
	try {
		const { globals, rest } = splitGlobals(io.argv);
		asJson = globals.json || !io.isTty;
		const [command, ...args] = rest;
		if (globals.help && (command === undefined || command === "help")) {
			io.stdout(HELP);
			return ExitCode.OK;
		}
		await new Runner(io, globals).run(command, args);
		return ExitCode.OK;
	} catch (error) {
		const failure = error instanceof CliError ? error : connectionFailure(error);
		reportError(io, failure, asJson);
		return failure.exitCode;
	}
}

/** Opens a URL with the platform's own opener. */
export function openBrowser(url: string, environ: Record<string, string | undefined>): Promise<boolean> {
	const platform = process.platform;
	if (platform === "linux" && !environ.DISPLAY && !environ.WAYLAND_DISPLAY) return Promise.resolve(false);
	const [command, args] =
		platform === "darwin"
			? ["open", [url]]
			: platform === "win32"
				? // Not `cmd /c start`: cmd treats the URL's & as a command separator.
					["rundll32", ["url.dll,FileProtocolHandler", url]]
				: ["xdg-open", [url]];
	return new Promise((resolve) => {
		try {
			const child = spawn(command, args as string[], { stdio: "ignore", detached: true });
			child.once("error", () => resolve(false));
			child.once("spawn", () => {
				child.unref();
				resolve(true);
			});
		} catch {
			resolve(false);
		}
	});
}
