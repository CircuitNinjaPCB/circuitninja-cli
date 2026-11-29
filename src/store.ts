/**
 * Credentials and caches on disk. Credentials live in one file readable by the
 * user only (mode 0600); see docs/contract.md "Tokens".
 */
import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";

import { CliError, ErrorKind } from "./errors";

export type Credentials = {
	client?: OAuthClientInformationMixed;
	tokens?: OAuthTokens;
	/** When the access token expires, in ms since the epoch; absent when the server did not say. */
	expiresAt?: number;
};

type CredentialsFile = Record<string, Credentials>;

const APP_DIR = "circuitninja";

export function configDir(environ: Record<string, string | undefined>): string {
	return join(environ.XDG_CONFIG_HOME || join(homedir(), ".config"), APP_DIR);
}

export function cacheDir(environ: Record<string, string | undefined>): string {
	return join(environ.XDG_CACHE_HOME || join(homedir(), ".cache"), APP_DIR);
}

async function readJson<T>(path: string): Promise<T | undefined> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	try {
		return JSON.parse(text) as T;
	} catch {
		// The parser's message quotes the text around the fault; a credentials
		// file holds tokens, so the message names the file and nothing of it.
		throw new SyntaxError(`${path} is not valid JSON`);
	}
}

const LOCK_WAIT_MS = 15_000;
/** A lock older than this was left by a process that died. */
const LOCK_STALE_MS = 30_000;

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

/** Writes through a temporary file so a crash never leaves half a file. */
async function writePrivateJson(path: string, value: unknown): Promise<void> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const temporary = `${path}.${process.pid}.tmp`;
	await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
	await chmod(temporary, 0o600);
	await rename(temporary, path);
}

export class CredentialStore {
	readonly path: string;
	private held = false;

	constructor(environ: Record<string, string | undefined>) {
		this.path = join(configDir(environ), "credentials.json");
	}

	private async read(): Promise<CredentialsFile | undefined> {
		try {
			return await readJson<CredentialsFile>(this.path);
		} catch (error) {
			if (error instanceof SyntaxError) {
				throw new CliError(
					ErrorKind.AUTH,
					"CREDENTIALS_DAMAGED",
					`The saved sign-in in ${this.path} is damaged. Run \`circuitninja +login\`.`
				);
			}
			throw error;
		}
	}

	/**
	 * Runs work while holding the credentials lock, so two processes never
	 * write the file at once and never spend the same single-use refresh token.
	 * Reentrant within one store.
	 */
	async withLock<T>(work: () => Promise<T>): Promise<T> {
		if (this.held) return work();
		const lockPath = `${this.path}.lock`;
		await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
		const deadline = Date.now() + LOCK_WAIT_MS;
		for (;;) {
			try {
				await (await open(lockPath, "wx", 0o600)).close();
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				const age = Date.now() - ((await stat(lockPath).catch(() => undefined))?.mtimeMs ?? Date.now());
				if (age > LOCK_STALE_MS) {
					await rm(lockPath, { force: true });
					continue;
				}
				if (Date.now() > deadline) {
					throw new CliError(
						ErrorKind.UNAVAILABLE,
						"CREDENTIALS_LOCKED",
						`Another circuitninja process holds ${lockPath}. Try again.`,
						true
					);
				}
				await sleep(25 + Math.random() * 50);
			}
		}
		this.held = true;
		try {
			return await work();
		} finally {
			this.held = false;
			await rm(lockPath, { force: true });
		}
	}

	async get(key: string): Promise<Credentials> {
		return (await this.read())?.[key] ?? {};
	}

	async update(key: string, change: (current: Credentials) => Credentials): Promise<void> {
		await this.withLock(async () => {
			const all = (await this.read()) ?? {};
			all[key] = change(all[key] ?? {});
			await writePrivateJson(this.path, all);
		});
	}

	async forget(key: string): Promise<void> {
		await this.withLock(async () => {
			const all = await this.read();
			if (!all?.[key]) return;
			delete all[key];
			if (Object.keys(all).length === 0) await rm(this.path, { force: true });
			else await writePrivateJson(this.path, all);
		});
	}
}

export async function readCache<T>(path: string): Promise<T | undefined> {
	return readJson<T>(path).catch(() => undefined);
}

export async function writeCache(path: string, value: unknown): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, JSON.stringify(value));
}
