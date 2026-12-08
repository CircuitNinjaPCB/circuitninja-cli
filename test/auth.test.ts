import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CredentialStore } from "../src/store";
import { resolveTarget } from "../src/target";
import { DEVICE_GRANT, REGISTERED_CLIENT, startPlatform } from "./platform";

import { CliOAuthProvider, login, refreshSignIn, startLoopbackReceiver } from "../src/auth";
import { CliError, ErrorKind } from "../src/errors";

test("the loopback receiver resolves with the code of a matching redirect", async () => {
	const receiver = await startLoopbackReceiver("state-1");
	expect(receiver.redirectUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
	const page = await fetch(`${receiver.redirectUrl}?code=abc&state=state-1`);
	expect(await page.text()).toContain("Signed in to CircuitNinja");
	expect(await receiver.code).toBe("abc");
	receiver.close();
});

test("a repeated redirect still gets the signed-in page while the sign-in finishes", async () => {
	// The platform's consent page can navigate to the redirect twice in a row;
	// the browser keeps the second one, so it must not meet a closed port.
	const receiver = await startLoopbackReceiver("state-1");
	await fetch(`${receiver.redirectUrl}?code=abc&state=state-1`);
	expect(await receiver.code).toBe("abc");
	const again = await fetch(`${receiver.redirectUrl}?code=abc&state=state-1`);
	expect(await again.text()).toContain("Signed in to CircuitNinja");
	receiver.close();
});

test("an error redirect names the reason", async () => {
	const receiver = await startLoopbackReceiver("state-1");
	const refusal = receiver.code.catch((error: Error) => error.message);
	await fetch(`${receiver.redirectUrl}?error=access_denied&error_description=${encodeURIComponent("The user said no")}&state=state-1`);
	expect(await refusal).toContain("The user said no");
	receiver.close();
});

test("an unfinished sign-in times out", async () => {
	const receiver = await startLoopbackReceiver("state-1", 20);
	const refusal = receiver.code.catch((error: Error) => error.message);
	expect(await refusal).toContain("timed out");
	receiver.close();
});

test("a redirect with another state is ignored and the sign-in goes on", async () => {
	const receiver = await startLoopbackReceiver("state-1");
	const forged = await fetch(`${receiver.redirectUrl}?error=access_denied&state=other`);
	expect(forged.status).toBe(400);
	await fetch(`${receiver.redirectUrl}?code=abc&state=state-1`);
	expect(await receiver.code).toBe("abc");
	receiver.close();
});

test("control characters in an error description never reach the terminal", async () => {
	const receiver = await startLoopbackReceiver("state-1");
	const refusal = receiver.code.catch((error: Error) => error.message);
	await fetch(`${receiver.redirectUrl}?error=x&error_description=${encodeURIComponent("bad\u001b[31m red")}&state=state-1`);
	const message = await refusal;
	expect(message).toContain("bad");
	expect(message).not.toContain("\u001b");
	receiver.close();
});

test("a +login that does not finish keeps the previous sign-in", async () => {
	const platform = await startPlatform();
	const home = await mkdtemp(join(tmpdir(), "circuitninja-auth-"));
	try {
		const store = new CredentialStore({ XDG_CONFIG_HOME: home });
		const target = resolveTarget(undefined, { CIRCUITNINJA_URL: platform.url });
		const previous = { access_token: "kept", token_type: "Bearer", refresh_token: "r" };
		await store.update(target.key, () => ({ client: { client_id: "test-client" }, tokens: previous }));
		const failure = await login(store, target, () => {}, 30).catch((error: Error) => error.message);
		expect(failure).toContain("timed out");
		expect((await store.get(target.key)).tokens).toEqual(previous);
	} finally {
		await platform.close();
		await rm(home, { recursive: true, force: true });
	}
});

test("during +login a refused client is forgotten, and the previous tokens stay", async () => {
	const home = await mkdtemp(join(tmpdir(), "circuitninja-auth-"));
	try {
		const store = new CredentialStore({ XDG_CONFIG_HOME: home });
		const target = resolveTarget(undefined, { CIRCUITNINJA_URL: "http://127.0.0.1:9" });
		const tokens = { access_token: "kept", token_type: "Bearer" };
		await store.update(target.key, () => ({ client: { client_id: "dead" }, tokens }));
		const provider = new CliOAuthProvider({
			store,
			target,
			interactive: { redirectUrl: "http://127.0.0.1:1/callback", state: "s", onAuthorizationUrl: () => {} },
		});
		await provider.invalidateCredentials("client");
		expect(await store.get(target.key)).toEqual({ tokens });
		await store.update(target.key, (current) => ({ ...current, client: { client_id: "dead" } }));
		await provider.invalidateCredentials("all");
		await provider.invalidateCredentials("tokens");
		expect(await store.get(target.key)).toEqual({ tokens });
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});

/** What `+login --device` stores: a client registered for the device grant, and its tokens. */
const DEVICE_CLIENT = { client_id: "device-client-1", grant_types: [DEVICE_GRANT, "refresh_token"], token_endpoint_auth_method: "none" };

async function withDeviceSignIn(
	work: (context: {
		platform: Awaited<ReturnType<typeof startPlatform>>;
		store: CredentialStore;
		target: ReturnType<typeof resolveTarget>;
		tokens: { access_token: string; token_type: string; refresh_token: string };
	}) => Promise<void>
): Promise<void> {
	const platform = await startPlatform();
	const home = await mkdtemp(join(tmpdir(), "circuitninja-auth-"));
	try {
		const store = new CredentialStore({ XDG_CONFIG_HOME: home });
		const target = resolveTarget(undefined, { CIRCUITNINJA_URL: platform.url });
		const tokens = { access_token: "device-access", token_type: "Bearer", refresh_token: platform.issueRefreshToken(DEVICE_CLIENT.client_id) };
		await store.update(target.key, () => ({ client: DEVICE_CLIENT, tokens, expiresAt: 0 }));
		await work({ platform, store, target, tokens });
	} finally {
		await platform.close();
		await rm(home, { recursive: true, force: true });
	}
}

test("the test platform refreshes a token only for the client it was issued to", async () => {
	await withDeviceSignIn(async ({ store, target }) => {
		await store.update(target.key, (current) => ({ ...current, client: { client_id: REGISTERED_CLIENT } }));
		const failure = await refreshSignIn(store, target).catch((error: CliError) => error);
		expect((failure as CliError).code).toBe("NOT_SIGNED_IN");
		expect((await store.get(target.key)).tokens).toBeUndefined();
	});
	await withDeviceSignIn(async ({ store, target }) => {
		expect(await refreshSignIn(store, target)).toMatch(/^access-/);
		expect((await store.get(target.key)).client).toEqual(DEVICE_CLIENT);
	});
});

/** The user declines on the platform's page: the browser returns with an error. */
const decline = async (url: URL) => {
	const back = new URL(url.searchParams.get("redirect_uri") ?? "");
	back.searchParams.set("error", "access_denied");
	back.searchParams.set("state", url.searchParams.get("state") ?? "");
	setTimeout(() => void fetch(back), 10);
};

test.each([
	[
		"there is no browser",
		() => {
			throw new CliError(ErrorKind.AUTH, "NO_BROWSER", "No browser on this machine.");
		},
	],
	["the user declines", decline],
	["it times out", () => {}],
] as const)("a +login that fails after registering a client keeps a device sign-in working (%s)", async (_case, onAuthorizationUrl) => {
	await withDeviceSignIn(async ({ platform, store, target, tokens }) => {
		const failure = await login(store, target, onAuthorizationUrl as (url: URL) => Promise<void>, 300).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(CliError);
		expect(platform.registrations()).toBe(1);
		expect(await store.get(target.key)).toEqual({ client: DEVICE_CLIENT, tokens, expiresAt: 0 });
		// The kept sign-in still refreshes: its token and its client belong together.
		expect(await refreshSignIn(store, target)).toMatch(/^access-/);
	});
});

test("a +login whose new client the platform refuses keeps the stored client and its tokens", async () => {
	await withDeviceSignIn(async ({ platform, store, target }) => {
		platform.refuseRegisteredClients(true);
		const before = await readFile(store.path, "utf8");
		// The browser follows the consent redirect; the code exchange is refused
		// with invalid_client, and the SDK forgets the client and tries again.
		const failure = await login(store, target, async (url) => {
			setTimeout(() => void fetch(url), 10);
		}).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(CliError);
		expect((failure as CliError).code).toBe("NOT_SIGNED_IN");
		// The retry found no code-grant client: the one this +login registered was forgotten.
		expect((failure as CliError).message).toContain("no longer knows this CLI's registration");
		expect(platform.registrations()).toBe(1);
		expect(await readFile(store.path, "utf8")).toEqual(before);
		expect(await refreshSignIn(store, target)).toMatch(/^access-/);
	});
});

test("a +login that finishes stores its new client together with its tokens", async () => {
	await withDeviceSignIn(async ({ store, target }) => {
		const writes: string[] = [];
		const update = store.update.bind(store);
		store.update = async (key, change) => {
			writes.push(key);
			return update(key, change);
		};
		// The browser follows the platform's consent redirect back to the CLI's port.
		await login(store, target, async (url) => {
			setTimeout(() => void fetch(url), 10);
		});
		expect(writes).toEqual([target.key]);
		const stored = await store.get(target.key);
		expect(stored.client?.client_id).toBe(REGISTERED_CLIENT);
		expect(stored.tokens?.access_token).toMatch(/^access-/);
		await update(target.key, (current) => ({ ...current, expiresAt: 0 }));
		expect(await refreshSignIn(store, target)).toMatch(/^access-/);
	});
});

test("a refresh gives up after its whole time budget, not after each request's", async () => {
	// Each of the refresh's requests is quick enough alone; together they pass the budget.
	const platform = await startPlatform({ slowAuthMs: 60 });
	const home = await mkdtemp(join(tmpdir(), "circuitninja-auth-"));
	try {
		const store = new CredentialStore({ XDG_CONFIG_HOME: home });
		const target = resolveTarget(undefined, { CIRCUITNINJA_URL: platform.url });
		const refreshToken = platform.issueRefreshToken();
		await store.update(target.key, () => ({
			client: { client_id: "test-client" },
			tokens: { access_token: "old", token_type: "Bearer", refresh_token: refreshToken },
			expiresAt: 0,
		}));
		const failure = await refreshSignIn(store, target, { timeoutMs: 150 }).catch((error: CliError) => error);
		expect(failure).toBeInstanceOf(CliError);
		expect((failure as CliError).code).toBe("REFRESH_FAILED");
	} finally {
		await platform.close();
		await rm(home, { recursive: true, force: true });
	}
});

test("two locks taken at once in one process do not overlap", async () => {
	const home = await mkdtemp(join(tmpdir(), "circuitninja-auth-"));
	try {
		const store = new CredentialStore({ XDG_CONFIG_HOME: home });
		let inside = 0;
		let overlapped = false;
		const work = () =>
			store.withLock(async () => {
				inside++;
				if (inside > 1) overlapped = true;
				await new Promise((ok) => setTimeout(ok, 30));
				inside--;
			});
		// The second starts while the first holds the lock.
		await Promise.all([work(), new Promise((ok) => setTimeout(ok, 10)).then(work)]);
		expect(overlapped).toBe(false);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});

test("a lock is reentrant within the work that holds it", async () => {
	const home = await mkdtemp(join(tmpdir(), "circuitninja-auth-"));
	try {
		const store = new CredentialStore({ XDG_CONFIG_HOME: home });
		const inner = await store.withLock(() => store.withLock(async () => "inner"));
		expect(inner).toBe("inner");
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});
