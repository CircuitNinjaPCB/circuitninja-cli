/**
 * `help --skill`: a SKILL.md for agents, built from the live tool list. See
 * docs/contract.md "Commands".
 */
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

import { describeFlags, type JsonSchema } from "./arguments";

const HEADER = `---
name: circuitninja
description: Order printed circuit boards from CircuitNinja with the circuitninja CLI: price boards, create and submit orders, upload Gerber archives, and get the payment page. Use when a task needs CircuitNinja's ordering platform.
---

# circuitninja

The \`circuitninja\` command calls the CircuitNinja platform's ordering tools.
Every tool below is a command named as the tool. The platform holds every
business rule: read its refusals, they say what to change.

- Sign in once with \`circuitninja +login\`, or set \`CIRCUITNINJA_TOKEN\`.
- \`circuitninja <tool> --flag value\` calls a tool; \`--input '<json>'\` gives the
  whole input at once. \`--dry-run\` checks a call without sending it.
- Without a terminal, results are JSON on stdout and errors one JSON object on
  stderr: \`{ "code", "message", "retryable" }\`.
- \`circuitninja +upload <file> --order <order> [--item <item>]\` uploads a Gerber
  archive from disk; the file never passes through your context.
- \`circuitninja +pay <order>\` prints the order's payment page for the customer.
- A failed call that may have acted is never \`retryable\`: check the state with a
  reading tool before calling it again.

## Exit codes

| Code | Meaning |
| --- | --- |
| \`0\` | Success. |
| \`1\` | The tool refused: a business refusal from the platform. |
| \`2\` | Invalid usage or input. |
| \`3\` | Not signed in, or the sign-in was refused. |
| \`4\` | Network failure or server error; \`retryable\` says whether to try again. |
| \`5\` | The CLI is too old for the platform; the message names the update command. |

# Tools`;

function toolSection(tool: Tool): string {
	const title = tool.title ?? tool.annotations?.title;
	const lines = [`## ${tool.name}${title ? `: ${title}` : ""}`];
	if (tool.description) lines.push("", tool.description);
	const flags = describeFlags(tool.inputSchema as JsonSchema);
	lines.push("", "```", ...(flags.length ? flags : ["  (no flags)"]), "```");
	return lines.join("\n");
}

export function skillDocument(tools: Tool[]): string {
	return [HEADER, ...tools.map(toolSection)].join("\n\n");
}
