/** One MCP session with the platform, and the tool list it serves. */
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

import packageJson from "../package.json";
import { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";

import { CliOAuthProvider, printable, refreshIfDue } from "./auth";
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
	if (error instanceof StreamableHTTPError) {
		if (error.code === 401) return notSignedIn();
		if (error.code === 403) {
			return new CliError(ErrorKind.AUTH, "FORBIDDEN", "This sign-in may not order. Run `circuitninja +login` again.");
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
		const token = options.environ.CIRCUITNINJA_TOKEN;
		if (!token) {
			if (!(await options.store.get(options.target.key)).tokens) throw notSignedIn();
			await refreshIfDue(options.store, options.target, (options.now ?? Date.now)()).catch((error) => {
				throw connectionFailure(error, options.target.mcpUrl);
			});
		}

		const transport = new StreamableHTTPClientTransport(options.target.mcpUrl, token
			? { requestInit: { headers: { Authorization: `Bearer ${token}` } } }
			: { authProvider: new CliOAuthProvider({ store: options.store, target: options.target }) });
		const client = new Client({ name: "circuitninja-cli", version: CLI_VERSION });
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

	/** The server's tools, from a cache younger than a day that the same server version wrote. */
	async tools(): Promise<Tool[]> {
		const now = (this.options.now ?? Date.now)();
		const serverVersion = this.client.getServerVersion()?.version;
		const cached = await readCache<ToolListCache>(this.cachePath).catch(() => undefined);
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
