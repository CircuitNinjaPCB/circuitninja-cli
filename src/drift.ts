/**
 * Whether the server's tools still fit the hand-written commands. See
 * docs/contract.md "Schema Cache And Drift".
 */
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

import { effectiveType, type JsonSchema } from "./arguments";
import { CliError, ErrorKind } from "./errors";
import type { ToolUse } from "./uses";

/**
 * The schema of a field, by name or by a dotted path into nested objects. In a
 * union (anyOf/oneOf) the first branch that has the field answers.
 */
export function fieldSchema(schema: JsonSchema | undefined, path: string): JsonSchema | undefined {
	if (!schema) return undefined;
	const [segment = "", ...rest] = path.split(".");
	const branches = schema.properties ? [schema] : (schema.anyOf ?? schema.oneOf ?? []);
	for (const branch of branches) {
		const field = branch.properties?.[segment];
		if (!field) continue;
		const found = rest.length ? fieldSchema(field, rest.join(".")) : field;
		if (found) return found;
	}
	return undefined;
}

/**
 * The changes between the recorded and the live tool that break `use`; empty
 * when the command can still call it as it was written.
 */
export function breakingChanges(use: ToolUse, recorded: Tool[], live: Tool[]): string[] {
	const name = use.tool;
	const now = live.find((tool) => tool.name === name);
	if (!now) return [`${name} is gone from the server`];
	const then = recorded.find((tool) => tool.name === name);
	if (!then) throw new Error(`schema/tools.json has no ${name}`);

	const problems: string[] = [];
	const compare = (fields: readonly string[], before: JsonSchema | undefined, after: JsonSchema | undefined, gone: string, verb: string) => {
		for (const field of fields) {
			const was = fieldSchema(before, field);
			const is = fieldSchema(after, field);
			if (!was) continue;
			if (!is) {
				problems.push(`${name} no longer ${gone} ${field}`);
				continue;
			}
			const [typeWas, typeIs] = [effectiveType(was), effectiveType(is)];
			if (typeWas !== typeIs) problems.push(`${name} ${verb} ${field} as ${typeIs ?? "any"}, not ${typeWas ?? "any"}`);
		}
	};
	const inputThen = then.inputSchema as JsonSchema;
	const inputNow = now.inputSchema as JsonSchema;
	compare(use.sends, inputThen, inputNow, "takes", "takes");
	for (const field of (inputNow.required as string[] | undefined) ?? []) {
		if (!use.sends.includes(field)) problems.push(`${name} now requires ${field}`);
	}
	compare(use.reads, then.outputSchema as JsonSchema | undefined, now.outputSchema as JsonSchema | undefined, "answers", "answers");
	return problems;
}

const INSTALL_SCRIPTS = "https://circuitninja.com/cli";
const NPM_UPDATE = "npm install -g @circuitninja/cli@latest";

/** Whether this CLI is the npm package: the standalone binary has Bun built in, Node.js does not. */
const fromNpm = typeof (globalThis as { Bun?: unknown }).Bun === "undefined";

/**
 * The command that updates the CLI the way it was installed: npm for the npm
 * package, else the platform's install script, which upgrades in place
 * (docs/contract.md "Install").
 */
export function installCommand(platform: NodeJS.Platform = process.platform, npm = fromNpm): string {
	if (npm) return NPM_UPDATE;
	return platform === "win32" ? `irm ${INSTALL_SCRIPTS}/install.ps1 | iex` : `curl -fsSL ${INSTALL_SCRIPTS}/install.sh | sh`;
}

/** Throws exit code 5 when the live tool no longer fits the command. */
export function assertFits(use: ToolUse, recorded: Tool[], live: Tool[]): Tool {
	const problems = breakingChanges(use, recorded, live);
	if (problems.length) {
		throw new CliError(
			ErrorKind.OUTDATED,
			"SCHEMA_DRIFT",
			`The platform changed under this CLI: ${problems.join("; ")}. Update the CLI: ${installCommand()}`
		);
	}
	return live.find((tool) => tool.name === use.tool) as Tool;
}
