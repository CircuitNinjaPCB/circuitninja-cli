---
name: circuitninja
description: Order PCBs and PCB assembly from CircuitNinja with the circuitninja CLI - quote, create and submit orders, upload Gerber files, choose parts, get the payment page, check order status. Use when the user wants to quote, order, track or pay for PCBs, Gerbers or assembly, or mentions CircuitNinja or circuitninja.
---

# circuitninja

`circuitninja <tool>` calls a CircuitNinja ordering tool; commands that start
with `+` are the CLI's own.

## Start here

1. Run `circuitninja guide`. It prints the platform's ordering guide (which
   tools, in which order, what to ask the customer) and every tool, with
   `read_only: true` for a tool that only reads and is safe to call again.
2. Before the first call of a tool, run `circuitninja <tool> --help` for its
   fields, including the fields inside array and object flags.
   `circuitninja get <tool>` prints its output schema too.
3. Exit code 3 means not signed in: ask the user to run `circuitninja +login`.
   In a sandbox or over SSH, the user runs `circuitninja +login --device` and
   answers the code on any device, or sets `CIRCUITNINJA_TOKEN` instead.

## Calling

- `circuitninja <tool> --field-name value`: `organization_id` is
  `--organization-id`. Booleans are `--flag` or `--no-flag`. Arrays and
  objects take JSON.
- `--input '<json>'`, `--input @file.json` or `--input -` gives the whole input
  as one object; flags override its fields.
- `--dry-run` checks the input against the tool's schema and sends nothing.
- Results are JSON on stdout. An error is one JSON object on stderr:
  `{"code", "message", "retryable"}`.
- `circuitninja +upload <file> --order <order> --item <item_uid>` uploads a
  Gerber archive from disk, so its bytes never pass through your context. Use
  it instead of `upload_gerber --content`. Pass `--item`: without it a new
  item is added.
- `circuitninja +pay <order>` prints the order's payment page: give it to the
  customer. Exit 1 with code `NOTHING_TO_PAY` means nothing is owed now.

## Failures

| Exit | Meaning |
| --- | --- |
| 1 | The platform refused; the message names what to change. |
| 2 | Invalid input; nothing was sent. |
| 3 | Not signed in. |
| 4 | Network or server failure; call again only when `retryable` is true. |
| 5 | The CLI is too old; the message names the update command. |

`retryable: false` after a write means the tool may have acted. Check with a
reading tool before you call it again.
