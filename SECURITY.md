# Security policy

## Supported versions

UAS is in early development. Only the latest version gets security fixes.

| Version | Supported |
| --- | --- |
| The latest version (0.5.x) and `main` | Yes |
| Older versions and forks | No |

## Report a vulnerability

Please do not open a public issue, pull request or discussion for a security problem.

Report it privately on GitHub: [Report a vulnerability](https://github.com/MinhDuc2612/UAS-Universal-Agent-System/security/advisories/new) (the **Security** tab, then **Report a vulnerability**). Only the maintainer can see the report.

Please include:

- what an attacker can do, and what they need first (local access, a hostile file or web page, a hostile MCP server or plugin)
- the steps to reproduce it, with the UAS commit and your OS
- logs or a small proof of concept, with all keys and tokens removed

## What happens next

- We aim to reply within 7 days and to agree on a fix plan within 30 days.
- We fix the problem on `main` and publish a GitHub security advisory. We credit you, unless you ask us not to.
- Please give us time to ship the fix before you tell anyone else.

## In scope

UAS runs AI agents that read files, run commands and call model providers on your machine. Reports on these are most useful:

- A tool call runs without the approval it needs, or escapes the sandbox or the project folder.
- Prompt injection from a file, web page, tool result or imported skill makes UAS act without the user's approval.
- Provider API keys, subscription tokens or other secrets leak: into logs, conversation text, `config.json`, the command line or the network.
- The local API or the dashboard can be used without the token, or by another local user or process.
- A capability imported from the Store or the marketplace bypasses the license or security scan.
- The audit log can be changed or skipped.

The threat model in [`docs/threat-model.md`](docs/threat-model.md) lists what UAS protects and from whom.

## Your responsibility

You choose the approval mode. In full auto UAS runs the model's commands without a question, and on macOS they may also change the files of git, Python and nvm in your home folder. You are responsible for what a model does in the mode that you choose. See [When UAS asks](docs/guides/approval-modes.md#you-are-responsible).

## Out of scope

- Bugs in third-party MCP servers, plugins, skills or model providers. Report those to their makers.
- Problems that need an attacker who already controls your user account.
- What a model does inside the limits of the mode that you chose, for example a change to `~/.gitconfig` in full auto.
- What a model says, when no tool call or data leak follows from it.
