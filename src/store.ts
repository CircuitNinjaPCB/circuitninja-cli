/**
 * Credentials and caches on disk. Credentials live in one file readable by the
 * user only (mode 0600); see docs/contract.md "Tokens".
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";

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

const DAMAGED = "CREDENTIALS_DAMAGED";

/**
 * A credentials file the system will not let the CLI read or write. It names
 * the file and the system's error code, never the content; retrying does not
 * help until someone fixes the file.
 */
function fileFailure(path: string, action: "read" | "write", error: unknown): CliError {
	if (error instanceof CliError) return error;
	const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
	return new CliError(
		ErrorKind.AUTH,
		action === "read" ? "CREDENTIALS_UNREADABLE" : "CREDENTIALS_UNWRITABLE",
		`Cannot ${action} ${path} (${code}).`
	);
}

/**
 * XDG first everywhere; then `~/.config` and `~/.cache`, or on Windows the
 * local (never roaming) application data folder (docs/contract.md "Tokens").
 */
export function configDir(environ: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): string {
	const path = platform === "win32" ? win32 : posix;
	if (environ.XDG_CONFIG_HOME) return path.join(environ.XDG_CONFIG_HOME, APP_DIR);
	if (platform === "win32") return path.join(localAppData(environ), APP_DIR);
	return path.join(homedir(), ".config", APP_DIR);
}

export function cacheDir(environ: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): string {
	const path = platform === "win32" ? win32 : posix;
	if (environ.XDG_CACHE_HOME) return path.join(environ.XDG_CACHE_HOME, APP_DIR);
	if (platform === "win32") return path.join(localAppData(environ), APP_DIR, "cache");
	return path.join(homedir(), ".cache", APP_DIR);
}

const localAppData = (environ: Record<string, string | undefined>) =>
	environ.LOCALAPPDATA || win32.join(homedir(), "AppData", "Local");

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

/** Whether the process that wrote a lock (`<pid> <nonce>`) is still running. */
function ownerAlive(content: string): boolean {
	const pid = Number(content.split(" ")[0]);
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

const readLock = (path: string) => readFile(path, "utf8").catch(() => undefined);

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
	/** Set inside the work that holds the lock, so that work may take it again. */
	private readonly holding = new AsyncLocalStorage<true>();

	constructor(environ: Record<string, string | undefined>) {
		this.path = join(configDir(environ), "credentials.json");
	}

	private async read(): Promise<CredentialsFile | undefined> {
		try {
			const all = await readJson<unknown>(this.path);
			if (all === undefined) return undefined;
			// Valid JSON of another shape would be written back over, losing it.
			if (typeof all !== "object" || all === null || Array.isArray(all)) throw new SyntaxError("not an object");
			return all as CredentialsFile;
		} catch (error) {
			if (error instanceof SyntaxError) {
				throw new CliError(
					ErrorKind.AUTH,
					DAMAGED,
					`The saved sign-in in ${this.path} is damaged. Run \`circuitninja +login\`.`
				);
			}
			throw fileFailure(this.path, "read", error);
		}
	}

	private async write(all: CredentialsFile): Promise<void> {
		await writePrivateJson(this.path, all).catch((error) => {
			throw fileFailure(this.path, "write", error);
		});
	}

	/**
	 * Moves a damaged file aside to `<file>.damaged`, so +login and +logout
	 * start from an empty one instead of stopping at it.
	 */
	async setAsideDamaged(): Promise<void> {
		await this.withLock(async () => {
			try {
				await this.read();
			} catch (error) {
				if (!(error instanceof CliError) || error.code !== DAMAGED) throw error;
				await rename(this.path, `${this.path}.damaged`).catch((failure) => {
					throw fileFailure(this.path, "write", failure);
				});
			}
		});
	}

	/**
	 * Runs work while holding the credentials lock, so two processes never
	 * write the file at once and never spend the same single-use refresh token.
	 * Reentrant within the work that holds it; two calls of one process wait
	 * for each other like two processes.
	 */
	async withLock<T>(work: () => Promise<T>): Promise<T> {
		if (this.holding.getStore()) return work();
		const lockPath = `${this.path}.lock`;
		const mine = `${process.pid} ${randomBytes(8).toString("hex")}`;
		await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 }).catch((error) => {
			throw fileFailure(lockPath, "write", error);
		});
		const deadline = Date.now() + LOCK_WAIT_MS;
		for (;;) {
			try {
				const handle = await open(lockPath, "wx", 0o600);
				await handle.writeFile(mine);
				await handle.close();
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw fileFailure(lockPath, "write", error);
				const theirs = await readLock(lockPath);
				const age = Date.now() - ((await stat(lockPath).catch(() => undefined))?.mtimeMs ?? Date.now());
				// An empty lock is one being written right now, unless it has sat for long.
				const abandoned = theirs ? !ownerAlive(theirs) : age > LOCK_STALE_MS;
				if (abandoned || age > LOCK_STALE_MS) {
					// Take it over only if it is still the lock judged abandoned.
					if ((await readLock(lockPath)) === theirs) await rm(lockPath, { force: true });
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
		try {
			return await this.holding.run(true, work);
		} finally {
			// Remove the lock only while it is still this process's own.
			if ((await readLock(lockPath)) === mine) {
				await rm(lockPath, { force: true }).catch((error) => {
					throw fileFailure(lockPath, "write", error);
				});
			}
		}
	}

	async get(key: string): Promise<Credentials> {
		return (await this.read())?.[key] ?? {};
	}

	async update(key: string, change: (current: Credentials) => Credentials): Promise<void> {
		await this.withLock(async () => {
			const all = (await this.read()) ?? {};
			all[key] = change(all[key] ?? {});
			await this.write(all);
		});
	}

	async forget(key: string): Promise<void> {
		await this.withLock(async () => {
			const all = await this.read();
			if (!all?.[key]) return;
			delete all[key];
			if (Object.keys(all).length > 0) return this.write(all);
			await rm(this.path, { force: true }).catch((error) => {
				throw fileFailure(this.path, "write", error);
			});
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
