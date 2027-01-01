# Chat

The same chats are in the terminal and in the app. Start in one and go on in the other.

## In the terminal

```sh
uas            # chat in this folder
uas -c         # go on with the last chat here
uas -r         # pick an earlier chat
```

The chat opens at once. No model yet? Pick or add one with `/model`. Then type what you want.

The chat lives in the UAS service, not in the window. If you close the terminal while UAS works, it goes on. `uas -c` shows the result.

## In the app

`uas serve --background` prints the address, or open the desktop app. **Chat** is the first page.

- Drop files into the box, or paste a picture.
- **Keep** or **Undo** each file change.
- **Details** shows the changed files, the plan, and what runs now.
- **Branch from here** starts a new chat from any message.
- Cmd+K (Ctrl+K) finds every page, chat and action. `?` shows the keys.

The app from the installer has models ready. With UAS from the source, open the model menu under the text box and add one.

After each answer you see how fast the model wrote it, for example `42 tok/s` (tokens for each second; a token is a piece of a word). No number means that the provider does not count them.

If you press Enter while UAS still answers, your message waits and goes out when the answer is done.

## Keys in the terminal

| Key | Does |
|-----|------|
| Enter | send |
| Ctrl+J, or Shift+Enter in a modern terminal | new line |
| Up | earlier messages |
| Ctrl+R | search your messages |
| Tab | complete a `/` command or an `@` file |
| Shift+Tab | next mode |
| Esc | stop |
| Ctrl+C | clear the box; twice: leave |
| `?` in an empty box | show the keys |

## What you can type

- `@src/app.ts` or `@src/` adds a file or a folder. Files that hold keys are refused.
- `!npm test` runs a command. The model sees the output.
- `/` shows all commands: `/model`, `/mode`, `/new`, `/resume`, `/compact`, `/undo`, `/cost`, `/add`, `/skills`, `/help`, `/settings`, and every skill and command you added.

UAS also reads `UAS.md`, `AGENTS.md` and `CLAUDE.md` of your project, and picks a fitting skill by itself.

## Modes: when UAS asks

| Mode | Reads | Changes project files | Commands | Internet | Sensitive actions |
|------|-------|----------------------|----------|----------|-------------------|
| Ask (first choice) | yes | asks | asks | asks | asks |
| Auto-edit | yes | yes | asks | asks | asks |
| Auto | yes | yes | safe ones run, others ask | known sites, others ask | asks |
| Plan | yes | no | only reading | asks | asks |
| Full auto | yes | yes | yes, in a sandbox | no | asks |

Sensitive actions are keys, money, installs, deletes, pushes and settings. They ask in every mode, every time.

On a Mac, Full auto runs commands inside the system's sandbox: only your project, no internet. On other systems it works in a separate copy of the project (a git worktree) and merges it when it is done.

## Undo

`/undo` puts back the files that the last change touched. If you changed one of them since, UAS asks first. Files that a shell command changed cannot be put back this way; use git for those.

## Long chats

When the model's memory is 85% full, UAS replaces the older part with a summary, for the model only. You still see everything. `/compact` does it now. Change the limit with `"chat": { "compactAt": 0.7 }` in `~/.uas/config.json`.

## Scripts

```sh
uas -p "Explain this project"
uas -p "Fix the tests" --mode auto-edit
uas -p "List the files" --json        # one event per line
```

Exit code 0 means it worked. What would ask is denied, so a script never waits. The API is under `/api/v1/chats`.

## Make pictures

UAS can make pictures in the chat. If the model you chose can make pictures, that model makes them. If it cannot, your own ComfyUI does it. The line under each picture says who made it.

1. Open **Settings › Basics › Pictures and sound** and tick the box. UAS looks for `ComfyUI` in your home folder and on connected disks. If it is somewhere else, press **Choose folder**.
2. In a chat, ask for a picture: "Make a poster of a red fox in the snow". Or type `/image wide a red fox in the snow`. `/image` also works with models that cannot use tools. The shapes are `square`, `wide` and `tall`.
3. Under the picture: **Again** makes a new one, **Better** makes the same one bigger and with more detail (only for pictures from ComfyUI), **Change** changes it, **Save** puts it in Downloads. To change a photo of your own, add it to your message.

You do not have to know if a model makes pictures. UAS does not guess from its name: it asks the model for the picture. If two tries in a row bring no picture, UAS remembers that and your ComfyUI makes this picture and the next ones. If the provider already says that the model only writes, UAS skips the tries. A wrong key, no credit or no internet does not count as a try. The model menu shows a small picture sign next to models that make pictures.

Do you think that UAS is wrong? Press **Try** and the model name under the picture, or say in the chat that the model can do it. The model gets one last try. If it still makes no picture, UAS tells you.

You can add a photo to change even if the chat model cannot see pictures. The photo then goes to the picture maker only.

An online model gets your words, and your photo when you change one. Pictures from ComfyUI never leave your computer. If an online model has a problem, ComfyUI makes the picture and UAS says why. If the model refuses, UAS says that the safety filter blocked it and asks if this computer should make the picture. Type `yes` to do that. With `no`, or any other message, no picture is made. When **Pictures and sound** is off in Settings, only models that make pictures themselves can do it. A ChatGPT plan does not let other apps make pictures, so with a ChatGPT sign-in ComfyUI makes them. Services with their own special picture API also use ComfyUI.

### Let another computer make them

Do you have a strong computer with ComfyUI, and somebody in your family has a weak one? The strong one can make the pictures, voices and songs.

1. Install [Tailscale](https://tailscale.com/download) on both computers and sign in. It is a private network. With two accounts, share the strong computer with the other person: on the Tailscale page **Machines**, press **…** next to it, then **Share**.
2. On the strong computer: **Settings › Basics › Pictures and sound › Another computer**. Tick **Let another computer make pictures, voice and songs here** and copy the code. If there is no code, turn on Tailscale.
3. On the other computer: paste the code in the same place and press **Use it**.

**Without Tailscale on the other computer:** only the strong computer needs it then. Type this once in a terminal there, and allow Funnel on the web page that Tailscale opens:

```bash
tailscale funnel --bg 8791
```

The code in Settings now starts with `https://`. It works from everywhere on the internet, so give it only to a person you trust: who has the code can make pictures, voices and songs on your computer. To end this, type `tailscale funnel reset`; it ends every Funnel of that computer.

**So that the other person does nothing:** the installer can bring the code. Save the code as the GitHub secret `UAS_SHARED_CODE` before you make the installers. UAS there then uses it at the first start. When you turn the switch off and on, the code changes, and you need new installers.

The other person then gets new versions of UAS from your computer too. For each release, type this once on the strong computer: `sh scripts/share-update.sh v0.5.5`. It puts the installers in `~/.uas/installers`.

The strong computer must be on, with UAS running. It gets the words, and the photo when one is changed. It gives no chats, no files of yours and no commands, only UAS installers, and UAS listens on its Tailscale address only (port 8791), not on the Wi-Fi. Only Funnel opens it to the internet. To end it, turn the switch off: the old code never works again. Tailscale itself can reach other programs of a shared computer that are open to the network; its access rules can limit that.

UAS starts ComfyUI for the first picture and closes it after 10 quiet minutes. If your chat model runs on the same computer, UAS closes ComfyUI after each picture. UAS unloads an Ollama chat model first; it does not stop other programs. If too little memory is free, it says so and asks.

It needs the `ComfyUI-GGUF` add-on and the Qwen-Image model files in `ComfyUI/models`, or in `AI-Models/comfyui` next to the ComfyUI folder. If a file is missing, UAS names it. The pictures are in `~/.uas/pictures/chats`, and go away with their chat.

## Make a voice or a song

This uses the same switch: **Settings › Basics › Pictures and sound**. The sound gets a player in the chat, with **Again** and **Save**. Everything is made on this computer.

- **Voice**: ask "Read this out loud", or type `/voice` and the words. The maximum is 4000 characters. It needs an Apple Silicon Mac, a Python folder with `mlx-audio` (in your home folder or next to the ComfyUI folder, with `env` or `mlx` in its name), and the OmniVoice model in `AI-Models` or `Models` at the same places. It needs about 2 GB of free memory.
- **Song**: ask "Sing me a song about rain". Or type `/song` and the style, with the lyrics on the next lines:

```
/song warm folk pop, soft female voice, guitar
[Verse]
Rain is falling on the street
```

Without lyrics nobody sings. A song has 10 to 180 seconds; `/song` makes 60. It needs ComfyUI, the file `ace_step_1.5_turbo_aio.safetensors` in the folder `checkpoints` of the models, and about 11 GB of free memory. If less is free, UAS says so and asks first. Some sung words can be unclear: press **Again** for another try.
