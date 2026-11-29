/**
 * The server tools the hand-written commands call: the input fields each one
 * sends and the output fields it reads. `schema/tools.json` records these
 * tools; see docs/contract.md "Schema Cache And Drift".
 */
export type ToolUse = {
	tool: string;
	/** Input fields the command may send. */
	sends: readonly string[];
	/** Output fields the command interprets. */
	reads: readonly string[];
};

export const UPLOAD = {
	tool: "upload_gerber",
	sends: ["order_uid", "item_id", "name", "content", "sha256"],
	reads: [],
} as const satisfies ToolUse;

export const PAY = {
	tool: "get_amount_due",
	sends: ["order_id"],
	reads: ["invoice", "payment_page_url"],
} as const satisfies ToolUse;

export const TOOL_USES: readonly ToolUse[] = [UPLOAD, PAY];
