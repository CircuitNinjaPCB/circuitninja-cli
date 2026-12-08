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
- [Upload And Pay](#upload-and-pay)
- [Schema Cache And Drift](#schema-cache-and-drift)
- [Environments](#environments)
- [Install](#install)

## Names

- Command: `circuitninja`. The install also places `cn-cli`, an alias for
  the same binary.
- npm package, later: `@circuitninja/cli`. It is not published yet.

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
| `+upload <file> --order <order> [--item <item>]` | Uploads a Gerber archive from disk through `upload_gerber`; see [Upload And Pay](#upload-and-pay). |
| `+pay <order>` | Prints the payment page of an order and opens it when a browser is available; see [Upload And Pay](#upload-and-pay). |

Discovery commands:

| Command | Does |
| --- | --- |
| `list` | One line per tool: name and title. |
| `search <text>` | Tools whose name, title or description match. |
| `get <tool>` | The tool's full input and output schema. |
| `guide` | The platform's ordering guide (the `instructions` its MCP server sends at `initialize`), then every tool with its title, marked `read` when it is listed with `readOnlyHint: true`. With `--json`: `{ "instructions", "tools": [{ "name", "title", "read_only" }] }`. A server that sends no instructions prints the tools alone. |
| `help --skill` | Prints the [skill](#skill) followed by the output of `guide`, as one SKILL.md for an agent that cannot run `guide` itself. |

`<tool> --help` prints the tool's description and one line per flag. A flag
that takes an object, or an array of objects, is followed by one indented
line per field of that object, with its type, `(required)` and its
description, one level deep.

### Skill

`skills/circuitninja/SKILL.md` is the agent skill, in the Agent Skills format
(`skills/<name>/SKILL.md`), so generic installers find it in the repository:
`gh skill install CircuitNinjaPCB/circuitninja-cli circuitninja`, or
`npx skills add CircuitNinjaPCB/circuitninja-cli`. It describes the CLI only:
how to call a tool, the hand-written commands, output, exit codes and retries.
Everything the platform decides (its tools, their order, its rules) comes at
run time from `guide` and `<tool> --help`, so an installed skill does not go
stale when the platform changes. The binary carries the same file for
`help --skill`.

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
- A value `@path` reads the file's contents, once per command even when the
  arguments are checked twice; `@@text` is the literal `@text`.
- The final arguments, from `--input` and flags together, are checked against
  the tool's input schema: an unknown flag or field, a missing required field,
  or a value the schema refuses fails before any request, with exit code `2`.
- `--dry-run` checks the input and prints the request without sending it.
- A hand-written `+` command takes only the arguments and flags its usage
  names, besides the CLI's own flags. Anything else fails before any request
  with exit code `2` and code `USAGE`; the message names it and the command's
  usage, and the stored sign-in is untouched.
- The CLI's own flags (`--json`, `--env`, `--dry-run`, `--help`, `-h`,
  `--no-browser`, `--device`) are read anywhere on the line. A value that
  starts with `--` is written `--flag=--value`.

## Output

- `--json`, and always when stdout is not a terminal: the tool's structured
  result on stdout as JSON, nothing else. Errors go to stderr as one JSON
  object `{ "code", "message", "retryable" }`. `code` is the server's refusal
  code (`NOT_FOUND`, `BAD_REQUEST`, …) or the CLI's own (`USAGE`,
  `NOT_SIGNED_IN`, …).
- On a terminal without `--json`: lists as aligned rows, errors as one
  `error: <message>` line. Control characters in text from the server are
  dropped there, so an answer cannot drive the terminal.
- The CLI never prompts. A missing input is an error that names the flag to
  pass.
- The answer is printed as the server sent it. The CLI does not judge it
  against the tool's output schema: by the time an answer arrives the tool
  has acted, and refusing the answer would hide an action that happened. The
  output fields a hand-written command reads are guarded by the drift check
  ([Schema Cache And Drift](#schema-cache-and-drift)).
- A tool call that fails after its request may have reached the server is
  never `retryable`, whatever the failure: a lost connection, a server error,
  a timeout, an `INTERNAL_SERVER_ERROR` refusal, or an error in the MCP
  protocol itself. The tool may have acted, and calling it again could act
  twice, so the message says to check the state with a reading tool first.
  Only a call whose request never reached a tool is `retryable`: a refused
  connection, or a request the server answered `401` to whose refresh then
  failed. Connecting and listing the tools change nothing and stay
  `retryable` on a network or server failure.
- A tool the platform lists with `readOnlyHint: true` only reads, so calling
  it again cannot act twice: its network or server failure stays `retryable`
  and says nothing about checking the state. The CLI talks only to the
  CircuitNinja platform and takes the platform's word for it. A tool listed
  without the annotation, or with `false`, is treated as one that writes.
- An MCP protocol error that names invalid parameters exits `2`; another
  exits `4`.
- `--help` on any command prints its usage and does nothing else.

## Exit Codes

| Code | Meaning |
| --- | --- |
| `0` | Success. |
| `1` | The tool refused (a business refusal from the server). |
| `2` | Invalid usage or input: caught before the request, or parameters the server's protocol layer rejects. |
| `3` | Not signed in, token expired or revoked, or scope insufficient. |
| `4` | Network failure or server error. The error's `retryable` says whether trying again may help. |
| `5` | The CLI is too old for the server; the message names the update command. |

## Sign-In

`+login` signs the user in with the platform's OAuth 2.1 authorization server.
The client registers itself (dynamic client registration) and asks for the
`ordering` scope.

- **Browser on this machine:** authorization code with PKCE (S256), redirect
  to `http://127.0.0.1:<port>/callback` on a port the system picks. The port
  stays open until the token exchange ends, so a repeated redirect still gets
  the signed-in page. A request to that port without the sign-in's `state` is
  answered and ignored. `--no-browser` prints the link instead of opening it,
  for a browser on the same machine. The sign-in waits five minutes. An
  abandoned or failed `+login` keeps the previous sign-in: a client it
  registers is stored only together with the tokens that sign-in brings.
- **Device code** (`--device`), for machines without a browser (SSH, sandbox,
  CI): the device authorization grant (RFC 8628). The CLI never opens a
  browser and listens on no port. It asks for the same scope
  (`ordering offline_access`), prints to stderr the verification URL, the user
  code grouped as `ABCD-EFGH`, and the link with the code filled in, then
  polls the token endpoint every `interval` seconds until the user answers or
  `expires_in` runs out. `slow_down` adds 5 seconds to the interval for the
  rest of the poll. Ctrl-C ends the wait and changes nothing. The endpoints
  come from the authorization server's metadata
  (`device_authorization_endpoint`, `token_endpoint`). A poll that cannot
  reach the server, or that gets a server error, ends the sign-in with exit
  `4`, retryable.

  The device grant needs a client registered for it; a client registered for
  the code flow alone is refused with `unauthorized_client`. Each flow reuses
  the stored client only when it was registered for that flow's grant, and
  registers afresh otherwise. The new client is stored together with the new
  tokens, so an abandoned `+login --device` changes nothing. Refresh needs
  only the client that issued the tokens.

  Outcomes, all exit `3` unless noted:

  | Code | When | Message tells the user to |
  | --- | --- | --- |
  | `DEVICE_DENIED` | The user denied the request. | Run `+login --device` again if that was a mistake. |
  | `DEVICE_EXPIRED` | The code expired before an answer. | Run `+login --device` again and answer within the time shown. |
  | `DEVICE_CANCELLED` | Ctrl-C. | Nothing was changed. |
  | `DEVICE_FAILED` | The platform refused the request itself (`invalid_grant`, `invalid_client`, `invalid_request`, `invalid_scope`, `invalid_target`). | Run `+login --device` again. |
  | `DEVICE_FLOW_UNAVAILABLE` | The platform's metadata lists no device authorization endpoint. | Use a machine with a browser, or `CIRCUITNINJA_TOKEN`. |

  The success result is the one the browser flow prints.

The CLI opens the browser itself. When it cannot (no display, no opener), it
stops at once with exit code `3` and code `NO_BROWSER`, naming the ways in:
`--no-browser`, `--device`, or `CIRCUITNINJA_TOKEN`. It never switches to the
device flow on its own. Both flows give the same token; the user revokes it in
the platform's settings like any other connected agent.

## Tokens

The CLI looks for a token in this order and uses the first it finds:

1. `CIRCUITNINJA_TOKEN` environment variable.
2. `$XDG_CONFIG_HOME/circuitninja/credentials.json` (default
   `~/.config/circuitninja/credentials.json`), mode `0600`, one entry per
   environment. On Windows, without `XDG_CONFIG_HOME`:
   `%LOCALAPPDATA%\circuitninja\credentials.json`, which only its user can
   read by the folder's own permissions; it is local, so a roaming profile
   never copies a single-use refresh token to another machine.

A token is never accepted as a command-line argument and never printed or
logged. An error about the credentials file names the file, never its content.

Every refresh runs in the CLI under a lock file beside the credentials
(`credentials.json.lock`, holding the owner's process id), so commands started
together spend the single-use refresh token once. A command that finds the
token already refreshed by another uses the new one.

- A stored access token that expires within a minute is refreshed before the
  command connects.
- A stored token the server answers `401` to is refreshed, and the request is
  sent once more.
- The server refuses the refresh token or the client: the stored tokens are
  dropped, and the command exits `3` asking for `+login`.
- The refresh cannot reach the server or the server fails: exit `4`,
  retryable, and the stored sign-in stays.
- A refresh gives up after 20 seconds in all, so it ends before its lock
  counts as abandoned.
- A lock whose owner is gone, or older than 30 seconds, is taken over. A
  command waits at most 15 seconds for a held lock, then exits `4`,
  retryable. Commands in one process wait for each other the same way.
- A `CIRCUITNINJA_TOKEN` the server answers `401` to exits `3` and says the
  variable's token was refused; it is never refreshed.
- A credentials file that is not a valid JSON object exits `3`. `+login` and `+logout`
  move it aside to `credentials.json.damaged` and go on, so `+login` repairs
  it.
- A credentials file the CLI cannot read or write exits `3`, names the file
  and the system's error code, and is not `retryable`.
- A `+login` whose stored client the server refuses forgets that client, so
  the next `+login` registers again. A client the same `+login` registered and
  the server refuses is forgotten from memory only; the stored client and its
  tokens stay.

## Upload And Pay

`+upload <file> --order <order> [--item <item>]`:

- Reads the file and calls `upload_gerber` with the order, the item when
  given, the file's base name as `name`, the bytes as padded base64 in
  `content`, and their hex SHA-256 in `sha256`, so the server can prove the
  bytes arrived intact. Without `--item` the server adds a new item; the
  platform's contract says when that is wanted.
- The file never passes through the agent's context: the CLI prints no file
  content. `--dry-run` prints the call with `content` replaced by the file's
  size in bytes.
- The call may take up to 5 minutes: the server stores the file and waits for
  its finalization. An empty file exits `2`.
- Prints the tool's answer: the item and file ids and the finalization
  `status`. A status other than `completed` is the server's answer, not a
  failure, and exits `0`.
- A file the CLI cannot read exits `2`. A body larger than the endpoint
  accepts (`413`) exits `2` and says the file is too large.

`+pay <order>`:

- Calls `get_amount_due` and prints its answer. When the answer names a
  `payment_page_url`, the CLI prints it and opens it in the browser, unless
  `--no-browser` is given or there is no browser. Only an `https` address is
  opened; another is printed and not opened.
- When there is no `payment_page_url`, nothing is owed: it still prints the
  answer, then exits `1` with code `NOTHING_TO_PAY` and the invoice's status,
  or says the order has no invoice yet when `invoice` is null.
- The CLI pays nothing, confirms nothing and stores no payment detail. The
  customer pays on that page; `+pay` or `get_amount_due` again tells whether
  the document is settled.

## Schema Cache And Drift

- The tool list is cached per environment in
  `$XDG_CACHE_HOME/circuitninja/` (on Windows, without it,
  `%LOCALAPPDATA%\circuitninja\cache\`) for 24 hours, and fetched again earlier when
  the server reports another version at connect. A tool name, flag or field
  the cached list does not know is looked up once more in a fresh list
  before the command fails, so a tool deployed since appears at once.
- Hand-written commands are typed from a committed snapshot of the tools they
  use (`schema/tools.json`, the tools' entries from `tools/list`). Each
  command names the input fields it sends and the output fields it reads.
- At run time the CLI compares the live schema of each tool a hand-written
  command uses with the snapshot. A hand-written command reads that schema
  from `tools/list` on every run, never from the cache, because the server's
  version does not change with each deploy. A breaking difference fails with exit code
  `5` and asks to update the CLI, instead of sending a stale request:
  - a field the command sends is gone or has another type;
  - an input field the command does not send became required;
  - a field the command reads is gone from the output or has another type;
    a read field may be a nested path such as `invoice.status`.
  Any other change, such as a new optional field or a new description, is
  not breaking.
- `bun scripts/snapshot-tools.ts` refreshes the snapshot from a signed-in
  platform. The test platform serves these tools exactly as the snapshot
  records them, and a test keeps the two equal.

## Environments

- Default: `https://circuitninja.com/mcp`.
- `--env dev|stage|prod` or `CIRCUITNINJA_URL` selects another platform.
- Tokens and caches are kept per environment.
- An address that answers `404` for the MCP endpoint exits `2`.

## Install

The primary install is one command with no prerequisites besides `curl` or
`wget`, `tar` and a SHA-256 tool, which every supported system has. On macOS
and Linux:

```sh
curl -fsSL https://circuitninja.com/cli/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://circuitninja.com/cli/install.ps1 | iex
```

- `circuitninja.com/cli/install.sh` and `install.ps1` redirect to the same
  file in the latest release, so the release's own address works too:
  `https://github.com/CircuitNinjaPCB/circuitninja-cli/releases/latest/download/install.sh`.
- The script installs a standalone binary: the CLI with its runtime built in,
  so no Node.js, Bun or package manager is needed.
- Platforms: Linux x64 and arm64 (glibc and musl), macOS x64 and arm64. On
  Apple silicon a shell running under Rosetta still gets the arm64 binary.
  Another platform exits non-zero and names it.
- The musl build is chosen only when the system's C library is musl: a glibc
  system with musl's loader also installed gets the glibc build. The musl
  build needs the system's C++ runtime, which Alpine adds with
  `apk add libstdc++ libgcc`.
- It installs into `$CIRCUITNINJA_INSTALL_DIR`, default `~/.local/bin`, as
  `circuitninja` with `cn-cli` as a symbolic link to it. No `sudo`: a
  directory the user cannot write fails with a message that names it.
- `CIRCUITNINJA_VERSION=1.2.3` installs that release; the default is the
  latest. Running the script again replaces the binary in place; this is how
  the CLI is upgraded.
- Each archive is checked against the release's `SHA256SUMS` before anything
  is installed. This catches a damaged download; the sums come from the same
  release, so they do not prove who published it. A mismatch, a failed
  download or a missing SHA-256 tool exits non-zero and leaves the previous
  install untouched.
- The new binary is placed beside the old one under a temporary name and runs
  once (`--version`) there, so a `/tmp` mounted `noexec` does not matter.
  Only a binary that starts replaces the old one, by rename. Otherwise the
  temporary file is removed and the script says why when it knows: the
  missing C++ runtime on musl, or a processor the build cannot run on.
- The script prints the binary's absolute path, and when the directory is not on
  `PATH`, the line that adds it, because a PATH change does not reach the
  shell that ran the script.
- `CIRCUITNINJA_DOWNLOAD_URL` replaces the release address
  (`https://github.com/CircuitNinjaPCB/circuitninja-cli/releases`), for
  mirrors and tests. Archives are read from `<url>/latest/download/` or
  `<url>/download/v<version>/`.

`install.ps1` follows the same rules on Windows x64 and arm64, with these
differences:

- It needs nothing beyond Windows PowerShell 5.1, which every supported
  Windows has; PowerShell 7 works too.
- It installs into `$env:CIRCUITNINJA_INSTALL_DIR`, default
  `%LOCALAPPDATA%\Programs\circuitninja`, as `circuitninja.exe` with
  `cn-cli.exe` beside it, a copy of the same binary.
- A running `circuitninja.exe` cannot be overwritten, so the old one is renamed
  aside (`circuitninja.exe.old`) before the new one takes its name, and removed
  when it can be.
- When the directory is not on the user's `PATH`, the script adds it to the
  user's `PATH` in the registry and says that new terminals see it;
  `CIRCUITNINJA_NO_MODIFY_PATH=1` leaves `PATH` alone and prints the line
  instead.
- The update command that the CLI names on exit code `5` is the PowerShell one
  on Windows.

Release assets, all from one tag `v<version>` that equals `package.json`'s
version:

- `circuitninja-<os>-<arch>[-musl].tar.gz`, each holding one `circuitninja`
  binary; `<os>` is `linux` or `darwin`, `<arch>` is `x64` or `arm64`.
- `circuitninja-windows-<arch>.zip`, each holding one `circuitninja.exe`.
- `SHA256SUMS`, in the format `sha256sum` reads.
- `install.sh` and `install.ps1`, so the install command and the binaries come
  from the same release.

Later:

- npm, for systems with Node.js 20 or later: `npx -y @circuitninja/cli` or
  `npm i -g @circuitninja/cli`.
