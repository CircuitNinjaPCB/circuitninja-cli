import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CredentialStore } from "../src/store";
import { resolveTarget } from "../src/target";
import { startPlatform } from "./platform";

import { CliOAuthProvider, login, startLoopbackReceiver } from "../src/auth";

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
