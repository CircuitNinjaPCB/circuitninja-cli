/**
 * Turns command-line flags into a tool's arguments, driven by the tool's input
 * JSON Schema. See docs/contract.md "Arguments".
 */
import { Ajv, type ErrorObject } from "ajv";

import { usage } from "./errors";

export type JsonSchema = {
	type?: string | string[];
	enum?: unknown[];
	const?: unknown;
	description?: string;
	properties?: Record<string, JsonSchema>;
	required?: string[];
	items?: JsonSchema;
	anyOf?: JsonSchema[];
	oneOf?: JsonSchema[];
	default?: unknown;
	additionalProperties?: boolean | JsonSchema;
};

export type InputSources = {
	readFile: (path: string) => Promise<string>;
	readStdin: () => Promise<string>;
};

/** `organization_id` → `organization-id`. */
export const flagName = (field: string) => field.replaceAll("_", "-");

/** The schema's own type, ignoring a `null` branch of a nullable field. */
export function effectiveType(schema: JsonSchema): string | undefined {
	if (typeof schema.type === "string") return schema.type;
	if (Array.isArray(schema.type)) return schema.type.find((type) => type !== "null");
	const branches = schema.anyOf ?? schema.oneOf;
	if (branches) {
		for (const branch of branches) {
			const type = effectiveType(branch);
			if (type && type !== "null") return type;
		}
	}
	if (schema.enum?.length) return typeof schema.enum[0];
	return undefined;
}

function allowedValues(schema: JsonSchema): unknown[] | undefined {
	if (schema.enum) return schema.enum;
	if (schema.const !== undefined) return [schema.const];
	const branches = schema.anyOf ?? schema.oneOf;
	const values = branches?.flatMap((branch) => allowedValues(branch) ?? []);
	return values?.length ? values : undefined;
}

/** The item schema of an array field, nullable or not. */
function arrayItems(schema: JsonSchema): JsonSchema {
	if (schema.items) return schema.items;
	const branch = (schema.anyOf ?? schema.oneOf)?.find((candidate) => effectiveType(candidate) === "array");
	return branch ? arrayItems(branch) : {};
}

/** `@path` reads a file; `@@text` is the literal `@text`. */
async function expandAt(raw: string, sources: InputSources): Promise<string> {
	if (raw.startsWith("@@")) return raw.slice(1);
	if (!raw.startsWith("@") || raw.length === 1) return raw;
	const path = raw.slice(1);
	try {
		return await sources.readFile(path);
	} catch (error) {
		const reason = (error as NodeJS.ErrnoException).code === "ENOENT" ? "no such file" : "cannot read it";
		throw usage(`${raw}: ${reason} (${path}). Write @@ for a value that starts with @.`);
	}
}

function parseJson(raw: string, what: string): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		throw usage(`${what} is not valid JSON.`);
	}
}

async function coerce(field: string, schema: JsonSchema, raw: string, sources: InputSources): Promise<unknown> {
	const flag = `--${flagName(field)}`;
	const type = effectiveType(schema);
	let value: unknown;
	switch (type) {
		case "number":
		case "integer": {
			const number = Number(raw);
			if (raw.trim() === "" || !Number.isFinite(number)) throw usage(`${flag} takes a number, got "${raw}".`);
			if (type === "integer" && !Number.isInteger(number)) throw usage(`${flag} takes a whole number, got "${raw}".`);
			value = number;
			break;
		}
		case "boolean":
			if (raw !== "true" && raw !== "false") throw usage(`${flag} takes true or false, got "${raw}".`);
			value = raw === "true";
			break;
		case "object":
			value = parseJson(await expandAt(raw, sources), flag);
			break;
		case "array": {
			const expanded = await expandAt(raw, sources);
			if (expanded.trimStart().startsWith("[")) return parseJson(expanded, flag);
			return [await coerce(field, arrayItems(schema), raw, sources)];
		}
		default:
			value = await expandAt(raw, sources);
	}
	const allowed = allowedValues(schema);
	if (allowed && !allowed.includes(value)) {
		throw usage(`${flag} must be one of: ${allowed.map(String).join(", ")}.`);
	}
	return value;
}

async function readInput(raw: string, sources: InputSources): Promise<Record<string, unknown>> {
	const text = raw === "-" ? await sources.readStdin() : await expandAt(raw, sources);
	const value = parseJson(text, "--input");
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw usage("--input must be a JSON object.");
	}
	return value as Record<string, unknown>;
}

/**
 * Builds a tool's arguments from its flags. `--input` gives a JSON object;
 * flags given beside it override its fields. Unknown flags and missing
 * required fields fail before any request.
 */
export async function toolArguments(
	schema: JsonSchema,
	flags: readonly string[],
	sources: InputSources
): Promise<Record<string, unknown>> {
	const properties = schema.properties ?? {};
	const byFlag = new Map<string, string>();
	for (const field of Object.keys(properties)) {
		byFlag.set(flagName(field), field);
		byFlag.set(field, field);
	}

	let base: Record<string, unknown> = {};
	const given: Record<string, unknown> = {};

	for (let index = 0; index < flags.length; index++) {
		const token = flags[index] ?? "";
		if (!token.startsWith("--")) throw usage(`Unexpected argument "${token}". Tool arguments are --flags.`);
		const eq = token.indexOf("=");
		const name = token.slice(2, eq === -1 ? undefined : eq);
		let inline = eq === -1 ? undefined : token.slice(eq + 1);

		const takeValue = () => {
			if (inline !== undefined) return inline;
			const next = flags[index + 1];
			if (next === undefined || (next.startsWith("--") && next.length > 2)) {
				throw usage(`--${name} needs a value.`);
			}
			index++;
			return next;
		};

		if (name === "input") {
			base = await readInput(takeValue(), sources);
			continue;
		}

		const negated = name.startsWith("no-") ? byFlag.get(name.slice(3)) : undefined;
		if (negated && effectiveType(properties[negated] ?? {}) === "boolean" && inline === undefined) {
			given[negated] = false;
			continue;
		}

		const field = byFlag.get(name);
		if (!field) throw usage(`Unknown flag --${name}. See --help for this tool's flags.`);
		const fieldSchema = properties[field] ?? {};

		if (effectiveType(fieldSchema) === "boolean" && inline === undefined) {
			const next = flags[index + 1];
			if (next === "true" || next === "false") {
				inline = next;
				index++;
			} else {
				given[field] = true;
				continue;
			}
		}

		const value = await coerce(field, fieldSchema, takeValue(), sources);
		const previous = given[field];
		given[field] =
			effectiveType(fieldSchema) === "array" && Array.isArray(previous) && Array.isArray(value)
				? [...previous, ...value]
				: value;
	}

	const args = { ...base, ...given };
	if (schema.additionalProperties !== true) {
		const unknown = Object.keys(args).filter((field) => !Object.hasOwn(properties, field));
		if (unknown.length) throw usage(`Unknown field ${unknown.map((field) => `"${field}"`).join(", ")} in --input.`);
	}
	const missing = (schema.required ?? []).filter((field) => args[field] === undefined);
	if (missing.length) {
		throw usage(`Missing ${missing.map((field) => `--${flagName(field)}`).join(", ")}.`);
	}
	checkArguments(schema, args);
	return args;
}

// Unknown formats (uuid, date-time) are skipped without a word: stderr carries errors only.
const ajv = new Ajv({ allErrors: true, strict: false, logger: false });

const fieldOf = (error: ErrorObject) => {
	const field = error.instancePath.split("/").filter(Boolean)[0];
	return field ? `--${flagName(field)}` : "input";
};

/** Checks the final arguments against the tool's schema, so a bad value fails before the request. */
/** Checks a tool call against the tool's input schema; a misfit is a usage error. */
export function checkArguments(schema: JsonSchema, args: Record<string, unknown>): void {
	const { $schema: _dialect, ...plain } = schema as JsonSchema & { $schema?: string };
	let validate: ReturnType<typeof ajv.compile>;
	try {
		validate = ajv.compile(plain);
	} catch {
		return; // A schema Ajv cannot read is left to the server to judge.
	}
	if (validate(args)) return;
	const problems = (validate.errors ?? []).map((error) => `${fieldOf(error)}${error.instancePath.split("/").slice(2).map((part) => `[${part}]`).join("")} ${error.message}`);
	throw usage(`Input does not fit the tool: ${[...new Set(problems)].join("; ")}.`);
}

/** One line per flag, for a tool's --help. */
export function describeFlags(schema: JsonSchema): string[] {
	const required = new Set(schema.required ?? []);
	return Object.entries(schema.properties ?? {}).map(([field, property]) => {
		const type = effectiveType(property) ?? "value";
		const allowed = allowedValues(property);
		const shape = allowed ? allowed.map(String).join("|") : type;
		const mark = required.has(field) ? " (required)" : "";
		const about = property.description ? `  ${property.description}` : "";
		return `  --${flagName(field)} <${shape}>${mark}${about}`;
	});
}
