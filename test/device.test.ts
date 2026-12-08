import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CliOAuthProvider, refreshSignIn } from "../src/auth";
import { main } from "../src/cli";
import { ExitCode } from "../src/errors";
import { CredentialStore } from "../src/store";
import { resolveTarget } from "../src/target";
import { DEVICE_CODE, DEVICE_GRANT, type Platform, type PlatformOptions, REGISTERED_CLIENT, startPlatform } from "./platform";

let home: string;
beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "circuitninja-device-"));
});
afterEach(async () => {
	await rm(home, { recursive: true, force: true });
});

const environ = (platform: Platform) => ({ CIRCUITNINJA_URL: platform.url, XDG_CONFIG_HOME: join(home, "config") });
const storeFor = (platform: Platform) => new CredentialStore(environ(platform));
const keyOf = (platform: Platform) => new URL(platform.url).host;

type Outcome = { code: number; stdout: string; stderr: string; sleeps: number[]; opened: string[] };

/** Runs `+login --device` on a virtual clock: a sleep takes no real time. */
async function device(
	platform: Platform,
	options: { interrupt?: (cancel: () => void, sleeps: number[]) => void; argv?: string[] } = {}
): Promise<Outcome> {
	const out: string[] = [];
	const err: string[] = [];
	const sleeps: number[] = [];
	const opened: string[] = [];
	let clock = 1_000_000;
	let cancel: (() => void) | undefined;
	const code = await main({
		argv: options.argv ?? ["+login", "--device"],
		environ: environ(platform),
		stdout: (text) => out.push(text),
		stderr: (text) => err.push(text),
		readStdin: async () => "",
		isTty: false,
		openBrowser: async (url) => {
			opened.push(url);
			return true;
		},
		now: () => clock,
		sleep: async (ms) => {
			sleeps.push(ms);
			clock += ms;
			options.interrupt?.(() => cancel?.(), sleeps);
		},
		onInterrupt: (handler) => {
			cancel = handler;
			return () => {
				cancel = undefined;
			};
		},
	});
	return { code, stdout: out.join("\n"), stderr: err.join("\n"), sleeps, opened };
}

async function withDevice<T>(options: PlatformOptions["device"], work: (platform: Platform) => Promise<T>): Promise<T> {
	const platform = await startPlatform({ device: options ?? {} });
	try {
		return await work(platform);
	} finally {
		await platform.close();
	}
}

const errorOf = (outcome: Outcome) => JSON.parse(outcome.stderr.trim().split("\n").at(-1) ?? "");

describe("+login --device", () => {
	test("shows the code and links, polls through pending answers, and signs in", async () => {
		await withDevice({ answers: ["authorization_pending", "authorization_pending"] }, async (platform) => {
			const outcome = await device(platform);
			expect(outcome.code).toBe(ExitCode.OK);
			expect(JSON.parse(outcome.stdout)).toEqual({ signed_in: true, environment: keyOf(platform) });
			expect(outcome.stderr).toContain(`${platform.url}/app/device`);
			expect(outcome.stderr).toContain("ABCD-EFGH");
			expect(outcome.stderr).toContain(`${platform.url}/app/device?user_code=ABCDEFGH`);
			// Each poll waits the interval first; no browser is opened.
			expect(outcome.sleeps).toEqual([5000, 5000, 5000]);
			expect(outcome.opened).toEqual([]);
			expect(platform.devicePolls).toHaveLength(3);
			expect(platform.devicePolls[0]).toMatchObject({ grant_type: DEVICE_GRANT, device_code: DEVICE_CODE });
		});
	});

	test("registers for the device grant, with no redirect, and asks for one scope plus offline_access", async () => {
		await withDevice({}, async (platform) => {
			await device(platform);
			const [registration] = platform.registrationBodies;
			expect(registration?.grant_types).toEqual([DEVICE_GRANT, "refresh_token"]);
			expect(registration?.token_endpoint_auth_method).toBe("none");
			expect(registration?.redirect_uris).toBeUndefined();
			expect(platform.deviceStarts[0]).toMatchObject({ scope: "ordering offline_access" });
			expect(platform.devicePolls[0]?.client_id).toBe(platform.deviceStarts[0]?.client_id as string);
		});
	});

	test("never prints the device code or the tokens", async () => {
		await withDevice({}, async (platform) => {
			const outcome = await device(platform);
			const stored = (await storeFor(platform).get(keyOf(platform))).tokens;
			expect(outcome.stderr + outcome.stdout).not.toContain(DEVICE_CODE);
			expect(outcome.stderr + outcome.stdout).not.toContain(stored?.access_token ?? "missing");
		});
	});

	test("the tokens are stored like a browser sign-in, and refresh with the device client", async () => {
		await withDevice({}, async (platform) => {
			await device(platform);
			const store = storeFor(platform);
			const stored = await store.get(keyOf(platform));
			expect(stored.tokens?.refresh_token).toBe("refresh-1");
			expect(stored.expiresAt).toBe(1_000_000 + 5000 + 3600 * 1000);
			expect((stored.client as { client_id: string }).client_id).toBe(platform.deviceStarts[0]?.client_id as string);
			const target = resolveTarget(undefined, environ(platform));
			const refreshed = await refreshSignIn(store, target, { now: () => stored.expiresAt ?? 0 });
			expect(platform.refreshes).toEqual(["refresh-1"]);
			expect(refreshed).not.toBe(stored.tokens?.access_token);
		});
	});

	test("slow_down adds five seconds to every later wait", async () => {
		await withDevice({ answers: ["slow_down", "authorization_pending"] }, async (platform) => {
			const outcome = await device(platform);
			expect(outcome.code).toBe(ExitCode.OK);
			expect(outcome.sleeps).toEqual([5000, 10000, 10000]);
		});
	});

	test("a denial exits 3 with its own code and keeps the previous sign-in", async () => {
		await withDevice({ answers: ["access_denied"] }, async (platform) => {
			const store = storeFor(platform);
			await store.update(keyOf(platform), () => ({
				client: { client_id: "test-client" },
				tokens: { access_token: "previous", token_type: "Bearer" },
			}));
			const outcome = await device(platform);
			expect(outcome.code).toBe(ExitCode.AUTH);
			const error = errorOf(outcome);
			expect(error).toMatchObject({ code: "DEVICE_DENIED", retryable: false });
			expect(error.message).toContain("+login --device");
			const stored = await store.get(keyOf(platform));
			expect(stored.tokens?.access_token).toBe("previous");
			expect((stored.client as { client_id: string }).client_id).toBe("test-client");
		});
	});

	test.each([
		["is denied", ["access_denied"], undefined, "DEVICE_DENIED"],
		["expires", ["expired_token"], undefined, "DEVICE_EXPIRED"],
		["is refused", ["invalid_grant"], undefined, "DEVICE_FAILED"],
		["is cancelled", ["authorization_pending"], (cancel: () => void) => cancel(), "DEVICE_CANCELLED"],
	] as const)("a +login --device that %s keeps a browser sign-in working", async (_case, answers, interrupt, code) => {
		await withDevice({ answers: [...answers] }, async (platform) => {
			const store = storeFor(platform);
			const signIn = {
				client: { client_id: REGISTERED_CLIENT },
				tokens: { access_token: "browser-access", token_type: "Bearer", refresh_token: platform.issueRefreshToken(REGISTERED_CLIENT) },
				expiresAt: 0,
			};
			await store.update(keyOf(platform), () => signIn);
			const outcome = await device(platform, { interrupt });
			expect(errorOf(outcome).code).toBe(code);
			// It registered a client of its own for the device grant, and kept it in memory.
			expect(platform.registrations()).toBe(1);
			expect(await store.get(keyOf(platform))).toEqual(signIn);
			const target = resolveTarget(undefined, environ(platform));
			expect(await refreshSignIn(store, target)).toMatch(/^access-/);
		});
	});

	test("an expired code exits 3 and says to start again", async () => {
		await withDevice({ answers: ["expired_token"] }, async (platform) => {
			const outcome = await device(platform);
			expect(outcome.code).toBe(ExitCode.AUTH);
			expect(errorOf(outcome).code).toBe("DEVICE_EXPIRED");
			expect(errorOf(outcome).message).toContain("+login --device");
		});
	});

	test("the CLI stops by itself when expires_in has passed", async () => {
		const pending = Array.from({ length: 10 }, () => "authorization_pending");
		await withDevice({ answers: pending, expiresIn: 12 }, async (platform) => {
			const outcome = await device(platform);
			expect(errorOf(outcome).code).toBe("DEVICE_EXPIRED");
			expect(platform.devicePolls).toHaveLength(2);
		});
	});

	test("a request the platform refuses stops the sign-in", async () => {
		for (const refusal of ["invalid_grant", "invalid_client", "invalid_request", "invalid_scope", "invalid_target"]) {
			await withDevice({ answers: [refusal] }, async (platform) => {
				const outcome = await device(platform);
				expect(outcome.code).toBe(ExitCode.AUTH);
				expect(errorOf(outcome).code).toBe("DEVICE_FAILED");
				expect(platform.devicePolls).toHaveLength(1);
			});
		}
	});

	test("Ctrl-C ends the wait at once and changes nothing", async () => {
		await withDevice({ answers: ["authorization_pending", "authorization_pending"] }, async (platform) => {
			const outcome = await device(platform, { interrupt: (cancel, sleeps) => sleeps.length === 2 && cancel() });
			expect(outcome.code).toBe(ExitCode.AUTH);
			expect(errorOf(outcome).code).toBe("DEVICE_CANCELLED");
			expect(platform.devicePolls).toHaveLength(1);
			expect(await storeFor(platform).get(keyOf(platform))).toEqual({});
		});
	});

	test("a platform outage while polling exits 4, retryable", async () => {
		await withDevice({}, async (platform) => {
			platform.tokenOutage(true);
			const outcome = await device(platform);
			expect(outcome.code).toBe(ExitCode.UNAVAILABLE);
			expect(errorOf(outcome).retryable).toBe(true);
		});
	});

	test("a platform that lists no device endpoint says so, exit 3", async () => {
		const platform = await startPlatform();
		try {
			const outcome = await device(platform);
			expect(outcome.code).toBe(ExitCode.AUTH);
			expect(errorOf(outcome).code).toBe("DEVICE_FLOW_UNAVAILABLE");
			expect(platform.registrations()).toBe(0);
		} finally {
			await platform.close();
		}
	});

	test("a stored device client is reused; a client registered for the browser flow is not", async () => {
		await withDevice({}, async (platform) => {
			const store = storeFor(platform);
			await store.update(keyOf(platform), () => ({ client: { client_id: "test-client" } }));
			await device(platform);
			expect(platform.registrations()).toBe(1);
			await device(platform);
			expect(platform.registrations()).toBe(1);
		});
	});

	test("a stored device client the platform has forgotten is replaced once", async () => {
		await withDevice({}, async (platform) => {
			await storeFor(platform).update(keyOf(platform), () => ({
				client: { client_id: "forgotten", grant_types: [DEVICE_GRANT, "refresh_token"] },
			}));
			const outcome = await device(platform);
			expect(outcome.code).toBe(ExitCode.OK);
			expect(platform.registrations()).toBe(1);
		});
	});

	test("the browser flow does not reuse a client registered for the device grant", async () => {
		await withDevice({}, async (platform) => {
			await device(platform);
			const store = storeFor(platform);
			const provider = new CliOAuthProvider({
				store,
				target: resolveTarget(undefined, environ(platform)),
				interactive: { redirectUrl: "http://127.0.0.1:1/callback", state: "s", onAuthorizationUrl: () => {} },
			});
			expect(await provider.clientInformation()).toBeUndefined();
		});
	});
});
