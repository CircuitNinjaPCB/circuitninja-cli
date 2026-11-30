/** Which server changes break a hand-written command. See docs/contract.md "Schema Cache And Drift". */
import { expect, test } from "bun:test";

import type { Tool } from "@modelcontextprotocol/sdk/types.js";

import snapshot from "../schema/tools.json";
import { breakingChanges, installCommand } from "../src/drift";
import { PAY, UPLOAD } from "../src/uses";

const recorded = snapshot as unknown as Tool[];
const tool = (name: string) => structuredClone(recorded.find((entry) => entry.name === name)) as Tool;
const props = (schema: { properties?: Record<string, object> }) => schema.properties as Record<string, Record<string, unknown>>;

test("the recorded tool itself is no break", () => {
	expect(breakingChanges(UPLOAD, recorded, [tool("upload_gerber")])).toEqual([]);
});

test("a new optional input field or another description is no break", () => {
	const live = tool("upload_gerber");
	props(live.inputSchema).note = { type: "string" };
	live.description = "Reworded.";
	(props(live.inputSchema).name as { description: string }).description = "Reworded too.";
	expect(breakingChanges(UPLOAD, recorded, [live])).toEqual([]);
});

test("a tool that is gone breaks", () => {
	expect(breakingChanges(UPLOAD, recorded, [])).toEqual(["upload_gerber is gone from the server"]);
});

test("a field the command sends that is gone breaks", () => {
	const live = tool("upload_gerber");
	delete props(live.inputSchema).content;
	expect(breakingChanges(UPLOAD, recorded, [live])).toEqual(["upload_gerber no longer takes content"]);
});

test("a field the command sends that has another type breaks", () => {
	const live = tool("upload_gerber");
	props(live.inputSchema).sha256 = { type: "array", items: { type: "string" } };
	expect(breakingChanges(UPLOAD, recorded, [live])).toEqual(["upload_gerber takes sha256 as array, not string"]);
});

test("a newly required field the command does not send breaks", () => {
	const live = tool("upload_gerber");
	props(live.inputSchema).project_id = { type: "string" };
	live.inputSchema.required = [...(live.inputSchema.required ?? []), "project_id"];
	expect(breakingChanges(UPLOAD, recorded, [live])).toEqual(["upload_gerber now requires project_id"]);
});

test("a field the command reads that is gone from the output, or retyped, breaks", () => {
	const gone = tool("get_amount_due");
	delete props(gone.outputSchema ?? {}).payment_page_url;
	expect(breakingChanges(PAY, recorded, [gone])).toEqual(["get_amount_due no longer answers payment_page_url"]);
	const retyped = tool("get_amount_due");
	props(retyped.outputSchema ?? {}).payment_page_url = { type: "object" };
	expect(breakingChanges(PAY, recorded, [retyped])).toEqual(["get_amount_due answers payment_page_url as object, not string"]);
});

test("a nested field the command reads that is renamed breaks", () => {
	const live = tool("get_amount_due");
	const invoice = props(live.outputSchema ?? {}).invoice as { anyOf: { properties?: Record<string, unknown>; required?: string[] }[] };
	const object = invoice.anyOf.find((branch) => branch.properties) ?? {};
	object.properties = { state: { type: "string" } };
	object.required = ["state"];
	expect(breakingChanges(PAY, recorded, [live])).toEqual(["get_amount_due no longer answers invoice.status"]);
});

test("a nested field found in any branch of a union is not gone", () => {
	const live = tool("get_amount_due");
	const invoice = props(live.outputSchema ?? {}).invoice as { anyOf: object[] };
	invoice.anyOf = [{ type: "object", properties: { kind: { type: "string" } } }, ...invoice.anyOf];
	expect(breakingChanges(PAY, recorded, [live])).toEqual([]);
});

test("the update command is the platform's own install command", () => {
	expect(installCommand("linux", false)).toBe("curl -fsSL https://circuitninja.com/cli/install.sh | sh");
	expect(installCommand("win32", false)).toBe("irm https://circuitninja.com/cli/install.ps1 | iex");
});

test("the npm package names npm's update command on every platform", () => {
	expect(installCommand("linux", true)).toBe("npm install -g @circuitninja/cli@latest");
	expect(installCommand("win32", true)).toBe("npm install -g @circuitninja/cli@latest");
});
