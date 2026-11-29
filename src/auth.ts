/**
 * Sign-in with the platform's OAuth 2.1 server: dynamic client registration,
 * authorization code with PKCE, a loopback redirect, refresh. See
 * docs/contract.md "Sign-In" and "Tokens".
 */
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { auth, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {
	OAuthClientInformationMixed,
	OAuthClientMetadata,
	OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";

import { notSignedIn } from "./errors";
import type { CredentialStore } from "./store";
import type { Target } from "./target";

/** `offline_access` brings the refresh token that keeps a sign-in alive past the hour. */
export const SCOPE = "ordering offline_access";
export const CLIENT_NAME = "CircuitNinja CLI";
const CALLBACK_PATH = "/callback";
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
/**
 * The SDK refreshes only for a provider that has a redirect URL; outside
 * +login nothing listens, so any browser step fails as "not signed in".
 */
const IDLE_REDIRECT_URL = `http://127.0.0.1${CALLBACK_PATH}`;
/** Refresh this long before the access token expires, so a call never starts with a dying token. */
export const REFRESH_MARGIN_MS = 60 * 1000;

type ProviderOptions = {
	store: CredentialStore;
	target: Target;
	/** Set during +login only. Without it, a sign-in that needs the browser fails as "not signed in". */
	interactive?: {
		redirectUrl: string;
		state: string;
		onAuthorizationUrl: (url: URL) => void | Promise<void>;
	};
};

/** Keeps the client registration and tokens in the credential store. */
export class CliOAuthProvider implements OAuthClientProvider {
	private verifier: string | undefined;

	constructor(private readonly options: ProviderOptions) {}

	get redirectUrl(): string {
		return this.options.interactive?.redirectUrl ?? IDLE_REDIRECT_URL;
	}

	get clientMetadata(): OAuthClientMetadata {
		return {
			client_name: CLIENT_NAME,
			redirect_uris: [this.redirectUrl],
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
			scope: SCOPE,
		};
	}

	state(): string {
		if (!this.options.interactive) throw notSignedIn();
		return this.options.interactive.state;
	}

	async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
		return (await this.options.store.get(this.options.target.key)).client;
	}

	async saveClientInformation(client: OAuthClientInformationMixed): Promise<void> {
		// Registering again happens only on the way to the browser.
		if (!this.options.interactive) throw notSignedIn("Your sign-in has expired. Run `circuitninja +login`.");
		await this.options.store.update(this.options.target.key, (current) => ({ ...current, client }));
	}

	/** During +login the stored tokens are ignored, and kept until the new ones arrive. */
	async tokens(): Promise<OAuthTokens | undefined> {
		if (this.options.interactive) return undefined;
		return (await this.options.store.get(this.options.target.key)).tokens;
	}

	async saveTokens(tokens: OAuthTokens): Promise<void> {
		const expiresAt = tokens.expires_in === undefined ? undefined : Date.now() + tokens.expires_in * 1000;
		await this.options.store.update(this.options.target.key, (current) => ({ ...current, tokens, expiresAt }));
	}

	async redirectToAuthorization(url: URL): Promise<void> {
		if (!this.options.interactive) throw notSignedIn("Your sign-in has expired. Run `circuitninja +login`.");
		await this.options.interactive.onAuthorizationUrl(url);
	}

	saveCodeVerifier(verifier: string): void {
		this.verifier = verifier;
	}

	codeVerifier(): string {
		if (!this.verifier) throw new Error("no PKCE verifier for this sign-in");
		return this.verifier;
	}

	async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
		const key = this.options.target.key;
		// A failed +login leaves the previous sign-in as it was.
		if (this.options.interactive && scope !== "verifier") return;
		if (scope === "all") await this.options.store.forget(key);
		if (scope === "client") await this.options.store.update(key, ({ tokens }) => ({ tokens }));
		if (scope === "tokens") await this.options.store.update(key, ({ client }) => ({ client }));
		if (scope === "verifier") this.verifier = undefined;
	}
}

const CALLBACK_PAGE = (title: string, body: string) =>
	`<!doctype html><meta charset="utf-8"><title>${title}</title>` +
	`<body style="font:16px system-ui;max-width:32rem;margin:15vh auto;padding:0 1rem">` +
	`<h1 style="font-size:1.4rem">${title}</h1><p>${body}</p></body>`;

/** Drops control characters, so text from the network cannot drive the terminal. */
export const printable = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");

const escapeHtml = (text: string) =>
	text.replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char] ?? char);

export type LoopbackReceiver = {
	redirectUrl: string;
	/** Resolves with the authorization code the browser brings back. */
	code: Promise<string>;
	close: () => void;
};

/** Listens on a loopback port the system picks for the one redirect of this sign-in. */
export async function startLoopbackReceiver(state: string, timeoutMs = LOGIN_TIMEOUT_MS): Promise<LoopbackReceiver> {
	let resolve!: (code: string) => void;
	let reject!: (error: Error) => void;
	const code = new Promise<string>((ok, fail) => {
		resolve = ok;
		reject = fail;
	});

	const server: Server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		if (url.pathname !== CALLBACK_PATH) {
			response.writeHead(404).end();
			return;
		}
		const error = url.searchParams.get("error");
		const received = url.searchParams.get("code");
		const html = { "content-type": "text/html; charset=utf-8" };
		// A request without this sign-in's state did not come from the platform's
		// redirect; it is answered and ignored, so it cannot end the sign-in.
		if (url.searchParams.get("state") !== state) {
			response
				.writeHead(400, html)
				.end(CALLBACK_PAGE("Not this sign-in", "This link does not belong to the sign-in the CLI started."));
			return;
		}
		response.writeHead(200, html);
		if (error || !received) {
			const description = printable(url.searchParams.get("error_description") ?? error ?? "no code was returned");
			response.end(CALLBACK_PAGE("Sign-in was not completed", escapeHtml(description)));
			reject(notSignedIn(`Sign-in was not completed: ${description}`));
		} else {
			response.end(CALLBACK_PAGE("Signed in to CircuitNinja", "You can close this tab and return to the terminal."));
			resolve(received);
		}
	});

	await new Promise<void>((ok, fail) => {
		server.once("error", (error) =>
			fail(notSignedIn(`Cannot open a local port for the sign-in redirect (${error.message}). Set CIRCUITNINJA_TOKEN instead.`))
		);
		server.listen(0, "127.0.0.1", ok);
	});
	const { port } = server.address() as AddressInfo;
	const timer = setTimeout(() => reject(notSignedIn("Sign-in timed out. Run `circuitninja +login` again.")), timeoutMs);
	const close = () => {
		clearTimeout(timer);
		server.close();
	};
	// The port stays open until login() closes it after the token exchange: the
	// browser may repeat the redirect, and it must not meet a closed port.
	code.then(
		() => clearTimeout(timer),
		() => clearTimeout(timer)
	);

	return { redirectUrl: `http://127.0.0.1:${port}${CALLBACK_PATH}`, code, close };
}

/**
 * Signs in afresh through the browser. The previous sign-in stays until the
 * new tokens are stored, so an abandoned +login changes nothing.
 */
export async function login(
	store: CredentialStore,
	target: Target,
	onAuthorizationUrl: (url: URL) => void | Promise<void>,
	timeoutMs = LOGIN_TIMEOUT_MS
): Promise<void> {
	const state = randomBytes(16).toString("base64url");
	const receiver = await startLoopbackReceiver(state, timeoutMs);
	try {
		const provider = new CliOAuthProvider({
			store,
			target,
			interactive: { redirectUrl: receiver.redirectUrl, state, onAuthorizationUrl },
		});
		const first = await auth(provider, { serverUrl: target.mcpUrl, scope: SCOPE });
		if (first === "AUTHORIZED") return;
		const authorizationCode = await receiver.code;
		await auth(provider, { serverUrl: target.mcpUrl, scope: SCOPE, authorizationCode });
	} catch (error) {
		throw authFailure(error);
	} finally {
		receiver.close();
	}
}

/** An OAuth failure, worded as a sign-in problem. */
export function authFailure(error: unknown): unknown {
	if (error instanceof OAuthError) {
		return notSignedIn(`Sign-in failed: ${printable(error.message)}. Run \`circuitninja +login\`.`);
	}
	return error;
}

/**
 * Refreshes a stored sign-in that has expired or is about to, holding the
 * credentials lock so concurrent commands spend the refresh token once.
 */
export async function refreshIfDue(store: CredentialStore, target: Target, now = Date.now()): Promise<void> {
	const due = (expiresAt: number | undefined) => expiresAt !== undefined && expiresAt - REFRESH_MARGIN_MS <= now;
	if (!due((await store.get(target.key)).expiresAt)) return;
	await store.withLock(async () => {
		const current = await store.get(target.key);
		if (!due(current.expiresAt)) return;
		if (!current.tokens?.refresh_token) throw notSignedIn("Your sign-in has expired. Run `circuitninja +login`.");
		try {
			await auth(new CliOAuthProvider({ store, target }), { serverUrl: target.mcpUrl, scope: SCOPE });
		} catch (error) {
			throw authFailure(error);
		}
	});
}
