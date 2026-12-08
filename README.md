<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-white.svg">
    <img src="docs/assets/logo.svg" alt="CircuitNinja" width="300">
  </picture>
</p>

<p align="center">
  <b>Order printed circuit boards from your terminal or your AI agent.</b><br>
  Price a board, place the order, upload the Gerber archive, get the payment page.
</p>

<p align="center">
  <a href="https://github.com/CircuitNinjaPCB/circuitninja-cli/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/CircuitNinjaPCB/circuitninja-cli?style=flat-square&color=472e76"></a>
  <a href="https://github.com/CircuitNinjaPCB/circuitninja-cli/actions/workflows/release.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/CircuitNinjaPCB/circuitninja-cli/release.yml?branch=main&style=flat-square&label=CI&color=472e76"></a>
  <img alt="Platforms: macOS, Linux, Windows" src="https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-472e76?style=flat-square">
</p>

<p align="center">
  <img src="docs/assets/demo.svg" alt="A terminal session: circuitninja signs in, prices a two-layer board at 2255 CZK and prints the order's payment page." width="780">
</p>

## Install

macOS and Linux:

```sh
curl -fsSL https://circuitninja.com/cli/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://circuitninja.com/cli/install.ps1 | iex
```

A single binary for x64 and arm64; no Node.js needed. Run the same command
again to upgrade. Options: [Install](docs/contract.md#install).

## Quick start

```sh
# Sign in once, in the browser. Over SSH: +login --no-browser prints the link
# and the port to forward from the machine with the browser (ssh -L).
circuitninja +login

# The ordering steps and every tool, then one tool's flags
circuitninja guide
circuitninja get_price_quote --help

# Upload a Gerber archive straight from disk, then get the payment page
circuitninja +upload board.zip --order D0000B7
circuitninja +pay O000079
```

Commands are built from the platform at run time, so a tool CircuitNinja adds
is a command here without an update. Hand-written commands start with `+`.

## For agents

The CLI is made to be called by an agent as well as typed by a person.

- **JSON by default off a terminal.** Results go to stdout; an error is one
  object on stderr: `{ "code", "message", "retryable" }`.
- **Never prompts.** A missing input is an error that names the flag to pass.
- **Safe to retry.** A failure that may have acted is never `retryable`: check
  the state with a reading tool first.
- **Files stay out of context.** `+upload` reads the archive from disk; the
  agent never handles its bytes.
- **`--dry-run`** checks a call against the tool's schema without sending it.
- **An agent skill.** [`skills/circuitninja`](skills/circuitninja/SKILL.md)
  teaches an agent the CLI; `circuitninja guide` gives it the platform's
  ordering steps and tools, live, so the skill never goes stale.

```sh
gh skill install CircuitNinjaPCB/circuitninja-cli circuitninja --scope user
```

Sign-in needs a browser that reaches the CLI's port: on the same machine, or
over SSH with `+login --no-browser` and the port it prints forwarded
(`ssh -L <port>:127.0.0.1:<port>`). A sandbox or CI job with neither has no
sign-in of its own. `CIRCUITNINJA_TOKEN` takes an access token that whoever
runs the CLI already holds; the CLI does not issue, print or refresh it, so it
works until it expires.

| Exit | Meaning |
| :-- | :-- |
| `0` | Success |
| `1` | The platform refused: read the message, it says what to change |
| `2` | Invalid usage or input |
| `3` | Not signed in, or the sign-in was refused |
| `4` | Network or server failure; `retryable` says whether to try again |
| `5` | The CLI is too old for the platform; the message names the update |

## Documentation

[docs/contract.md](docs/contract.md) is the full reference: commands,
arguments, output, sign-in, tokens, upload and pay, environments, install.

## License

[MIT](LICENSE)
