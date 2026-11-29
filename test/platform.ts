/**
 * A real MCP server over Streamable HTTP, shaped like the platform's ordering
 * endpoint: bearer auth, typed tools, refusals worded `CODE: message`. It is
 * a stand-in for the protocol, not a model of the platform's business rules.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

export const TOKEN = "test-token";

export type Platform = {
	url: string;
	calls: { name: string; arguments: unknown }[];
	listCount: () => number;
	/** Refresh tokens presented to the token endpoint, in order. */
	refreshes: string[];
	/** Issues a refresh token the token endpoint accepts once. */
	issueRefreshToken: () => string;
	/** The `resource` parameter of each refresh request. */
	refreshResources: (string | null)[];
	/** Client registrations received. */
	registrations: () => number;
	/** Makes the token endpoint answer 503, as during an outage. */
	tokenOutage: (on: boolean) => void;
	close: () => Promise<void>;
};

function buildServer(calls: Platform["calls"], version: string): McpServer {
	const server = new McpServer({ name: "test-platform", version });
	server.registerTool(
		"get_price_quote",
		{
			title: "Price a board",
			description: "Prices a board for a quantity.",
			inputSchema: {
				quantity: z.number().int().describe("Boards to make."),
				layers: z.enum(["2", "4"]).optional(),
				thickness: z.string().optional(),
				organization_id: z.string().optional(),
				express: z.boolean().optional(),
				tags: z.array(z.string()).optional(),
				kinds: z.array(z.enum(["smd", "tht"])).nullish(),
				project_id: z.uuid().optional(),
			},
			outputSchema: { total: z.number(), currency: z.string() },
		},
		async (args) => {
			calls.push({ name: "get_price_quote", arguments: args });
			const payload = { total: args.quantity * 10, currency: "EUR" };
			return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
		}
	);
	server.registerTool(
		"submit_order",
		{
			title: "Submit an order",
			description: "Submits the order.",
			inputSchema: { order: z.string() },
		},
		async (args) => {
			calls.push({ name: "submit_order", arguments: args });
			return {
				isError: true,
				content: [{ type: "text", text: "BAD_REQUEST: thickness: 0.4 is not currently available. Available: 1.6" }],
			};
		}
	);
	return server;
}

async function body(request: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk as Buffer);
	const text = Buffer.concat(chunks).toString("utf8");
	return text ? JSON.parse(text) : undefined;
}

async function form(request: IncomingMessage): Promise<URLSearchParams> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk as Buffer);
	return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

const json = (response: import("node:http").ServerResponse, status: number, value: unknown) =>
	response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));

export async function startPlatform(options: { version?: string } = {}): Promise<Platform> {
	const calls: Platform["calls"] = [];
	const refreshes: string[] = [];
	const refreshResources: (string | null)[] = [];
	/** Refresh tokens not yet used; each works once, as the platform rotates them. */
	const liveRefreshTokens = new Set<string>();
	const accessTokens = new Set([TOKEN]);
	let issued = 0;
	let lists = 0;
	let registered = 0;
	let outage = false;
	let origin = "";
	const issueRefreshToken = () => {
		const token = `refresh-${++issued}`;
		liveRefreshTokens.add(token);
		return token;
	};

	const http: Server = createServer(async (request, response) => {
		const path = new URL(request.url ?? "/", "http://x").pathname;
		if (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp") {
			// As the platform serves it: the origin, without a trailing slash.
			return json(response, 200, { resource: origin, authorization_servers: [origin] });
		}
		if (path === "/.well-known/oauth-authorization-server") {
			return json(response, 200, {
				issuer: origin,
				authorization_endpoint: `${origin}/authorize`,
				token_endpoint: `${origin}/token`,
				registration_endpoint: `${origin}/register`,
				response_types_supported: ["code"],
				code_challenge_methods_supported: ["S256"],
				token_endpoint_auth_methods_supported: ["none"],
			});
		}
		if (path === "/register") {
			registered++;
			const metadata = (await body(request)) as Record<string, unknown>;
			return json(response, 201, { ...metadata, client_id: "test-client" });
		}
		if (path === "/token") {
			if (outage) return json(response, 503, { error: "temporarily_unavailable" });
			const params = await form(request);
			const presented = params.get("refresh_token") ?? "";
			refreshes.push(presented);
			refreshResources.push(params.get("resource"));
			// Slow enough that two processes refreshing at once overlap.
			await new Promise((ok) => setTimeout(ok, 50));
			if (params.get("grant_type") !== "refresh_token" || !liveRefreshTokens.delete(presented)) {
				return json(response, 400, { error: "invalid_grant" });
			}
			const access = `access-${issued + 1}`;
			accessTokens.add(access);
			return json(response, 200, {
				access_token: access,
				token_type: "Bearer",
				expires_in: 3600,
				refresh_token: issueRefreshToken(),
				scope: "ordering offline_access",
			});
		}
		if (path !== "/mcp") {
			response.writeHead(404).end();
			return;
		}
		const presented = request.headers.authorization?.replace(/^Bearer /, "") ?? "";
		if (!accessTokens.has(presented)) {
			response
				.writeHead(401, {
					"WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
				})
				.end();
			return;
		}
		const parsed = await body(request);
		if ((parsed as { method?: string } | undefined)?.method === "tools/list") lists++;
		const server = buildServer(calls, options.version ?? "1.0.0");
		const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
		response.on("close", () => {
			void transport.close();
			void server.close();
		});
		await server.connect(transport);
		await transport.handleRequest(request, response, parsed);
	});
	await new Promise<void>((ok) => http.listen(0, "127.0.0.1", ok));
	const { port } = http.address() as AddressInfo;
	origin = `http://127.0.0.1:${port}`;
	return {
		url: origin,
		calls,
		listCount: () => lists,
		refreshes,
		refreshResources,
		issueRefreshToken,
		registrations: () => registered,
		tokenOutage: (on) => {
			outage = on;
		},
		close: () => new Promise((ok) => http.close(() => ok())),
	};
}
