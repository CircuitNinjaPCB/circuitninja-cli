/** schema/tools.json, the hand-written commands' view of the server. See docs/contract.md "Schema Cache And Drift". */
import { afterAll, beforeAll, expect, test } from "bun:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

import snapshot from "../schema/tools.json";
import { TOOL_USES } from "../src/uses";
import { type Platform, startPlatform, TOKEN } from "./platform";

const recorded = snapshot as unknown as Tool[];
let platform: Platform;

beforeAll(async () => {
	platform = await startPlatform();
});
afterAll(async () => {
	await platform.close();
});

test("the snapshot holds exactly the tools the hand-written commands use", () => {
	expect(recorded.map((tool) => tool.name).sort()).toEqual(TOOL_USES.map((use) => use.tool).sort());
});

test("every field a command sends or reads is in the snapshot", () => {
	for (const use of TOOL_USES) {
		const tool = recorded.find((entry) => entry.name === use.tool);
		const input = Object.keys(tool?.inputSchema.properties ?? {});
		const output = Object.keys(tool?.outputSchema?.properties ?? {});
		expect({ tool: use.tool, missing: use.sends.filter((field) => !input.includes(field)) }).toEqual({ tool: use.tool, missing: [] });
		expect({ tool: use.tool, missing: use.reads.filter((field) => !output.includes(field)) }).toEqual({ tool: use.tool, missing: [] });
	}
});

test("the test platform serves the snapshot's tools exactly as recorded", async () => {
	const client = new Client({ name: "snapshot-test", version: "0" });
	await client.connect(
		new StreamableHTTPClientTransport(new URL("/mcp", platform.url), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } })
	);
	try {
		const served = (await client.listTools()).tools;
		for (const tool of recorded) expect(served.find((entry) => entry.name === tool.name)).toEqual(tool);
	} finally {
		await client.close();
	}
});
