# UAS — Universal Agent System

One agent system for every model. Chat, write code and run agents with any provider: cloud, plan sign-in or local.
UAS does everything [ECC](docs/parity-matrix.md) does, on its own, across models, agents and editors.

![The UAS app](docs/screenshots/dark.png)

**Status:** not version 1 yet, and in daily use. You will find rough edges: please [tell us](https://github.com/MinhDuc2612/UAS-Universal-Agent-System/issues).
**License:** [Apache-2.0](LICENSE), with credits per source in [`NOTICE`](NOTICE).

## What it does

- **Chat that does the work.** It reads and changes files and runs commands. It asks before it acts, **Undo** takes a change back, and you can branch a chat from any message.
- **Any model.** Claude, OpenAI, Gemini, OpenRouter, Bedrock, Vertex, any server with an OpenAI-style API (NVIDIA NIM, vLLM, llama.cpp), and local models with Ollama. You can sign in with a ChatGPT or GitHub Copilot plan. **No provider is on until you turn it on.**
- **Costs under control.** A budget per task, cost for each call, prompt caching, and routing to the cheapest model that passes your checks.
- **Skills, agents and MCP.** It uses your Claude Code and ECC skills, agents and rules. You can add more from the **Store**, connect MCP servers, or use UAS itself as an MCP server.
- **Several agents at once.** Each agent can work in its own copy of the project (a git worktree) and show its progress on a board.
- **Memory.** It keeps lessons from failed checks for each project, and it has a knowledge base that you can search.
- **It tests itself.** An eval harness, model benchmarks, a self-evaluation scorecard, and Harness². Harness² suggests setting changes, tests them, and rolls them back if results get worse.
- **Safe by default.** Approval modes, a sandbox, a policy, an audit log and secret checks. See the [threat model](docs/threat-model.md).
- **Everywhere.** In the terminal, the web app, the desktop app with the notch, editors (through ACP), and an HTTP API. The UI is in 17 languages.

## Start

**On a Mac, without a terminal:** [download UAS](https://github.com/MinhDuc2612/UAS-Universal-Agent-System/releases/latest) (`arm64` for Apple chips, `x64` for Intel), open the file and drag UAS to Applications. The first time, macOS stops it, because the app has no Apple signature yet: open **System Settings, Privacy & Security** and click **Open Anyway**.

**On Windows, without a terminal:** [download UAS](https://github.com/MinhDuc2612/UAS-Universal-Agent-System/releases/latest) (`UAS-windows-x64.exe`) and open the file. The first time, Windows warns you, because the app has no paid signature yet: click **More info**, then **Run anyway**.

**The same app with one command.** It installs UAS, or updates it. On a Mac, in Terminal:

```bash
curl -fsSL https://raw.githubusercontent.com/MinhDuc2612/UAS-Universal-Agent-System/main/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://raw.githubusercontent.com/MinhDuc2612/UAS-Universal-Agent-System/main/install.ps1 | iex
```

UAS opens in the chat. It comes with no model and no key: open the model menu and add one. Use a key, sign in with a plan, or run a model on your own computer. See [Which model?](docs/guides/start-here.md#which-model)

**From the source, for the `uas` command:** you need [Node.js 22](https://nodejs.org) or later.

```bash
git clone https://github.com/MinhDuc2612/UAS-Universal-Agent-System.git uas
cd uas
npm install       # on Windows: npm install --ignore-scripts
npm run compile   # builds the CLI and the app
npm link          # puts `uas` on your PATH
uas               # opens the chat: pick a model in the menu
```

On Windows without the installer you also need [Git for Windows](https://git-scm.com/downloads): UAS runs its commands in the Bash that comes with it.

Then read [Start here](docs/guides/start-here.md). It takes five minutes. If something is wrong, type `uas doctor`.

## Common commands

| Command                                       | What it does                                      |
| --------------------------------------------- | ------------------------------------------------- |
| `uas`                                         | Chat                                              |
| `uas setup`                                   | Pick a model and when UAS must ask you            |
| `uas run "fix the failing test"`              | Do one task without a chat, then stop             |
| `uas serve --background`                      | Start the web app and the API, then open the link |
| `uas doctor`                                  | Find problems and offer fixes                     |
| `uas provider` / `uas models`                 | Turn providers on and off, and list models        |
| `uas store`                                   | Add skills, agents and app packs                  |
| `uas eval run --model <id>`                   | Test a model on your own tasks                    |
| `uas harness propose`                         | Get suggested setting changes, tested first       |

Type `uas help` to see all commands.

## Guides

- [Start here](docs/guides/start-here.md) · [Chat basics](docs/guides/chat.md) · [When UAS asks](docs/guides/approval-modes.md)
- [Provider sign-in](docs/guides/provider-sign-in.md) · [Several agents at once](docs/guides/agents.md) · [The notch](docs/guides/notch.md)
- [Add a skill](docs/guides/add-a-skill.md) · [Add an MCP server](docs/guides/add-an-mcp-server.md) · [Your own server](docs/guides/self-hosted-server.md)
- [Fix problems](docs/guides/fix-problems.md) · [Debugging](docs/guides/debugging.md)

## Work on UAS

Help is welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).

```bash
npm run build          # type check
npm test               # all tests (vitest)
npm run test:offline   # tests with the network cut at OS level (macOS; Linux needs sudo)
npm run dashboard:dev  # the app, with live reload
npm run dashboard:e2e  # app tests in a real browser (Playwright)
npm run lint           # eslint
npm run format:check   # prettier
```

Tests use mock providers, so they make no network calls and cost nothing.

### Parts of the repo

- **Root:** the core runtime (TypeScript, Node.js).
- **`dashboard/`:** the app (React).
- **`desktop/`:** the desktop window and the notch (Tauri).
- **`site/`:** the landing page in plain HTML and CSS, with no build step. To look at it: `npx serve site`.

```
src/
├── runtime/         # agent loop, tools, chat, memory, orchestration, storage
├── intelligence/    # providers, model hub, knowledge, prompts, browser
├── ecosystem/       # capability registry, import, store, provenance
├── engineering/     # artifacts, git, TDD, review
├── infrastructure/  # config, observability, hooks, notifications
├── security/        # permissions, sandbox, policy, secrets, gates
├── interop/         # ACP, MCP, HTTP API, adapters, plugins
├── control/         # CLI, chat engine, TUI
└── evaluation/      # eval harness, benchmarks, self-evaluation, Harness²
```

## Security

- **Local first:** the core works with no network, no model and no outside service.
- **Nothing on by default:** you turn on each provider yourself, and keys are never shown again.
- **Checks in CI:** gitleaks for secrets, `npm audit`, and CodeQL.
- To report a security problem, see [`SECURITY.md`](SECURITY.md).
