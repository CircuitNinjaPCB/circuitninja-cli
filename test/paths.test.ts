/** Where the CLI keeps its sign-in and cache. See docs/contract.md "Tokens" and "Schema Cache And Drift". */
import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";

import { cacheDir, configDir } from "../src/store";

const WINDOWS = { LOCALAPPDATA: "C:\\Users\\ada\\AppData\\Local" };

test("macOS and Linux follow XDG, with ~/.config and ~/.cache by default", () => {
	expect(configDir({}, "linux")).toBe(join(homedir(), ".config", "circuitninja"));
	expect(cacheDir({}, "darwin")).toBe(join(homedir(), ".cache", "circuitninja"));
	expect(configDir({ XDG_CONFIG_HOME: "/x" }, "linux")).toBe("/x/circuitninja");
});

test("Windows keeps both under %LOCALAPPDATA%, so a roaming profile never copies a token", () => {
	expect(configDir(WINDOWS, "win32")).toBe("C:\\Users\\ada\\AppData\\Local\\circuitninja");
	expect(cacheDir(WINDOWS, "win32")).toBe("C:\\Users\\ada\\AppData\\Local\\circuitninja\\cache");
});

test("an XDG variable still wins on Windows", () => {
	expect(configDir({ ...WINDOWS, XDG_CONFIG_HOME: "D:\\cfg" }, "win32")).toBe("D:\\cfg\\circuitninja");
});
