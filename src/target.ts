/** Which platform the CLI talks to. See docs/contract.md "Environments". */
import { usage } from "./errors";

export const Environment = {
	PROD: "prod",
	STAGE: "stage",
	DEV: "dev",
} as const;
export type EnvironmentValue = (typeof Environment)[keyof typeof Environment];

const ORIGINS = {
	[Environment.PROD]: "https://circuitninja.com",
	[Environment.STAGE]: "https://stage.circuitninja.com",
	[Environment.DEV]: "https://dev.circuitninja.com",
} as const satisfies Record<EnvironmentValue, string>;

const MCP_PATH = "/mcp";

export type Target = {
	/** Key for the environment's tokens and caches. */
	key: string;
	mcpUrl: URL;
};

export function resolveTarget(env: string | undefined, environ: Record<string, string | undefined>): Target {
	const custom = environ.CIRCUITNINJA_URL;
	if (custom && !env) {
		let origin: URL;
		try {
			origin = new URL(custom);
		} catch {
			throw usage(`CIRCUITNINJA_URL is not a URL: ${custom}`);
		}
		return { key: origin.host, mcpUrl: new URL(MCP_PATH, origin) };
	}
	const name = (env ?? Environment.PROD) as EnvironmentValue;
	const origin = ORIGINS[name];
	if (!origin) {
		throw usage(`Unknown environment "${env}". Use one of: ${Object.keys(ORIGINS).join(", ")}.`);
	}
	return { key: name, mcpUrl: new URL(MCP_PATH, origin) };
}
