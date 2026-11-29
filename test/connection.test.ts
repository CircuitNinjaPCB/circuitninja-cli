/** How transport and protocol failures map to exit codes. See docs/contract.md "Output" and "Exit Codes". */
import { expect, test } from "bun:test";

import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

import { connectionFailure } from "../src/connection";
import { ExitCode } from "../src/errors";

test("parameters the server rejects exit 2, not retryable", () => {
	const failure = connectionFailure(new McpError(ErrorCode.InvalidParams, "bad order_uid"));
	expect({ exit: failure.exitCode, retryable: failure.retryable }).toEqual({ exit: ExitCode.USAGE, retryable: false });
	expect(failure.message).toContain("bad order_uid");
});

test("another protocol error exits 4 and is never retryable, because the server may have acted", () => {
	const failure = connectionFailure(new McpError(ErrorCode.InternalError, "boom"));
	expect({ exit: failure.exitCode, retryable: failure.retryable, code: failure.code }).toEqual({
		exit: ExitCode.UNAVAILABLE,
		retryable: false,
		code: "PROTOCOL_ERROR",
	});
});
