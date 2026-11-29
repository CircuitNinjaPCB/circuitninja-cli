# circuitninja

Command-line access to [CircuitNinja](https://circuitninja.com) for people and
AI agents: upload a board, get a price, place an order, and hand over the
payment page.

> Status: pre-release. Nothing is published yet.

```bash
npx -y @circuitninja/cli +login
npx -y @circuitninja/cli list
npx -y @circuitninja/cli +upload board.zip
```

The CLI builds its commands from the CircuitNinja MCP server at run time, so
it always matches the deployed platform. See [docs/contract.md](docs/contract.md)
for commands, arguments, output, exit codes and sign-in.
