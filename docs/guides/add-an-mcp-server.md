# Add an MCP server

An MCP server gives the agent new tools: a database, a browser, your notes.

1. Open **Store** in the app and choose one, or type `uas add context7`.
2. Fill in its key, if the card asks for one. The key goes to the encrypted secrets.
3. Turn it on. A web server shows the address it talks to. A server that starts a program stays off until you turn it on.
4. Ask for something it can do.

Do you have a config file from another tool (`.mcp.json`, `opencode.json`)? Give UAS its folder: `uas add ./that-folder`.

It does not start? Type `uas doctor`, or open **Status** and press **Restart it**.
