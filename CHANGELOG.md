# Changelog

## Unreleased

### No setup screen

- UAS opens in the chat at once, in the app and in the terminal. Pick or add a model in the model menu of the chat. `uas setup` still asks step by step when you type it.

### Speed of each answer

- After each answer, the chat in the app and in the terminal shows how fast the model wrote it, in tokens per second (`42 tok/s`). The wait before the first word does not count, and neither do thoughts that the provider counts apart. No number: the answer came in one piece, or the provider does not count tokens.
- Fixed: for your own servers, `Memory % full` stayed at 0, so a long chat was not made shorter in time. UAS now asks them to count the tokens.

### Provider logos

- Settings › Providers, Models and the model menu in the chat show the logo of each known provider.

### Store logos

- Servers from the public MCP list and things you added show their logo. UAS gets it from the maker's site or GitHub when the card shows, and keeps it for 30 days in `~/.uas/cache/store-logos`.

### Voice and songs in the chat

- Ask UAS to read a text out loud or to sing a song, or type `/voice` or `/song`. A player shows in the chat, with Again and Save. OmniVoice makes the voice and ACE-Step (in ComfyUI) makes the song, both on your computer. Same switch as pictures. Guide: `docs/guides/chat.md`.

### Pictures from another computer

- A computer with ComfyUI can make pictures, voices and songs for another one. Settings › Basics › Pictures and sound › **Another computer** gives a code; the other person pastes it. It works through Tailscale, and gives no chats, no files and no commands. With Tailscale Funnel the other person needs no Tailscale. Guide: `docs/guides/chat.md`.

### Fixes

- `uas -p` ends after a long answer. It could wait forever.

### Pictures in the chat

- Ask for a picture, or type `/image`. UAS runs your own ComfyUI in the background and shows the picture in the chat, with Again, Better, Change and Save. Off until you turn it on in Settings › Basics. Guide: `docs/guides/chat.md`.
- If the chosen model makes pictures itself, it makes them; else ComfyUI does. UAS finds this out by itself: it asks the model for the picture, and after two tries without one it uses ComfyUI from then on. If you know better, press **Try** under the picture or say so in the chat: the model gets one last try, and UAS says if it still cannot.
- A photo to change also works with a chat model that cannot see pictures.
- Models that cannot use tools now work in the chat; they answer with words and can still ask for a picture.

### Providers and live resources

- Resources now refresh live CPU and memory usage. Providers are off until explicitly enabled, with a first-run Settings banner and clear CLI errors.
- Settings › General holds the default model, per-task spending limit, language and theme. Settings › Providers adds switches, environment-file keys and official plan sign-in with notes for plans that are still locked.
- Models › + Add model discovers or accepts custom model IDs and applies them without a restart. Ollama models can be downloaded from Settings › Providers with progress.
- Provider changes apply in the running router. New keys stay in the private environment file, legacy JSON keys migrate with `uas doctor --fix`, and `uas provider list|on|off` covers terminal users. Setup notes: `docs/guides/provider-sign-in.md`.

### Providers: a curated model list

- A custom provider can declare `models: [...]` in `~/.uas/config.json` and then offers exactly that list.
- A call for a model outside the list is refused, and the error names the list.

### Dashboard: a lighter interface

- The sidebar has 6 entries: Status, Agents, Models, Sessions, Project, Settings. The other pages are tabs: Agents › Workflows, Marketplace; Project › Memory, Monitor; Settings › General, Permissions, Org, API.
- The language picker is in Settings › General (and on the sign-in page).
- The Blocked banner touches the header and names the kind of call, for example `⏸ BLOCKED · FILE`.
- A side panel shows only when you pick an item. Below 1200 px the 4 Status tiles wrap to 2×2.
- CLI lines and the routing editor sit behind a closed "Advanced" fold. On Agents, the task form opens from "+ New task" or a row's Start.
- The session panel counts the trace's tool calls and risk events. API routes are grouped by area. "No limits set" is one line.
