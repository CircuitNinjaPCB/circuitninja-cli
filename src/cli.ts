/** The command line: global flags, discovery commands, `+` commands, and one command per tool. */
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";

import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";

import { describeFlags, type InputSources, type JsonSchema, toolArguments } from "./arguments";
import { login } from "./auth";
import { CLI_VERSION, Connection, connectionFailure } from "./connection";
import { CliError, ErrorKind, ExitCode, type ExitCodeValue, toolRefusal, usage } from "./errors";
import { CredentialStore } from "./store";
import { resolveTarget, type Target } from "./target";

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
  +login [--device] [--no-browser]   Sign in.
  +logout                            Forget the stored sign-in.
  list                               List the platform's tools.
  search <text>                      Find tools by name or description.
  get <tool>                         Show a tool's input and output schema.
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
		this.io.stdout(this.asJson || text === undefined ? JSON.stringify(data, null, 2) : text);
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

	private sources(): InputSources {
		return { readFile: (path) => readFile(path, "utf8"), readStdin: this.io.readStdin };
	}

	async run(command: string | undefined, args: string[]): Promise<void> {
		if (command === undefined || command === "help") {
			this.io.stdout(HELP);
			return;
		}
		if (command === "--version" || command === "version") {
			this.print({ version: CLI_VERSION }, CLI_VERSION);
			return;
		}
		switch (command) {
			case "+login":
				return this.login();
			case "+logout":
				await this.store.forget(this.target.key);
				this.print({ signed_out: true }, "Signed out.");
				return;
			case "list":
				return this.list(undefined);
			case "search":
				if (!args[0]) throw usage("search needs a text to look for.");
				return this.list(args.join(" ").toLowerCase());
			case "get":
				if (!args[0]) throw usage("get needs a tool name. `circuitninja list` names them.");
				return this.withConnection(async (connection) => this.print(this.findTool(await connection.tools(), args[0] ?? "")));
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
			const tool = this.findTool(await connection.tools(), name);
			if (this.globals.help) {
				this.io.stdout(toolHelp(tool));
				return;
			}
			const args = await toolArguments(tool.inputSchema as JsonSchema, flags, this.sources());
			if (this.globals.dryRun) {
				this.print({ tool: name, arguments: args });
				return;
			}
			let result: CallToolResult;
			try {
				result = (await connection.client.callTool({ name, arguments: args })) as CallToolResult;
			} catch (error) {
				throw connectionFailure(error);
			}
			if (result.isError) throw toolRefusal(refusalText(result));
			this.print(resultData(result));
		});
	}

	private async login(): Promise<void> {
		if (this.globals.device) {
			throw new CliError(
				ErrorKind.AUTH,
				"DEVICE_FLOW_UNAVAILABLE",
				"Sign-in with a device code is not served by the platform yet. Sign in on a machine with a browser, or set CIRCUITNINJA_TOKEN."
			);
		}
		await login(this.store, this.target, async (url) => {
			if (this.globals.noBrowser) {
				this.io.stderr(`Open this link on this machine to sign in:\n${url.href}`);
				return;
			}
			if (!(await this.io.openBrowser(url.href))) {
				throw new CliError(
					ErrorKind.AUTH,
					"NO_BROWSER",
					"No browser on this machine, and the platform does not serve sign-in with a device code yet. " +
						"Run `circuitninja +login --no-browser` and open the link where 127.0.0.1 is this machine, or set CIRCUITNINJA_TOKEN."
				);
			}
			this.io.stderr(`Opened the browser to sign in. If it did not open, visit:\n${url.href}`);
		});
		this.print({ signed_in: true, environment: this.target.key }, `Signed in to ${this.target.mcpUrl.origin}.`);
	}
}

function reportError(io: Io, error: CliError, asJson: boolean): void {
	io.stderr(
		asJson
			? JSON.stringify({ code: error.code, message: error.message, retryable: error.retryable })
			: `error: ${error.message}`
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
