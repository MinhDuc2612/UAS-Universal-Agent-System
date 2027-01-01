# Changelog

## 0.5.6 — 2027-01-01

- UAS can lend its models to UAS Chord, also the models of a plan that you are signed in to. Chord never sees your keys or sign-ins.
- UAS on the phone works without Tailscale: the phone opens a link on the UAS site, and the computer answers through it. Tailscale stays as a second way in, for the people who have it. One switch, two codes in Settings.

## 0.5.5 — 2026-12-27

- The installed app updates itself, when its installer brought the code of a computer that shares. It gets the new version from that computer, and installs it the next time UAS starts. **Update now** does it at once.
- The installed Windows app also has **Check for updates**.

## 0.5.4 — 2026-12-27

- The installer can bring the code of the computer that makes pictures, voices and songs. The other person pastes nothing.

## 0.5.3 — 2026-12-26

What this version has:

**Chat**

- The same chat in the desktop app, the browser and the terminal. It goes on when you close the window.
- UAS opens in the chat, with no setup screen. You add a model in the model menu.
- It shows each change before it makes it. **Undo** takes a change back.
- After each answer you see how fast the model wrote it (`42 tok/s`).
- Pictures, voice and songs in the chat: made by your model, or by ComfyUI on your own computer or on another one.

**Models**

- Keys for Anthropic, OpenAI, Gemini, OpenRouter, Hugging Face, xAI, Moonshot, Mistral, DeepSeek, MiniMax, Z.ai and Qwen.
- Sign-in with a ChatGPT or GitHub Copilot plan. Azure, Vertex AI and Bedrock.
- Local models with Ollama and LM Studio, and any server with an OpenAI- or Anthropic-style API.
- The app from the installer has 7 UAS models ready: 5 on NVIDIA's service and 2 free ones on OpenRouter. Everything else is off until you turn it on. UAS from the source has no model.
- An update from an older version puts these settings in place one time. `~/.uas/config.before-update.json` keeps the old ones. Your chats and your own key stay.

**Skills, agents and tools**

- The Store, with a safety card for each thing before you add it.
- Teams of up to 5 agents, tasks at a set time, and tool servers (MCP).
- Works from Zed, Cursor, VS Code, Claude Code, OpenCode and Codex.

**Safety**

- Five modes, a sandbox, rules, an audit log, spending limits, and checks for keys.

**For teams**

- A server with users, roles, company sign-in (OIDC and SAML) and one GPU engine for each organization.

**On your computer**

- Installers for Mac and Windows, an Update button, a notch, 17 languages, light and dark.

## Fixed in 0.5.0 to 0.5.3

- A user of an older UAS saw no models after an update.
- A long chat with a custom server or a UAS model was not made shorter in time, because `Memory % full` stayed at 0.
- `uas -p` could wait forever after a long answer.
- Pictures: a photo to change works with a chat model that cannot see pictures, and models that cannot use tools can ask for a picture.
