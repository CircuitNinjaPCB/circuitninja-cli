# CLI Contract

The behavior `circuitninja` promises to people and agents. Code and tests
follow this document; a change to behavior changes this document first.

**Source-of-truth role:** canonical contract of the CLI. Business rules belong
to the platform: see the platform's MCP contract (`docs/api/mcp.md` in
web-services). The CLI adds no rule and no bypass.

## Contents

- [Names](#names)
- [Commands](#commands)
- [Arguments](#arguments)
- [Output](#output)
- [Exit Codes](#exit-codes)
- [Sign-In](#sign-in)
- [Tokens](#tokens)
- [Schema Cache And Drift](#schema-cache-and-drift)
- [Environments](#environments)
- [Install](#install)

## Names

- npm package: `@circuitninja/cli`.
- Command: `circuitninja`. The package also installs `cn-cli` as an alias
  for the same entry point.
- `npx -y @circuitninja/cli <args>` runs the CLI without an install step.

## Commands

The CLI knows no ordering tool at build time. On each run it reads the tool
list of the platform's MCP endpoint (`tools/list`) and builds one command per
tool, named as the tool (`circuitninja get_price_quote …`). A tool deployed on
the server appears in the CLI without a CLI release.

Hand-written commands start with `+`, so a server tool can never shadow one:

| Command | Does |
| --- | --- |
| `+login [--device]` | Signs in; see [Sign-In](#sign-in). |
| `+logout` | Forgets the stored token. |
| `+upload <file> [options]` | Reads a Gerber archive from disk and uploads it through `upload_gerber`. The file never passes through the agent's context. |
| `+pay <order>` | Prints the payment page of an order and opens it when a browser is available. |

Discovery commands:

| Command | Does |
| --- | --- |
| `list` | One line per tool: name and title. |
| `search <text>` | Tools whose name, title or description match. |
| `get <tool>` | The tool's full input and output schema. |
| `help --skill` | Prints a SKILL.md for agents, built from the live tool list. |

## Arguments

- A scalar or enum field of a tool's input is a `--flag` named after the field
  (`organization_id` → `--organization-id`).
- Values are coerced by the schema: a field typed string stays a string even
  when it looks like a number.
- A single value given to an array field becomes a one-item array.
- An object field takes JSON. An array field takes JSON (`[...]`) or repeats:
  `--tags a --tags b`.
- A boolean field is `--flag`, `--no-flag`, or `--flag true|false`.
- The whole input comes as one JSON object: `--input '<json>'`,
  `--input @file.json`, or `--input -` for stdin. Flags override its fields.
- A value `@path` reads the file's contents; `@@text` is the literal `@text`.
- An unknown flag or a value the schema refuses fails before any request, with
  exit code `2`.
- `--dry-run` validates the input and prints the request without sending it.

## Output

- `--json`, and always when stdout is not a terminal: the tool's structured
  result on stdout as JSON, nothing else. Errors go to stderr as one JSON
  object `{ "code", "message", "retryable" }`. `code` is the server's refusal
  code (`NOT_FOUND`, `BAD_REQUEST`, …) or the CLI's own (`USAGE`,
  `NOT_SIGNED_IN`, …).
- On a terminal without `--json`: lists as aligned rows, errors as one
  `error: <message>` line.
- The CLI never prompts. A missing input is an error that names the flag to
  pass.

## Exit Codes

| Code | Meaning |
| --- | --- |
| `0` | Success. |
| `1` | The tool refused (a business refusal from the server). |
| `2` | Invalid usage or input, caught before the request. |
| `3` | Not signed in, token expired or revoked, or scope insufficient. |
| `4` | Network failure or server error; the call may be retried. |
| `5` | The CLI is too old for the server; the message names the update command. |

## Sign-In

`+login` signs the user in with the platform's OAuth 2.1 authorization server.
The client registers itself (dynamic client registration) and asks for the
`ordering` scope.

- **Browser on this machine:** authorization code with PKCE (S256), redirect
  to `http://127.0.0.1:<port>/callback` on a port the system picks. The port
  stays open until the token exchange ends, so a repeated redirect still gets
  the signed-in page. `--no-browser` prints the link instead of opening it.
  The sign-in waits five minutes.
- **No browser** (SSH, sandbox, CI) or `--device`: the device authorization
  grant (RFC 8628). The CLI prints the verification URL and a user code, then
  polls the token endpoint until the user approves or the code expires.

The CLI picks the browser flow when it can open a browser and the device flow
otherwise. Both give the same token; the user revokes it in the platform's
settings like any other connected agent.

The device flow needs the platform's device authorization endpoint and its
`/device` page; until the platform serves them, `--device` fails with exit
code `3` and says so.

## Tokens

The CLI looks for a token in this order and uses the first it finds:

1. `CIRCUITNINJA_TOKEN` environment variable.
2. `$XDG_CONFIG_HOME/circuitninja/credentials.json` (default
   `~/.config/circuitninja/credentials.json`), mode `0600`, one entry per
   environment.

A token is never accepted as a command-line argument and never printed or
logged. The CLI refreshes an expired access token with its refresh token
before reporting exit code `3`.

## Schema Cache And Drift

- The tool list is cached per environment in
  `$XDG_CACHE_HOME/circuitninja/` for 24 hours, and fetched again earlier when
  the server reports another version at connect.
- Hand-written commands are typed from a committed snapshot of `tools/list`
  (`schema/tools.json`). At run time the CLI compares the live schema of each
  tool a hand-written command uses with the snapshot; a breaking difference
  fails with exit code `5` instead of sending a stale request.

## Environments

- Default: `https://circuitninja.com/mcp`.
- `--env dev|stage|prod` or `CIRCUITNINJA_URL` selects another platform.
- Tokens and caches are kept per environment.

## Install

- npm: `npx -y @circuitninja/cli` or `npm i -g @circuitninja/cli`.
- Standalone binaries (later): an install script places the binary in
  `~/.local/bin` on macOS and Linux and in `%LOCALAPPDATA%` on Windows. No
  `sudo` or administrator rights. The script prints the binary's full path,
  because a PATH change does not reach the shell that ran it.
