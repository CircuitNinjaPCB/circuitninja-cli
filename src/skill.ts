/**
 * `guide` and `help --skill`: the platform's ordering guide with its tools,
 * and the repository's agent skill followed by that guide. See
 * docs/contract.md "Commands" and "Skill".
 */
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

import SKILL from "../skills/circuitninja/SKILL.md" with { type: "text" };

export type Guide = {
	instructions: string | null;
	tools: { name: string; title: string; read_only: boolean }[];
};

export function guideOf(instructions: string | undefined, tools: Tool[]): Guide {
	return {
		instructions: instructions?.trim() || null,
		tools: tools.map((tool) => ({
			name: tool.name,
			title: tool.title ?? tool.annotations?.title ?? "",
			read_only: tool.annotations?.readOnlyHint === true,
		})),
	};
}

export function guideText(guide: Guide): string {
	const width = Math.max(0, ...guide.tools.map((tool) => tool.name.length));
	const rows = guide.tools.map((tool) => `  ${tool.name.padEnd(width)}  ${tool.read_only ? "read " : "     "}  ${tool.title}`.trimEnd());
	const tools = ["Tools (read: only reads, safe to call again):", ...rows].join("\n");
	return guide.instructions ? `${guide.instructions}\n\n${tools}` : tools;
}

export function skillDocument(guide: Guide): string {
	return `${SKILL}\n## Platform guide\n\nThe output of \`circuitninja guide\` when this file was made.\n\n${guideText(guide)}\n`;
}
