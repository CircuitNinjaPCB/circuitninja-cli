import { expect, test } from "bun:test";

import { startLoopbackReceiver } from "../src/auth";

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

test("a redirect with another state is refused", async () => {
	const receiver = await startLoopbackReceiver("state-1");
	const refusal = receiver.code.catch((error: Error) => error.message);
	await fetch(`${receiver.redirectUrl}?code=abc&state=other`);
	expect(await refusal).toContain("did not match this sign-in");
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
