/** How transport and protocol failures map to exit codes. See docs/contract.md "Output" and "Exit Codes". */
import { expect, test } from "bun:test";

import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

import { callFailure, connectionFailure } from "../src/connection";
import { ExitCode } from "../src/errors";

test("parameters the server rejects exit 2, not retryable", () => {
	const failure = connectionFailure(new McpError(ErrorCode.InvalidParams, "bad order_uid"));
	expect({ exit: failure.exitCode, retryable: failure.retryable }).toEqual({ exit: ExitCode.USAGE, retryable: false });
	expect(failure.message).toContain("bad order_uid");
});

test("another protocol error exits 4; retryable while connecting, never once a tool call was sent", () => {
	const error = new McpError(ErrorCode.InternalError, "boom");
	const connecting = connectionFailure(error);
	expect({ exit: connecting.exitCode, retryable: connecting.retryable, code: connecting.code }).toEqual({
		exit: ExitCode.UNAVAILABLE,
		retryable: true,
		code: "PROTOCOL_ERROR",
	});
	const calling = callFailure(connecting, error);
	expect({ exit: calling.exitCode, retryable: calling.retryable }).toEqual({ exit: ExitCode.UNAVAILABLE, retryable: false });
	expect(calling.message).toContain("may have acted");
});

test("a call whose connection was refused never left, so it stays retryable", () => {
	const error = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
	expect(callFailure(connectionFailure(error), error).retryable).toBe(true);
});

test("an answer from the server is never read as a request that did not leave, whatever its text", () => {
	for (const error of [
		new StreamableHTTPError(502, "Error POSTing to endpoint: upstream ECONNREFUSED"),
		new McpError(ErrorCode.InternalError, "S3: getaddrinfo ENOTFOUND bucket"),
	]) {
		expect(callFailure(connectionFailure(error), error).retryable).toBe(false);
	}
});

test("only an error code, not a message, says the request did not leave", () => {
	const error = new TypeError("fetch failed: ECONNREFUSED in the text only");
	expect(callFailure(connectionFailure(error), error).retryable).toBe(false);
});
