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

export async function startPlatform(options: { version?: string } = {}): Promise<Platform> {
	const calls: Platform["calls"] = [];
	let lists = 0;
	const http: Server = createServer(async (request, response) => {
		if (request.headers.authorization !== `Bearer ${TOKEN}`) {
			response.writeHead(401, { "WWW-Authenticate": 'Bearer error="invalid_token"' }).end();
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
	return {
		url: `http://127.0.0.1:${port}`,
		calls,
		listCount: () => lists,
		close: () => new Promise((ok) => http.close(() => ok())),
	};
}
