/** One MCP session with the platform, and the tool list it serves. */
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { ErrorCode, McpError, type Tool } from "@modelcontextprotocol/sdk/types.js";

import packageJson from "../package.json";
import { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";

import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";

import { printable, refreshSignIn } from "./auth";
import { CliError, ErrorKind, notSignedIn, usage } from "./errors";
import { cacheDir, type CredentialStore, readCache, writeCache } from "./store";
import type { Target } from "./target";

export const CLI_VERSION = packageJson.version;
const TOOL_LIST_TTL_MS = 24 * 60 * 60 * 1000;

type ToolListCache = {
	fetchedAt: number;
	serverVersion: string | undefined;
	tools: Tool[];
};

export type ConnectOptions = {
	target: Target;
	store: CredentialStore;
	environ: Record<string, string | undefined>;
	now?: () => number;
};

/** Network and HTTP failures, worded for the caller. */
export function connectionFailure(error: unknown, endpoint?: URL): CliError {
	if (error instanceof CliError) return error;
	if (error instanceof UnauthorizedError) return notSignedIn();
	if (error instanceof OAuthError) {
		return notSignedIn(`Sign-in failed: ${printable(error.message)}. Run \`circuitninja +login\`.`);
	}
	if (error instanceof McpError) {
		if (error.code === ErrorCode.InvalidParams) return usage(printable(error.message));
		return new CliError(ErrorKind.UNAVAILABLE, "PROTOCOL_ERROR", printable(error.message), true);
	}
	if (error instanceof StreamableHTTPError) {
		if (error.code === 401) return notSignedIn();
		if (error.code === 403) {
			return new CliError(ErrorKind.AUTH, "FORBIDDEN", "This sign-in may not order. Run `circuitninja +login` again.");
		}
		if (error.code === 413) {
			return usage("The request is too large for the platform (413). A file sent with +upload must be smaller.");
		}
		if (error.code === 404) {
			return usage(`No MCP endpoint at ${endpoint?.href ?? "this address"}. Check --env or CIRCUITNINJA_URL.`);
		}
		if (error.code !== undefined && error.code >= 500) {
			return new CliError(ErrorKind.UNAVAILABLE, "SERVER_ERROR", `The platform answered ${error.code}. Try again.`, true);
		}
		if (error.code !== undefined) {
			return new CliError(ErrorKind.UNAVAILABLE, "HTTP_ERROR", `The platform answered ${error.code}.`);
		}
	}
	const message = error instanceof Error ? error.message : String(error);
	return new CliError(ErrorKind.UNAVAILABLE, "NETWORK", `Cannot reach the platform: ${message}`, true);
}

export class Connection {
	private constructor(
		readonly client: Client,
		private readonly options: ConnectOptions
	) {}

	static async open(options: ConnectOptions): Promise<Connection> {
		const fixed = options.environ.CIRCUITNINJA_TOKEN;
		const { store, target } = options;
		const now = options.now ?? Date.now;
		let token: string;
		try {
			token = fixed ?? (await refreshSignIn(store, target, undefined, now));
		} catch (error) {
			throw connectionFailure(error, target.mcpUrl);
		}

		// Every request carries the current token. A stored sign-in answered 401
		// is refreshed once, through refreshSignIn and its lock, and the request
		// sent again; the SDK never refreshes on its own.
		const authorized: FetchLike = async (url, init) => {
			const send = (bearer: string) => {
				const headers = new Headers(init?.headers);
				headers.set("Authorization", `Bearer ${bearer}`);
				return fetch(url, { ...init, headers });
			};
			const response = await send(token);
			if (response.status !== 401 || fixed) return response;
			await response.body?.cancel();
			token = await refreshSignIn(store, target, token, now);
			return send(token);
		};

		const transport = new StreamableHTTPClientTransport(target.mcpUrl, { fetch: authorized });
		// Answers are passed on as the server sent them, never judged against the
		// tool's output schema: the tool has acted by then (docs/contract.md
		// "Output"). Without this, the SDK judges them only in a process that
		// listed the tools itself, so a cached tool list would change the outcome.
		const client = new Client(
			{ name: "circuitninja-cli", version: CLI_VERSION },
			{ jsonSchemaValidator: { getValidator: () => (input) => ({ valid: true, data: input as never, errorMessage: undefined }) } }
		);
		try {
			await client.connect(transport);
		} catch (error) {
			throw connectionFailure(error, options.target.mcpUrl);
		}
		return new Connection(client, options);
	}

	private get cachePath(): string {
		return join(cacheDir(this.options.environ), `tools-${this.options.target.key}.json`);
	}

	/**
	 * The server's tools, from a cache younger than a day that the same server
	 * version wrote, unless `fresh`: the hand-written commands check their
	 * tools against the live list (docs/contract.md "Schema Cache And Drift").
	 */
	async tools(options: { fresh?: boolean } = {}): Promise<Tool[]> {
		const now = (this.options.now ?? Date.now)();
		const serverVersion = this.client.getServerVersion()?.version;
		const cached = options.fresh ? undefined : await readCache<ToolListCache>(this.cachePath).catch(() => undefined);
		if (cached && cached.serverVersion === serverVersion && now - cached.fetchedAt < TOOL_LIST_TTL_MS) {
			return cached.tools;
		}
		const tools: Tool[] = [];
		let cursor: string | undefined;
		try {
			do {
				const page = await this.client.listTools(cursor ? { cursor } : undefined);
				tools.push(...page.tools);
				cursor = page.nextCursor;
			} while (cursor);
		} catch (error) {
			throw connectionFailure(error);
		}
		await writeCache(this.cachePath, { fetchedAt: now, serverVersion, tools } satisfies ToolListCache).catch(() => {});
		return tools;
	}

	async close(): Promise<void> {
		await this.client.close().catch(() => {});
	}
}

/**
 * Error codes that mean the request never left this machine: a refused
 * connection or an unresolved name, as Node and Bun report them.
 */
const NEVER_SENT_CODES = new Set(["ECONNREFUSED", "ConnectionRefused", "ENOTFOUND", "EAI_AGAIN"]);

function neverSent(error: unknown): boolean {
	// The server answered both of these, so the request arrived; their text is
	// the server's and may quote any error.
	if (error instanceof StreamableHTTPError || error instanceof McpError) return false;
	for (let current = error, depth = 0; current && depth < 5; depth++) {
		const { code, cause } = current as { code?: unknown; cause?: unknown };
		if (typeof code === "string" && NEVER_SENT_CODES.has(code)) return true;
		current = cause;
	}
	return false;
}

/**
 * A tool call's failure. Once the request may have reached the server, the
 * tool may have acted, so the failure is never retryable (docs/contract.md
 * "Output").
 */
export function callFailure(failure: CliError, error?: unknown): CliError {
	if (!failure.retryable || (error !== undefined && neverSent(error))) return failure;
	return new CliError(
		failure.kind,
		failure.code,
		`${failure.message} The tool may have acted: check the state with a reading tool before calling it again.`,
		false
	);
}
