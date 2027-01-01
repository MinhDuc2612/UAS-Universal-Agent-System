# When UAS asks

You choose how often UAS asks. Change it at any time: Shift+Tab in the terminal, the menu under the text box in the app, or `/mode auto`.

| Mode | It does this alone | It asks for |
|------|--------------------|-------------|
| **Plan** | Reads files. | Web calls and risky actions. It cannot change files. |
| **Ask** (the start) | Reads files. | Every change and every command. |
| **Auto-edit** | Changes files in your project. | Commands, web calls, other folders. |
| **Auto** | Also runs safe commands, for example your tests. | Everything else. |
| **Full auto** | Almost everything. | Risky actions only. |

- **Risky actions always ask**, in every mode: keys, money, installs, `git push`, big deletes, settings.
- **Full auto** works only in a sandbox (a closed area) or in a separate copy of your project.
- A rule of your company always wins over the mode.
- Everything that a mode allows without asking is in the audit log.

## You are responsible

You choose the mode, so **you are responsible for what the model does in it**. In full auto UAS does not ask you first, and a model can make mistakes or follow bad instructions in a file or a web page.

In full auto on a Mac, a command can:

- read and change your project, and use a temp folder of its own that is deleted after the command;
- read **and change** the files of your tools in your home folder: nvm (`~/.nvm`), Python packages (`~/Library/Python`) and git settings (`~/.gitconfig`, `~/.config/git`). Such a change stays, and it also works outside UAS. For example, a changed git alias runs the next time you use git yourself.
- in a separate copy of your project: read and change the `.git` folder of the project, so that `git` works. Its `hooks` and `config` stay read-only.

A command cannot use the internet, and it cannot open the rest of your home folder.

**Key files** (`.env`, `*.pem`, `~/.ssh`, ...): UAS asks before a command that names one. On a Mac the system also stops tools such as `cat` and `grep` from opening one that the command does not name. On Linux and Windows UAS asks when that could happen. A program such as `node` or `python` can still read a key file in your project. Do not keep real keys in a project that you use with full auto.

A UAS from the source starts in **Ask**. The app from the installer starts in **Auto**. The mode for new chats is in **Settings**, **Basics**.
