# Fix problems

**Start with this:** type `uas doctor`, or open **Status** in the app. The first line says "Everything works" or how many problems there are. Each problem has its fix. UAS asks before it changes something.

| You see | Do this |
|---------|---------|
| No provider enabled, or no model chosen. | Add a model in the model menu of the chat, or type `uas setup`. |
| Sign-in failed. | Sign in again: **Settings**, then **Providers**. |
| Plan limit reached. | Open the link to see your usage, or switch the model with `/model`. UAS never switches by itself. |
| Ollama isn't running. | `uas doctor --fix` |
| ... doesn't start. (an MCP server) | `uas doctor --fix`. If it stays: `uas remove <name>`, then add it again. |
| Connection lost. | Check your internet, then try again. |
| UAS stopped. | `uas serve --background --restart` |
| Disk almost full. | `uas doctor --fix` deletes old downloads. |

Do you need the technical text? It is under **Details**, or add `--verbose`.

Still stuck? `uas feedback` shows where to ask. `uas doctor --json` gives a report without keys. Read it before you send it: it can have folder names.
