/**
 * Sign-in with the platform's OAuth 2.1 server: dynamic client registration,
 * authorization code with PKCE, a loopback redirect, refresh. See
 * docs/contract.md "Sign-In" and "Tokens".
 */
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { auth, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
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

	get redirectUrl(): string | undefined {
		return this.options.interactive?.redirectUrl;
	}

	get clientMetadata(): OAuthClientMetadata {
		return {
			client_name: CLIENT_NAME,
			redirect_uris: this.redirectUrl ? [this.redirectUrl] : [],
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
		await this.options.store.update(this.options.target.key, (current) => ({ ...current, client }));
	}

	async tokens(): Promise<OAuthTokens | undefined> {
		return (await this.options.store.get(this.options.target.key)).tokens;
	}

	async saveTokens(tokens: OAuthTokens): Promise<void> {
		await this.options.store.update(this.options.target.key, (current) => ({ ...current, tokens }));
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
		response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		if (error) {
			const description = url.searchParams.get("error_description") ?? error;
			response.end(CALLBACK_PAGE("Sign-in was not completed", escapeHtml(description)));
			reject(notSignedIn(`Sign-in was not completed: ${description}`));
		} else if (url.searchParams.get("state") !== state || !received) {
			response.end(CALLBACK_PAGE("Sign-in was not completed", "This link does not belong to the sign-in the CLI started."));
			reject(notSignedIn("Sign-in was not completed: the redirect did not match this sign-in."));
		} else {
			response.end(CALLBACK_PAGE("Signed in to CircuitNinja", "You can close this tab and return to the terminal."));
			resolve(received);
		}
	});

	await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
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

/** Signs in afresh: drops the old tokens, sends the user to the browser, and stores the new tokens. */
export async function login(
	store: CredentialStore,
	target: Target,
	onAuthorizationUrl: (url: URL) => void | Promise<void>
): Promise<void> {
	const state = randomBytes(16).toString("base64url");
	const receiver = await startLoopbackReceiver(state);
	try {
		await store.update(target.key, ({ client }) => ({ client }));
		const provider = new CliOAuthProvider({
			store,
			target,
			interactive: { redirectUrl: receiver.redirectUrl, state, onAuthorizationUrl },
		});
		const first = await auth(provider, { serverUrl: target.mcpUrl, scope: SCOPE });
		if (first === "AUTHORIZED") return;
		const authorizationCode = await receiver.code;
		await auth(provider, { serverUrl: target.mcpUrl, scope: SCOPE, authorizationCode });
	} finally {
		receiver.close();
	}
}
