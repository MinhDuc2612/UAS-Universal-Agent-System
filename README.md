# UAS — Universal Agent System

[![M8ven Score](https://m8ven.ai/badge/mcp/minhduc2612-uas-universal-agent-system-jqgkv7?v=e74961d59b517c80cb27dfde5115d92a)](https://m8ven.ai/mcp/minhduc2612-uas-universal-agent-system-jqgkv7?s=readme)

One agent system for every model. Chat, write code and run agents with a cloud model, a plan that you already pay for, or a model on your own computer.

![The UAS app: it asks before it writes a file](docs/screenshots/dark.png)

UAS runs on your computer and is free. It comes with **no model and no key**: you choose the model, and you pay only its provider.

**Status:** version 0.5.6, in daily use, not finished. You will find rough edges: please [tell us](https://github.com/MinhDuc2612/UAS-Universal-Agent-System/issues).

## What it does

- **Chat that does the work.** It reads and changes files and runs commands. It asks first, shows each change, and **Undo** takes a change back.
- **Any model.** Claude, OpenAI, Gemini, OpenRouter, Bedrock, Vertex, local models with Ollama, and any server with an OpenAI-style API (NVIDIA NIM, vLLM, llama.cpp). You can also sign in with a ChatGPT or GitHub Copilot plan.
- **The Store.** Add skills, agents and tool servers (MCP) with one click or a GitHub link. A safety card shows what each one can do before you add it. It also reads your Claude Code skills, agents and rules.
- **Several agents at once.** Up to 5 agents work on one task. Each has its own copy of the project.
- **Tasks at a set time.** "Every day at 8:00, run the tests and tell me what broke."
- **Pictures, voice and songs.** Made by your model, or on your own computer with ComfyUI.
- **Costs under control.** A spending limit, the cost of each call, and the speed of each answer.
- **Safe by default.** Five modes from "only plan" to "full auto", a sandbox, rules, an audit log, and checks for keys. See the [threat model](docs/threat-model.md).
- **The same chat everywhere.** In the desktop app, the browser, the terminal and your editor. In 17 languages.

## Start

### From the source

You need [Node.js 22](https://nodejs.org) or later and [Git](https://git-scm.com/downloads).

```bash
git clone https://github.com/MinhDuc2612/UAS-Universal-Agent-System.git uas
cd uas
npm install       # on Windows: npm install --ignore-scripts
npm run compile   # builds UAS and the app
npm link          # puts `uas` on your PATH
uas               # opens the chat in this terminal
```

To use the app in your browser, type `uas serve --background` and open the link.

### With an installer

Installers for Mac (`arm64` for Apple chips, `x64` for Intel) and Windows are on the [releases page](https://github.com/MinhDuc2612/UAS-Universal-Agent-System/releases). They need no Node.js and no terminal. You can also [build one yourself](desktop/README.md#the-installers).

The app has no paid signature yet, so your computer warns you the first time:

- **Mac:** open **System Settings, Privacy & Security** and click **Open Anyway**.
- **Windows:** click **More info**, then **Run anyway**.

### Add a model

Open the model menu in the chat and add one: paste a key, sign in with a plan, or choose a model on your own computer. Nothing is on until you turn it on. Help: [Which model?](docs/guides/start-here.md#which-model)

Something is wrong? Type `uas doctor`. It finds problems and offers to fix them.

## Common commands

| Command                         | What it does                                      |
| ------------------------------- | ------------------------------------------------- |
| `uas`                           | Chat in this folder                               |
| `uas -c`                        | Go on with the last chat                          |
| `uas -p "Explain this project"` | Ask one question, print the answer, stop          |
| `uas setup`                     | Choose a model and when UAS asks, step by step    |
| `uas provider` / `uas models`   | Turn providers on and off / see local models      |
| `uas add superpowers`           | Add skills, plugins and tool servers              |
| `uas serve --background`        | Start the app in the browser and the API          |
| `uas connect cursor`            | Use UAS from Cursor, VS Code, Claude Code, Codex… |
| `uas doctor`                    | Find problems and fix them                        |

`uas help` shows all commands.

## Guides

- **First steps:** [Start here](docs/guides/start-here.md) · [Chat](docs/guides/chat.md) · [When UAS asks](docs/guides/approval-modes.md) · [Fix problems](docs/guides/fix-problems.md)
- **Models:** [Providers and sign-in](docs/guides/provider-sign-in.md)
- **Add things:** [Skills](docs/guides/add-a-skill.md) · [MCP servers](docs/guides/add-an-mcp-server.md) · [The Store in detail](docs/guides/add-things.md) · [Make and sign your own](docs/guides/capabilities.md)
- **More:** [Several agents and set times](docs/guides/agents.md) · [The notch](docs/guides/notch.md) · [On your phone](docs/guides/phone.md) · [Use UAS from your coding tool](docs/guides/coding-tools.md) · [A server for a team](docs/guides/self-hosted-server.md) · [Debugging](docs/guides/debugging.md)

## Work on UAS

```bash
npm run build          # type check
npm test               # all tests
npm run test:offline   # tests with the network cut (macOS; Linux needs sudo)
npm run dashboard:dev  # the app, with live reload
npm run dashboard:e2e  # app tests in a real browser
npm run lint           # code rules
npm run format:check   # layout of the code
```

Help is welcome. [CONTRIBUTING.md](CONTRIBUTING.md) says how to start and which checks to run. The tests use fake models: no network, no cost.

| Folder       | What is in it                                                    |
| ------------ | ---------------------------------------------------------------- |
| `src/`       | The core and the `uas` command (TypeScript, Node.js)             |
| `dashboard/` | The app (React)                                                  |
| `desktop/`   | The desktop window, the notch and the installers (Tauri)         |
| `catalog/`   | The list of the Store                                            |
| `docs/`      | Guides, [design rules](docs/design.md), the threat model       |
| `evals/`     | Example tasks to test a model with `uas eval`                    |
| `scripts/`   | The offline test and the Terminal-Bench run                      |
| `sdk/`       | Types and helpers for plugins                                    |
| `site/`      | The web page, in plain HTML and CSS                              |
| `tests/`     | Unit, integration, parity and end-to-end tests                   |

In `src/`:

| Folder            | What it does                                                |
| ----------------- | ----------------------------------------------------------- |
| `control/`        | The `uas` command, the terminal chat, the chat engine       |
| `runtime/`        | The agent loop, tools, memory, teams of agents, storage     |
| `intelligence/`   | Providers, local models, knowledge, prompts                 |
| `ecosystem/`      | The Store: find, check, add and update skills and agents    |
| `engineering/`    | Git, artifacts, who wrote what                              |
| `security/`       | Permissions, sandbox, rules, keys, audit log                |
| `infrastructure/` | Settings, costs, notifications, hooks, logs                 |
| `interop/`        | The HTTP API, MCP, editors, plugins                         |
| `evaluation/`     | Tests for models and settings                               |

UAS does everything that [ECC](https://github.com/affaan-m/ECC) does: the [parity matrix](docs/parity-matrix.md) shows all 105 features with their tests.

## Security

- The core works with no network and no outside service.
- With a local model, your words and files stay on your computer. With an online model, its provider sees what you send.
- Keys are never shown again after you save them.
- Did you find a security problem? Please report it [privately](SECURITY.md).

## License

[Apache-2.0](LICENSE). Credits for the work of others are in [NOTICE](NOTICE).
