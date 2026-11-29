# circuitninja

Command-line access to [CircuitNinja](https://circuitninja.com) for people and
AI agents: upload a board, get a price, place an order, and hand over the
payment page.

> Status: pre-release. Nothing is published yet.

Install on macOS or Linux with one command, no Node.js needed:

```sh
curl -fsSL https://github.com/CircuitNinjaPCB/circuitninja-cli/releases/latest/download/install.sh | sh
```

```sh
circuitninja +login
circuitninja list
circuitninja +upload board.zip --order D0000B7
circuitninja +pay O000079
```

With Node.js 20 or later, `npx -y @circuitninja/cli` works too.

The CLI builds its commands from the CircuitNinja MCP server at run time, so
it always matches the deployed platform. See [docs/contract.md](docs/contract.md)
for commands, arguments, output, exit codes and sign-in.
