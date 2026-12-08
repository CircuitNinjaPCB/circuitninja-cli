/**
 * Sign-in with the platform's OAuth 2.1 server: dynamic client registration,
 * authorization code with PKCE, a loopback redirect; and refresh. See
 * docs/contract.md "Sign-In" and "Tokens".
 */
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import {
	auth,
	discoverOAuthServerInfo,
	type OAuthClientProvider,
	refreshAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import {
	InvalidClientError,
	InvalidGrantError,
	OAuthError,
	UnauthorizedClientError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import type {
	OAuthClientInformationMixed,
	OAuthClientMetadata,
	OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";

import { CliError, ErrorKind, notSignedIn } from "./errors";
import type { Credentials, CredentialStore } from "./store";
import type { Target } from "./target";

/** `offline_access` brings the refresh token that keeps a sign-in alive past the hour. */
export const SCOPE = "ordering offline_access";
export const CLIENT_NAME = "CircuitNinja CLI";
export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
export const CODE_GRANT = "authorization_code";
const CALLBACK_PATH = "/callback";
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
/** Refresh this long before the access token expires, so a call never starts with a dying token. */
export const REFRESH_MARGIN_MS = 60 * 1000;
/**
 * A whole refresh, all its requests together, gives up well before another
 * process may take the lock over (LOCK_STALE_MS).
 */
const REFRESH_TIMEOUT_MS = 20 * 1000;

type ProviderOptions = {
	store: CredentialStore;
	target: Target;
	interactive: {
		redirectUrl: string;
		state: string;
		onAuthorizationUrl: (url: URL) => void | Promise<void>;
	};
};

/**
 * The SDK's view of one +login: registers the client when needed, sends the
 * user to the browser, and stores the new tokens. Refresh never goes through
 * the SDK; see refreshSignIn.
 */
export class CliOAuthProvider implements OAuthClientProvider {
	private verifier: string | undefined;
	/**
	 * The client this sign-in registered. It is stored only with the tokens it
	 * brings: alone on disk it would sit beside refresh tokens another client
	 * issued, and their next refresh would be refused.
	 */
	private registered: OAuthClientInformationMixed | undefined;

	constructor(private readonly options: ProviderOptions) {}

	get redirectUrl(): string {
		return this.options.interactive.redirectUrl;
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
		return this.options.interactive.state;
	}

	/** A client registered for the device grant alone cannot take a redirect; this flow registers its own. */
	async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
		if (this.registered) return this.registered;
		const { client } = await this.options.store.get(this.options.target.key);
		return client && grantsOf(client).includes(CODE_GRANT) ? client : undefined;
	}

	saveClientInformation(client: OAuthClientInformationMixed): void {
		this.registered = client;
	}

	/** The stored tokens are ignored, and kept until the new ones arrive. */
	tokens(): undefined {
		return undefined;
	}

	/** The new tokens, in one write with the client that issued them when this sign-in registered one. */
	async saveTokens(tokens: OAuthTokens): Promise<void> {
		const registered = this.registered;
		await this.options.store.update(this.options.target.key, (current) => ({
			...current,
			...(registered ? { client: registered } : {}),
			tokens,
			expiresAt: expiryOf(tokens),
		}));
	}

	async redirectToAuthorization(url: URL): Promise<void> {
		await this.options.interactive.onAuthorizationUrl(url);
	}

	saveCodeVerifier(verifier: string): void {
		this.verifier = verifier;
	}

	codeVerifier(): string {
		if (!this.verifier) throw new Error("no PKCE verifier for this sign-in");
		return this.verifier;
	}

	/**
	 * A refused client is forgotten, so the next attempt registers again; the
	 * previous tokens stay until new ones arrive. A client this sign-in
	 * registered was never stored, so the stored one stays with its tokens.
	 */
	async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
		if (scope === "all" || scope === "client") {
			if (this.registered) this.registered = undefined;
			else await this.options.store.update(this.options.target.key, ({ client: _dropped, ...rest }) => rest);
		}
		if (scope === "all" || scope === "verifier") this.verifier = undefined;
	}
}

/** The grants a client registered for; the default of RFC 7591 when it says none. */
export const grantsOf = (client: OAuthClientInformationMixed): string[] =>
	(client as { grant_types?: string[] }).grant_types ?? [CODE_GRANT];

export const expiryOf = (tokens: OAuthTokens, now = Date.now()) =>
	tokens.expires_in === undefined ? undefined : now + tokens.expires_in * 1000;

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
	// After the server refuses the stored client, the SDK stops without one;
	// the next +login registers afresh.
	if (error instanceof Error && /client information is required/i.test(error.message)) {
		return notSignedIn("The platform no longer knows this CLI's registration. Run `circuitninja +login` again.");
	}
	return error;
}

const SIGN_IN_AGAIN = "Your sign-in has expired. Run `circuitninja +login`.";

/** Refusals that mean the refresh token or the client is gone for good. */
const isFinalRefusal = (error: unknown) =>
	error instanceof InvalidGrantError || error instanceof InvalidClientError || error instanceof UnauthorizedClientError;

export type RefreshOptions = {
	/** The access token the server just answered 401 to, if any. */
	refused?: string;
	now?: () => number;
	timeoutMs?: number;
};

/**
 * Returns an access token that is not known to be expired or refused,
 * refreshing the stored sign-in when needed. All refreshes run here, under the
 * credentials lock, so commands started together spend the single-use refresh
 * token once.
 */
export async function refreshSignIn(
	store: CredentialStore,
	target: Target,
	{ refused, now = Date.now, timeoutMs = REFRESH_TIMEOUT_MS }: RefreshOptions = {}
): Promise<string> {
	const due = (credentials: Credentials) =>
		refused !== undefined
			? credentials.tokens?.access_token === refused
			: credentials.expiresAt !== undefined && credentials.expiresAt - REFRESH_MARGIN_MS <= now();

	const before = await store.get(target.key);
	if (!before.tokens) throw notSignedIn();
	if (!due(before)) return before.tokens.access_token;

	return store.withLock(async () => {
		const current = await store.get(target.key);
		if (!current.tokens) throw notSignedIn();
		// Another command refreshed while this one waited for the lock.
		if (!due(current)) return current.tokens.access_token;
		const refreshToken = current.tokens.refresh_token;
		if (!refreshToken || !current.client) throw notSignedIn(SIGN_IN_AGAIN);

		// One deadline for every request of this refresh, counted from the lock.
		const deadline = AbortSignal.timeout(timeoutMs);
		const timedFetch: FetchLike = (url, init) =>
			fetch(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline });
		let tokens: OAuthTokens;
		try {
			const server = await discoverOAuthServerInfo(target.mcpUrl, { fetchFn: timedFetch });
			const resource = server.resourceMetadata?.resource;
			tokens = await refreshAuthorization(server.authorizationServerUrl, {
				metadata: server.authorizationServerMetadata,
				clientInformation: current.client,
				refreshToken,
				// Sent as the server names it: a URL object would add a trailing
				// slash, and login sends the string unchanged.
				resource,
				fetchFn: timedFetch,
			});
		} catch (error) {
			if (isFinalRefusal(error)) {
				await store.update(target.key, ({ tokens: _spent, expiresAt: _expiry, ...rest }) => rest);
				throw notSignedIn(SIGN_IN_AGAIN);
			}
			const reason = error instanceof Error ? printable(error.message) : String(error);
			throw new CliError(ErrorKind.UNAVAILABLE, "REFRESH_FAILED", `Cannot refresh the sign-in now: ${reason}`, true);
		}
		try {
			await store.update(target.key, (stored) => ({ ...stored, tokens, expiresAt: expiryOf(tokens, now()) }));
		} catch (error) {
			// The old refresh token is spent, and the new one is in memory only.
			if (!(error instanceof CliError)) throw error;
			throw new CliError(
				error.kind,
				error.code,
				`${error.message} The refreshed sign-in could not be kept: fix the file, then run \`circuitninja +login\`.`
			);
		}
		return tokens.access_token;
	});
}
