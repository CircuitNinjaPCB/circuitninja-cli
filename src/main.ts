import { main, openBrowser } from "./cli";

async function readStdin(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks).toString("utf8");
}

const code = await main({
	argv: process.argv.slice(2),
	environ: process.env,
	stdout: (text) => process.stdout.write(`${text}\n`),
	stderr: (text) => process.stderr.write(`${text}\n`),
	readStdin,
	isTty: Boolean(process.stdout.isTTY),
	openBrowser: (url) => openBrowser(url, process.env),
	onInterrupt: (handler) => {
		process.once("SIGINT", handler);
		return () => void process.off("SIGINT", handler);
	},
});
process.exitCode = code;
