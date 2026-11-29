/** Exit codes and the failures that map to them. See docs/contract.md "Exit Codes". */

export const ExitCode = {
	OK: 0,
	REFUSED: 1,
	USAGE: 2,
	AUTH: 3,
	UNAVAILABLE: 4,
	OUTDATED: 5,
} as const;
export type ExitCodeValue = (typeof ExitCode)[keyof typeof ExitCode];

export const ErrorKind = {
	REFUSED: "refused",
	USAGE: "usage",
	AUTH: "auth",
	UNAVAILABLE: "unavailable",
	OUTDATED: "outdated",
} as const;
export type ErrorKindValue = (typeof ErrorKind)[keyof typeof ErrorKind];

const EXIT_BY_KIND = {
	[ErrorKind.REFUSED]: ExitCode.REFUSED,
	[ErrorKind.USAGE]: ExitCode.USAGE,
	[ErrorKind.AUTH]: ExitCode.AUTH,
	[ErrorKind.UNAVAILABLE]: ExitCode.UNAVAILABLE,
	[ErrorKind.OUTDATED]: ExitCode.OUTDATED,
} as const satisfies Record<ErrorKindValue, ExitCodeValue>;

/** A failure the CLI reports to its caller: a code, a message, and whether retrying may help. */
export class CliError extends Error {
	readonly kind: ErrorKindValue;
	/** The server's refusal code (`BAD_REQUEST`, …) or the CLI's own. */
	readonly code: string;
	readonly retryable: boolean;

	constructor(kind: ErrorKindValue, code: string, message: string, retryable = false) {
		super(message);
		this.kind = kind;
		this.code = code;
		this.retryable = retryable;
	}

	get exitCode(): ExitCodeValue {
		return EXIT_BY_KIND[this.kind];
	}
}

export const usage = (message: string) => new CliError(ErrorKind.USAGE, "USAGE", message);

export const notSignedIn = (message = "Not signed in. Run `circuitninja +login`.") =>
	new CliError(ErrorKind.AUTH, "NOT_SIGNED_IN", message);

/** The tRPC code the server puts in front of a tool error: `CODE: message`. */
const REFUSAL_PREFIX = /^([A-Z][A-Z_]+): ([\s\S]*)$/;

/** A tool's error result, as the platform words it (`docs/api/mcp.md` "Errors"). */
export function toolRefusal(text: string): CliError {
	const match = REFUSAL_PREFIX.exec(text.trim());
	const code = match?.[1] ?? "REFUSED";
	const message = match?.[2] ?? text;
	if (code === "INTERNAL_SERVER_ERROR") {
		return new CliError(ErrorKind.UNAVAILABLE, code, message, true);
	}
	if (code === "UNAUTHORIZED" || code === "FORBIDDEN") {
		return new CliError(ErrorKind.AUTH, code, message);
	}
	return new CliError(ErrorKind.REFUSED, code, message);
}
