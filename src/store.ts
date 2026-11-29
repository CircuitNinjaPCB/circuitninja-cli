/**
 * Credentials and caches on disk. Credentials live in one file readable by the
 * user only (mode 0600); see docs/contract.md "Tokens".
 */
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";

export type Credentials = {
	client?: OAuthClientInformationMixed;
	tokens?: OAuthTokens;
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
	try {
		return JSON.parse(await readFile(path, "utf8")) as T;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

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

	constructor(environ: Record<string, string | undefined>) {
		this.path = join(configDir(environ), "credentials.json");
	}

	async get(key: string): Promise<Credentials> {
		return (await readJson<CredentialsFile>(this.path))?.[key] ?? {};
	}

	async update(key: string, change: (current: Credentials) => Credentials): Promise<void> {
		const all = (await readJson<CredentialsFile>(this.path)) ?? {};
		all[key] = change(all[key] ?? {});
		await writePrivateJson(this.path, all);
	}

	async forget(key: string): Promise<void> {
		const all = await readJson<CredentialsFile>(this.path);
		if (!all?.[key]) return;
		delete all[key];
		if (Object.keys(all).length === 0) await rm(this.path, { force: true });
		else await writePrivateJson(this.path, all);
	}
}

export async function readCache<T>(path: string): Promise<T | undefined> {
	return readJson<T>(path);
}

export async function writeCache(path: string, value: unknown): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, JSON.stringify(value));
}
