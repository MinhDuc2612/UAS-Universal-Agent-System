# Start here

You need five minutes. You do not need to know how to code.

1. **Pick a model.** Open the app, or type `uas`. Choose **Add a model** in the model menu, or type `uas setup`. Nothing is on until you turn it on.
2. **Say what you want.** Type it in plain words, for example `What can you do for me in this folder?`
3. **Say yes or no.** Before UAS changes a file or runs a command, it asks. **Undo** takes a change back.
4. **Add skills.** Type `/add superpowers` in the chat, or open **Store** in the app.
5. **Something is wrong?** Type `uas doctor`. It says what the problem is and offers to fix it.

Do you like windows more than a terminal? Open the desktop app, or type `uas serve --background` and open the link. The same chats are there.

## Which model?

| You have | Choose |
|----------|--------|
| A ChatGPT, GitHub Copilot or other plan | Sign in. See [provider sign-in](provider-sign-in.md). |
| A key from a provider | Paste the key. UAS never shows it again. |
| A strong computer, and you want privacy | Ollama. Everything stays on your computer. |

## Update

Open **Settings, Basics**. At the bottom, click **Check for updates**, then **Update now**. UAS builds the new version next to the old one, so you can keep working. It starts again when no task runs. If the build does not work, UAS stays as it was.

- UAS does not touch a folder with your own changes, or one on another branch than `main`. Then update it yourself with git.
- In the app from the installer, the button downloads the new installer. On a Mac, open it and drag UAS to Applications. On Windows, open it: it closes the old UAS and puts the new one in its place.

## Next

- [Chat basics](chat.md)
- [Add a skill](add-a-skill.md)
- [Add an MCP server](add-an-mcp-server.md)
- [When UAS asks](approval-modes.md)
- [Several agents at once](agents.md)
- [Fix problems](fix-problems.md)
