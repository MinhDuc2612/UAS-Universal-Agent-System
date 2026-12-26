# Several agents at once

One chat can start up to 5 agents. They work at the same time, and you see each of them on a board.

**In the app:** press **Run in parallel** under the text box.
**In the terminal:** type `/agents add tests for the login page`.

| Team | What it does |
|------|--------------|
| **Several tries, pick the best** | Each agent does the whole task alone. A judge says which try is best. |
| **Plan, code, review** | One plans, the next one writes, the last one checks. Each step starts only when the one before it worked. |
| **Review from 3 angles** | One looks for bugs, one checks the safety, one looks for what is too complex. They change nothing. |
| **My own team** (app only) | You give each agent a role, a model and a mode. |

## Your files are safe

Agents that change files do not work in your folder. Each one gets its own copy of the project, with your newest changes in it, also those that are not committed. Files that git ignores (for example `.env`) are not in the copy.

When an agent is done, it reports in your chat. Press **Merge changes** to see what it changed. Your files change only when you say yes. **Undo** takes it back. UAS makes no commit in your name.

When your own files changed too much in the meantime, UAS changes nothing and says so. Open the agent and ask it to try again.

You need a git project for this. No git yet? Type `!git init` in the chat.

- **Stop** on the board stops one agent. Stop in the main chat stops all of them.
- **Open** an agent to talk to it. It goes on in its own copy.
- Deleting the chat deletes its agents and their copies.
- Five agents use about five times as many tokens as one.

The usual number is 3. Change it in `~/.uas/config.json`: `"agents": { "maxParallel": 2 }`.

## UAS finds skills for you

When a task needs something UAS does not have, it can look for a fitting skill: first in the Store list on your computer, then on GitHub. Before it asks GitHub, it follows your mode, so it normally asks you. You see up to 3 results. **Look at it** opens the safety card, and you decide.

UAS can also add something from its own Store list without a question. After some days of steady work, and at most once a week, your default model reads a short summary of your work: chat titles, kinds of files, and tools. It gets no messages and no file contents. It picks one thing that would help, and UAS tells you what it added and why. A part with a problem in the safety check is never added. Hooks and tool servers stay off until you turn them on. What nobody uses for 30 days goes away again.

You do not want this? Open **Settings**, **Basics**, and turn off **Add skills that would improve my results**.

## Tasks at a set time

Open **Agents**, then **Scheduled**, then **+ New scheduled task**. Say what UAS must do, where, and when. For example: every day at 8:00, "Run the tests. Tell me what broke."

- Each run is a new chat. Your spending limits count as always.
- UAS must be open. If your computer sleeps at that time, the task starts when it wakes up, up to 12 hours late.
- Nobody there to answer? After 10 minutes the answer is no. Full auto is not offered here.
- **Run now** tries the task at once.

## Limits

UAS tells you when 80% and 95% of your spending limit are used, and the same for a plan that reports its use (today that is GitHub Copilot). At 100% it stops. It never changes to another provider by itself.
