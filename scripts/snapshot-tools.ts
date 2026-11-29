/**
 * Refreshes schema/tools.json from a signed-in platform: the tools/list
 * entries of the tools the hand-written commands use.
 *
 *   bun scripts/snapshot-tools.ts [--env dev]
 */
import { resolve } from "node:path";
import { parseArgs } from "node:util";

import type { Tool } from "@modelcontextprotocol/sdk/types.js";

import { Connection } from "../src/connection";
import { CredentialStore } from "../src/store";
import { resolveTarget } from "../src/target";
import { TOOL_USES } from "../src/uses";

const { values } = parseArgs({ options: { env: { type: "string" } } });
const target = resolveTarget(values.env, process.env);
const connection = await Connection.open({ target, store: new CredentialStore(process.env), environ: process.env });
try {
	// Straight from tools/list, never from the CLI's cache.
	const tools: Tool[] = [];
	let cursor: string | undefined;
	do {
		const page = await connection.client.listTools(cursor ? { cursor } : undefined);
		tools.push(...page.tools);
		cursor = page.nextCursor;
	} while (cursor);
	const snapshot = TOOL_USES.map(({ tool }) => {
		const entry = tools.find((candidate) => candidate.name === tool);
		if (!entry) throw new Error(`${target.mcpUrl.href} serves no tool ${tool}`);
		return entry;
	});
	const path = resolve(import.meta.dir, "..", "schema", "tools.json");
	await Bun.write(path, `${JSON.stringify(snapshot, null, "\t")}\n`);
	console.log(`${path}: ${snapshot.map((tool) => tool.name).join(", ")} from ${target.mcpUrl.href}`);
} finally {
	await connection.close();
}
