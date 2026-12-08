/**
 * A real MCP server over Streamable HTTP, shaped like the platform's ordering
 * endpoint: bearer auth, typed tools, refusals worded `CODE: message`. It is
 * a stand-in for the protocol, not a model of the platform's business rules.
 */
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

import snapshot from "../schema/tools.json";

/** Descriptions are prose, copied from the snapshot rather than retyped. */
function SNAPSHOT_DESCRIPTION(name: string): string {
	const tool = (snapshot as { name: string; description?: string }[]).find((entry) => entry.name === name);
	if (!tool?.description) throw new Error(`schema/tools.json has no ${name}`);
	return tool.description;
}

export const TOKEN = "test-token";
/** The client id /register gives a client registered for the authorization code grant. */
export const REGISTERED_CLIENT = "test-client";

export type Platform = {
	url: string;
	calls: { name: string; arguments: unknown }[];
	listCount: () => number;
	/** Refresh tokens presented to the token endpoint, in order. */
	refreshes: string[];
	/**
	 * Issues a refresh token the token endpoint accepts once, and only from the
	 * client it was issued to (by default the one /register names for the code flow).
	 */
	issueRefreshToken: (clientId?: string) => string;
	/** The `resource` parameter of each refresh request. */
	refreshResources: (string | null)[];
	/** Client registrations received. */
	registrations: () => number;
	/** The JSON bodies of the registrations, in order. */
	registrationBodies: Record<string, unknown>[];
	/** The bodies of the device authorization requests, in order. */
	deviceStarts: Record<string, unknown>[];
	/** The device_code polls received, as the form fields they carried. */
	devicePolls: Record<string, string>[];
	/** Makes the token endpoint answer 503, as during an outage. */
	tokenOutage: (on: boolean) => void;
	/**
	 * Makes the token endpoint refuse the code exchange of a client /register gave
	 * out, with 401 `invalid_client`, as the platform answers a client it does not accept.
	 */
	refuseRegisteredClients: (on: boolean) => void;
	close: () => Promise<void>;
};

export type PlatformOptions = {
	version?: string;
	/** The guide the server sends at initialize; null sends none. */
	instructions?: string | null;
	/** Serves upload_gerber with `content` renamed, as a server the CLI is too old for. */
	driftedUpload?: boolean;
	/** The largest request body /mcp accepts; larger ones answer 413. */
	maxBodyBytes?: number;
	/**
	 * A tool that fails after it is called, and how: `internal` refuses with
	 * INTERNAL_SERVER_ERROR, `drop` closes the connection without answering.
	 */
	failTool?: { name: "upload_gerber" | "get_price_quote"; how: "internal" | "drop" };
	/**
	 * Answers upload_gerber with text only, no structured content, although the
	 * tool declares an output schema; the server SDK would refuse to send it, so
	 * the answer is written below the SDK.
	 */
	unstructuredUpload?: boolean;
	/** The text submit_order refuses with. */
	refusal?: string;
	/** Answers every tools/call with 401, as when a token is revoked mid-session. */
	unauthorizedCalls?: boolean;
	/** Delays each OAuth metadata and token answer by this many ms, as on a slow network. */
	slowAuthMs?: number;
	/**
	 * Serves RFC 8628 device sign-in. `answers` is what the token endpoint says
	 * to each poll in turn (an OAuth error code, or "approve"); once it runs
	 * out the next poll is approved.
	 */
	device?: { answers?: string[]; expiresIn?: number; interval?: number };
};

export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
export const DEVICE_CODE = "device-secret-code";
export const USER_CODE = "ABCDEFGH";

/** As the platform's ordering tools take an order: its uid or pretty id. */
const OrderRef = z
	.string()
	.trim()
	.min(1)
	.max(64)
	.describe("The order's uid or pretty id, as returned by list_orders or create_order.");

/** The bills get_amount_due answers with, by order. */
const BILLS: Record<string, { invoice: Record<string, unknown> | null; payment_page_url: string | null }> = {
	"PAY-1": {
		invoice: { status: "AWAITING_PAYMENT", total_amount: "1210.00", currency: "CZK", variable_symbol: "2026001" },
		payment_page_url: "https://pay.example.test/invoices/1",
	},
	"PAID-1": { invoice: { status: "PAID", total_amount: "1210.00", currency: "CZK" }, payment_page_url: null },
	"NEW-1": { invoice: null, payment_page_url: null },
	"ODD-1": { invoice: { status: "AWAITING_PAYMENT" }, payment_page_url: "file:///etc/passwd" },
};

export const PLATFORM_INSTRUCTIONS = "Price with get_price_quote, then submit_order.";

const INTERNAL_FAILURE = {
	isError: true,
	content: [{ type: "text" as const, text: "INTERNAL_SERVER_ERROR: unexpected failure" }],
};

function buildServer(calls: Platform["calls"], version: string, options: PlatformOptions): McpServer {
	const instructions = options.instructions === undefined ? PLATFORM_INSTRUCTIONS : (options.instructions ?? undefined);
	const server = new McpServer({ name: "test-platform", version }, { instructions });
	const failsInside = (name: string) => options.failTool?.name === name && options.failTool.how === "internal";
	server.registerTool(
		"get_price_quote",
		{
			title: "Price a board",
			description: "Prices a board for a quantity.",
			annotations: { readOnlyHint: true },
			inputSchema: {
				quantity: z.number().int().describe("Boards to make."),
				layers: z.enum(["2", "4"]).optional(),
				thickness: z.string().optional(),
				organization_id: z.string().optional(),
				express: z.boolean().optional(),
				tags: z.array(z.string()).optional(),
				kinds: z.array(z.enum(["smd", "tht"])).nullish(),
				project_id: z.uuid().optional(),
				boards: z
					.array(z.object({ layers: z.number().describe("Copper layers."), finish: z.enum(["hasl", "enig"]).optional(), lead_time: z.number().int().min(24).max(240).multipleOf(24).optional() }))
					.optional(),
			},
			outputSchema: { total: z.number(), currency: z.string() },
		},
		async (args) => {
			calls.push({ name: "get_price_quote", arguments: args });
			if (failsInside("get_price_quote")) return INTERNAL_FAILURE;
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
				content: [
					{ type: "text", text: options.refusal ?? "BAD_REQUEST: thickness: 0.4 is not currently available. Available: 1.6" },
				],
			};
		}
	);
	// upload_gerber and get_amount_due as the platform serves them: the test
	// "the test platform serves the snapshot's tools" keeps these equal to
	// schema/tools.json.
	server.registerTool(
		"upload_gerber",
		{
			title: "Upload Gerber file",
			description: UPLOAD_DESCRIPTION,
			inputSchema: {
				order_uid: OrderRef,
				item_id: z
					.uuidv7()
					.optional()
					.describe(
						"The existing item to attach the file to: an item_uid from create_order or an id from get_order's items_without_files. Omit only to add a new item."
					),
				name: z
					.string()
					.trim()
					.min(1)
					.max(255)
					.describe(
						"Archive file name with extension, e.g. board.zip. Only Gerber archives are accepted: .zip, .rar, .7z and the tar family."
					),
				[options.driftedUpload ? "data" : "content"]: z.string().min(1).optional().describe("Base64 file content."),
				url: z.string().url().optional().describe("Public https URL of the file."),
				sha256: z
					.string()
					.regex(/^[0-9a-fA-F]{64}$/)
					.optional()
					.describe(
						"Hex SHA-256 of the file you read. Send it whenever you can: it is what proves the bytes arrived intact, and a mismatch is refused before anything is stored."
					),
			},
			outputSchema: {
				item_id: z.string(),
				file_id: z.string(),
				status: z.string(),
				validation: z.object({ typical_wait_seconds: z.number(), next: z.string() }).optional(),
			},
			annotations: { readOnlyHint: false },
		},
		async (args) => {
			calls.push({ name: "upload_gerber", arguments: args });
			if (failsInside("upload_gerber")) return INTERNAL_FAILURE;
			const content = (args as { content?: string }).content ?? "";
			const bytes = Buffer.from(content, "base64");
			if (bytes.toString("base64") !== content) {
				return { isError: true, content: [{ type: "text", text: "BAD_REQUEST: content is not canonical base64." }] };
			}
			if (args.sha256 && createHash("sha256").update(bytes).digest("hex") !== args.sha256.toLowerCase()) {
				return { isError: true, content: [{ type: "text", text: "BAD_REQUEST: sha256 does not match the content." }] };
			}
			const payload = {
				status: "completed",
				item_id: args.item_id ?? "0190a000-0000-7000-8000-000000000001",
				file_id: "0190a000-0000-7000-8000-000000000002",
				validation: { typical_wait_seconds: 60, next: "get_order" },
			};
			return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
		}
	);
	server.registerTool(
		"get_amount_due",
		{
			title: "Get amount due",
			description: AMOUNT_DUE_DESCRIPTION,
			inputSchema: { order_id: OrderRef.describe("The order's id, uid or pretty id.") },
			outputSchema: {
				invoice: z.looseObject({ status: z.string() }).nullable(),
				supplier: z.looseObject({}),
				payment_page_url: z.string().nullable(),
			},
			annotations: { readOnlyHint: true },
		},
		async ({ order_id }) => {
			calls.push({ name: "get_amount_due", arguments: { order_id } });
			const bill = BILLS[order_id];
			if (!bill) return { isError: true, content: [{ type: "text", text: `NOT_FOUND: No order ${order_id}.` }] };
			const payload = { ...bill, supplier: { name: "Test Supplier s.r.o." } };
			return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
		}
	);
	return server;
}

const UPLOAD_DESCRIPTION = SNAPSHOT_DESCRIPTION("upload_gerber");
const AMOUNT_DUE_DESCRIPTION = SNAPSHOT_DESCRIPTION("get_amount_due");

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

export async function startPlatform(options: PlatformOptions = {}): Promise<Platform> {
	const calls: Platform["calls"] = [];
	const refreshes: string[] = [];
	const refreshResources: (string | null)[] = [];
	/**
	 * Refresh tokens not yet used, with the client each was issued to; each works
	 * once and only for that client, as the platform rotates and binds them.
	 */
	const liveRefreshTokens = new Map<string, string>();
	/** Authorization codes not yet exchanged, with what /authorize was given. */
	const codes = new Map<string, { clientId: string; redirectUri: string; challenge: string }>();
	const accessTokens = new Set([TOKEN]);
	let issued = 0;
	let lists = 0;
	let registered = 0;
	const registrationBodies: Record<string, unknown>[] = [];
	const deviceStarts: Record<string, unknown>[] = [];
	const devicePolls: Record<string, string>[] = [];
	const deviceAnswers = [...(options.device?.answers ?? [])];
	const deviceClients = new Set<string>();
	let outage = false;
	let refuseRegistered = false;
	let origin = "";
	const issueRefreshToken = (clientId = REGISTERED_CLIENT) => {
		const token = `refresh-${++issued}`;
		liveRefreshTokens.set(token, clientId);
		return token;
	};
	const issueTokens = (response: import("node:http").ServerResponse, clientId: string) => {
		const access = `access-${issued + 1}`;
		accessTokens.add(access);
		return json(response, 200, {
			access_token: access,
			token_type: "Bearer",
			expires_in: 3600,
			refresh_token: issueRefreshToken(clientId),
			scope: "ordering offline_access",
		});
	};

	const handle = async (request: IncomingMessage, response: import("node:http").ServerResponse) => {
		const path = new URL(request.url ?? "/", "http://x").pathname;
		if (options.slowAuthMs && (path.startsWith("/.well-known/") || path === "/token")) {
			await new Promise((ok) => setTimeout(ok, options.slowAuthMs));
		}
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
				...(options.device && { device_authorization_endpoint: `${origin}/device/code` }),
				response_types_supported: ["code"],
				code_challenge_methods_supported: ["S256"],
				token_endpoint_auth_methods_supported: ["none"],
			});
		}
		if (path === "/register") {
			registered++;
			const metadata = (await body(request)) as Record<string, unknown>;
			registrationBodies.push(metadata);
			// As the platform: a client gets the device grant only if it asks for it.
			const forDevice = (metadata.grant_types as string[] | undefined)?.includes(DEVICE_GRANT);
			const clientId = forDevice ? `device-client-${registered}` : REGISTERED_CLIENT;
			if (forDevice) deviceClients.add(clientId);
			return json(response, 201, { ...metadata, client_id: clientId });
		}
		if (path === "/device/code" && options.device) {
			const start = (await body(request)) as Record<string, unknown>;
			deviceStarts.push(start);
			if (!deviceClients.has(String(start.client_id))) {
				return json(response, 400, { error: "invalid_client", error_description: "client is not registered for the device grant" });
			}
			return json(response, 200, {
				device_code: DEVICE_CODE,
				user_code: USER_CODE,
				verification_uri: `${origin}/app/device`,
				verification_uri_complete: `${origin}/app/device?user_code=${USER_CODE}`,
				expires_in: options.device.expiresIn ?? 600,
				interval: options.device.interval ?? 5,
			});
		}
		if (path === "/authorize") {
			// The user consents at once: the browser is sent back with a code.
			const query = new URL(request.url ?? "/", "http://x").searchParams;
			const redirectUri = query.get("redirect_uri") ?? "";
			const code = `code-${codes.size + 1}-${Date.now()}`;
			codes.set(code, { clientId: query.get("client_id") ?? "", redirectUri, challenge: query.get("code_challenge") ?? "" });
			const back = new URL(redirectUri);
			back.searchParams.set("code", code);
			back.searchParams.set("state", query.get("state") ?? "");
			response.writeHead(302, { location: back.href }).end();
			return;
		}
		if (path === "/token") {
			if (outage) return json(response, 503, { error: "temporarily_unavailable" });
			const params = await form(request);
			const clientId = params.get("client_id") ?? "";
			if (params.get("grant_type") === "authorization_code") {
				const granted = codes.get(params.get("code") ?? "");
				codes.delete(params.get("code") ?? "");
				const challenge = createHash("sha256")
					.update(params.get("code_verifier") ?? "")
					.digest("base64url");
				if (refuseRegistered && clientId === REGISTERED_CLIENT) {
					return json(response, 401, { error: "invalid_client", error_description: "client is not accepted" });
				}
				if (
					!granted ||
					granted.clientId !== clientId ||
					granted.redirectUri !== params.get("redirect_uri") ||
					granted.challenge !== challenge
				) {
					return json(response, 400, { error: "invalid_grant" });
				}
				return issueTokens(response, clientId);
			}
			if (params.get("grant_type") === DEVICE_GRANT) {
				devicePolls.push(Object.fromEntries(params));
				const answer = deviceAnswers.shift() ?? "approve";
				if (params.get("device_code") !== DEVICE_CODE) return json(response, 400, { error: "invalid_grant" });
				if (answer !== "approve") return json(response, 400, { error: answer, error_description: `the answer is ${answer}` });
				return issueTokens(response, clientId);
			}
			const presented = params.get("refresh_token") ?? "";
			refreshes.push(presented);
			refreshResources.push(params.get("resource"));
			// Slow enough that two processes refreshing at once overlap.
			await new Promise((ok) => setTimeout(ok, 50));
			// A refresh token works once, and only for the client it was issued to.
			const boundTo = liveRefreshTokens.get(presented);
			if (params.get("grant_type") !== "refresh_token" || boundTo === undefined || boundTo !== clientId) {
				return json(response, 400, { error: "invalid_grant" });
			}
			liveRefreshTokens.delete(presented);
			return issueTokens(response, clientId);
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
		const declared = Number(request.headers["content-length"] ?? 0);
		if (options.maxBodyBytes !== undefined && declared > options.maxBodyBytes) {
			request.resume();
			return json(response, 413, { error: "payload_too_large" });
		}
		const parsed = await body(request);
		const call = parsed as { method?: string; params?: { name?: string } } | undefined;
		if (options.unauthorizedCalls && call?.method === "tools/call") {
			response.writeHead(401, { "WWW-Authenticate": `Bearer error="invalid_token"` }).end();
			return;
		}
		if (options.unstructuredUpload && call?.method === "tools/call" && call.params?.name === "upload_gerber") {
			calls.push({ name: "upload_gerber", arguments: call.params });
			const payload = { status: "completed", item_id: "0190a000-0000-7000-8000-000000000001" };
			return json(response, 200, {
				jsonrpc: "2.0",
				id: (parsed as { id?: unknown }).id,
				result: { content: [{ type: "text", text: JSON.stringify(payload) }] },
			});
		}
		if (options.failTool?.how === "drop" && call?.method === "tools/call" && call.params?.name === options.failTool.name) {
			calls.push({ name: options.failTool.name, arguments: call.params });
			request.socket.destroy();
			return;
		}
		if ((parsed as { method?: string } | undefined)?.method === "tools/list") lists++;
		const server = buildServer(calls, options.version ?? "1.0.0", options);
		const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
		response.on("close", () => {
			void transport.close();
			void server.close();
		});
		await server.connect(transport);
		await transport.handleRequest(request, response, parsed);
	};
	// A client that gives up mid-request (a timeout) closes the stream under the
	// handler; that ends this one request, never the test run.
	const http: Server = createServer((request, response) => {
		handle(request, response).catch(() => response.destroy());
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
		registrationBodies,
		deviceStarts,
		devicePolls,
		tokenOutage: (on) => {
			outage = on;
		},
		refuseRegisteredClients: (on) => {
			refuseRegistered = on;
		},
		close: () => new Promise((ok) => http.close(() => ok())),
	};
}
