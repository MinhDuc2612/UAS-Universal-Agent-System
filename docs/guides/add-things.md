# Add skills, plugins and MCP servers

One command, or the **Store** page in the app.

```sh
uas add superpowers                      # from the UAS catalog
uas add github.com/owner/repo            # any GitHub project
uas add plugin-name@owner/marketplace    # one plugin of a Claude marketplace
uas add ./my-folder                      # a folder on this computer
```

UAS finds what is inside by itself. It reads UAS and ECC folders, `SKILL.md` folders (Claude, Codex, Superpowers, opencode), Claude plugins and marketplaces, opencode and MCP config files, and UAS plugins.

## The safety card

Before anything is added, a card shows where it comes from, what is inside, what it can do, its license, its signature, and what the safety check found. Then you choose **Add**, **Pick some** or **Cancel**.

- Some parts can run commands: hooks, plugins, and MCP servers that start a program. **In the app**, the card has one switch for them, **Turn it all on now**. It is on at the start, and it shows each command and web address. Turn it off to add them turned off. **In the terminal**, they are turned off: UAS asks for each server, and you turn on the rest later.
- A part that fails the safety check cannot be added.
- Keys go to the encrypted secrets. They are never shown again, and never in `config.json`.
- Nothing from the project runs while UAS reads it.

The safety check finds known bad patterns. It does not prove that something is safe. Add things from people you trust.

## Use, switch, update, remove

A new skill works at once: no restart.

```sh
uas list                  # what is added, and what is on
uas update superpowers    # shows what changed, then asks
uas update --all
uas remove superpowers    # also deletes its keys
```

In the app, use the switches on the **Installed** tab. When an update changes a hook, a plugin or a server, the card shows it, and you decide again.

## For scripts

```sh
uas add superpowers --dry-run --json                     # the card as data
uas add superpowers --yes --only skill:brainstorming
uas add context7 --yes --on mcp:context7                 # turn on a server
printf '%s\n' "$TOKEN" | uas add notion --yes --on mcp:notion
uas setup --model ollama/qwen3 --mode ask --pack coding --yes
```

The same over the API: `GET /api/v1/store/catalog`, `GET /api/v1/store/installed`, `POST /api/v1/store/add`, `PATCH` and `DELETE /api/v1/store/installed/:id`, `POST /api/v1/store/installed/:id/update`.

## The catalog

The list is `catalog/index.json` in the UAS repo. Each entry is pinned to one exact commit or package version. UAS gets a new list at most once a day, and uses the last one when it is offline.

To make, sign and check your own source, see [capabilities](capabilities.md).
