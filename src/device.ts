/**
 * Sign-in with a device code (RFC 8628), for a machine with no browser: the
 * user answers on another device while this one polls. See docs/contract.md
 * "Sign-In".
 */
import { discoverOAuthServerInfo } from "@modelcontextprotocol/sdk/client/auth.js";
import { OAuthTokensSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { OAuthClientInformationMixed } from "@modelcontextprotocol/sdk/shared/auth.js";

import { CLIENT_NAME, DEVICE_GRANT, expiryOf, grantsOf, printable, SCOPE } from "./auth";
import { CliError, ErrorKind } from "./errors";
import type { CredentialStore } from "./store";
import type { Target } from "./target";

/** The answer RFC 8628 §3.5 asks a client to assume when the platform names no interval. */
const DEFAULT_INTERVAL_S = 5;
/** What `slow_down` adds to the interval, for the rest of the sign-in. */
const SLOW_DOWN_S = 5;
/** One request to the platform gives up after this long. */
const REQUEST_TIMEOUT_MS = 15 * 1000;
const AGAIN = "Run `circuitninja +login --device` again";

export type DeviceHooks = {
	/** Where the code and links go: stderr. */
	show: (text: string) => void;
	now?: () => number;
	sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
	onInterrupt?: (handler: () => void) => () => void;
};

type DeviceStart = {
	deviceCode: string;
	userCode: string;
	verificationUri: string;
	verificationUriComplete: string | undefined;
	expiresInS: number;
	intervalS: number;
};

const deviceFailure = (code: string, message: string) => new CliError(ErrorKind.AUTH, code, message);

const sleepFor = (ms: number, signal: AbortSignal) =>
	new Promise<void>((done) => {
		if (signal.aborted) return done();
		const finish = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", finish);
			done();
		};
		const timer = setTimeout(finish, ms);
		signal.addEventListener("abort", finish);
	});

/** `ABCDEFGH` is read aloud and typed as `ABCD-EFGH`. */
export const groupCode = (code: string) => (/^[A-Za-z0-9]{5,}$/.test(code) ? code.replace(/(.{4})(?=.)/g, "$1-") : code);

type Json = Record<string, unknown>;

/** The answer body when it is a JSON object; anything else is no information. */
async function answerOf(response: Response): Promise<Json> {
	try {
		const value: unknown = await response.json();
		return value && typeof value === "object" ? (value as Json) : {};
	} catch {
		return {};
	}
}

const text = (value: unknown) => (typeof value === "string" ? printable(value) : undefined);

const serverFailure = (status: number) =>
	new CliError(ErrorKind.UNAVAILABLE, "SERVER_ERROR", `The platform answered ${status} during sign-in. Try again.`, true);

/** The platform's refusal of the request itself, worded for the user. */
function refusal(answer: Json): CliError {
	const reason = text(answer.error_description) ?? text(answer.error) ?? "no reason given";
	return deviceFailure("DEVICE_FAILED", `The platform refused the sign-in: ${reason}. ${AGAIN}.`);
}

async function registerDeviceClient(endpoint: string, signal: AbortSignal): Promise<OAuthClientInformationMixed> {
	// No redirect: the device grant needs none. Registration fixes no scope.
	const response = await fetch(endpoint, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			client_name: CLIENT_NAME,
			grant_types: [DEVICE_GRANT, "refresh_token"],
			token_endpoint_auth_method: "none",
		}),
		signal,
	});
	if (response.status >= 500) throw serverFailure(response.status);
	const answer = await answerOf(response);
	if (!response.ok || typeof answer.client_id !== "string") throw refusal(answer);
	return { ...answer, client_id: answer.client_id } as OAuthClientInformationMixed;
}

/** The platform no longer knows the client: a stored one is replaced, not retried. */
const CLIENT_REFUSED = "client_refused";

async function startDevice(endpoint: string, clientId: string, signal: AbortSignal): Promise<DeviceStart | typeof CLIENT_REFUSED> {
	const response = await fetch(endpoint, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ client_id: clientId, scope: SCOPE }),
		signal,
	});
	if (response.status >= 500) throw serverFailure(response.status);
	const answer = await answerOf(response);
	if (response.status === 400 && answer.error === "invalid_client") return CLIENT_REFUSED;
	const { device_code, user_code, verification_uri, expires_in, interval } = answer;
	if (
		!response.ok ||
		typeof device_code !== "string" ||
		typeof user_code !== "string" ||
		typeof verification_uri !== "string" ||
		typeof expires_in !== "number" ||
		expires_in <= 0
	) {
		throw refusal(answer);
	}
	return {
		deviceCode: device_code,
		userCode: user_code,
		verificationUri: verification_uri,
		verificationUriComplete: typeof answer.verification_uri_complete === "string" ? answer.verification_uri_complete : undefined,
		expiresInS: expires_in,
		intervalS: typeof interval === "number" && interval > 0 ? interval : DEFAULT_INTERVAL_S,
	};
}

const timed = (cancel: AbortSignal) => AbortSignal.any([cancel, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);

/**
 * Signs in through a device code. The previous sign-in, and the client it was
 * made with, stay until the new tokens are stored, so an abandoned
 * `+login --device` changes nothing.
 */
export async function deviceLogin(store: CredentialStore, target: Target, hooks: DeviceHooks): Promise<void> {
	const now = hooks.now ?? Date.now;
	const sleep = hooks.sleep ?? sleepFor;
	const cancel = new AbortController();
	const stopListening = hooks.onInterrupt?.(() => cancel.abort());
	const cancelled = () => deviceFailure("DEVICE_CANCELLED", "Sign-in cancelled. Nothing was changed.");
	try {
		const server = (await discoverOAuthServerInfo(target.mcpUrl)).authorizationServerMetadata as
			| (Record<string, unknown> & { token_endpoint: string; registration_endpoint?: string })
			| undefined;
		const deviceEndpoint = server?.device_authorization_endpoint;
		if (typeof deviceEndpoint !== "string" || !server?.registration_endpoint) {
			throw deviceFailure(
				"DEVICE_FLOW_UNAVAILABLE",
				"This platform does not offer sign-in with a device code. Sign in on a machine with a browser, or set CIRCUITNINJA_TOKEN."
			);
		}

		const stored = (await store.get(target.key)).client;
		const register = () => registerDeviceClient(server.registration_endpoint as string, timed(cancel.signal));
		let client = stored && grantsOf(stored).includes(DEVICE_GRANT) ? stored : await register();
		let start = await startDevice(deviceEndpoint, client.client_id, timed(cancel.signal));
		if (start === CLIENT_REFUSED && client === stored) {
			client = await register();
			start = await startDevice(deviceEndpoint, client.client_id, timed(cancel.signal));
		}
		if (start === CLIENT_REFUSED) throw refusal({ error: "invalid_client" });
		const deadline = now() + start.expiresInS * 1000;

		hooks.show(
			[
				`To sign in, open ${printable(start.verificationUri)} on any device and enter the code:`,
				"",
				`    ${printable(groupCode(start.userCode))}`,
				"",
				...(start.verificationUriComplete
					? [`Or open this link, which has the code filled in:`, printable(start.verificationUriComplete), ""]
					: []),
				`Waiting for you to answer; the code expires in ${Math.round(start.expiresInS / 60)} minutes. Ctrl-C cancels.`,
			].join("\n")
		);

		let intervalS = start.intervalS;
		for (;;) {
			await sleep(intervalS * 1000, cancel.signal);
			if (cancel.signal.aborted) throw cancelled();
			if (now() >= deadline) throw expired();

			let response: Response;
			try {
				response = await fetch(server.token_endpoint, {
					method: "POST",
					headers: { "content-type": "application/x-www-form-urlencoded" },
					body: new URLSearchParams({ grant_type: DEVICE_GRANT, device_code: start.deviceCode, client_id: client.client_id }),
					signal: timed(cancel.signal),
				});
			} catch (error) {
				if (cancel.signal.aborted) throw cancelled();
				throw error;
			}
			const answer = await answerOf(response);
			if (response.ok) {
				const tokens = OAuthTokensSchema.safeParse(answer);
				if (!tokens.success) throw refusal({});
				await store.update(target.key, (current) => ({
					...current,
					client,
					tokens: tokens.data,
					expiresAt: expiryOf(tokens.data, now()),
				}));
				return;
			}
			if (response.status >= 500) throw serverFailure(response.status);
			switch (answer.error) {
				case "authorization_pending":
					break;
				case "slow_down":
					intervalS += SLOW_DOWN_S;
					break;
				case "access_denied":
					throw deviceFailure("DEVICE_DENIED", `Sign-in was denied. If that was a mistake, ${AGAIN.toLowerCase()}.`);
				case "expired_token":
					throw expired();
				default:
					throw refusal(answer);
			}
		}
	} catch (error) {
		if (cancel.signal.aborted && !(error instanceof CliError && error.code === "DEVICE_CANCELLED")) throw cancelled();
		throw error;
	} finally {
		stopListening?.();
	}
}

const expired = () => deviceFailure("DEVICE_EXPIRED", `The sign-in code expired before it was answered. ${AGAIN} and answer within the time shown.`);
