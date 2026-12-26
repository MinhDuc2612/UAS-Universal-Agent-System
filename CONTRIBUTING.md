# Help to build UAS

Thank you. Bug reports, fixes, translations and guides all help.

## Report a problem

Open an [issue](https://github.com/MinhDuc2612/UAS-Universal-Agent-System/issues/new/choose). `uas doctor` shows useful facts about your computer. Remove keys and private text first.

A security problem is not for an issue: see [SECURITY.md](SECURITY.md).

## Change the code

You need [Node.js 22](https://nodejs.org) or later and Git.

```bash
git clone https://github.com/MinhDuc2612/UAS-Universal-Agent-System.git uas
cd uas
npm ci
npm run compile
node dist/src/control/cli/main.js
```

UAS keeps its settings and chats in `~/.uas`. To try your change without touching your own, start it with another home: `HOME=$(mktemp -d) node dist/src/control/cli/main.js`.

Before you open a pull request:

```bash
npm run lint
npm run format:check
npm run typecheck
npm test
npm run dashboard:test
npm run dashboard:e2e   # one time before: npx -w dashboard playwright install chromium
```

The parity tests read the ECC project. Get it one time, at the commit that they were written for:

```bash
git init -q reference/ECC
git -C reference/ECC fetch -q --depth 1 https://github.com/affaan-m/ECC.git 4adeee6732a12d1540f49a4d50a38ce8c97f9a53
git -C reference/ECC checkout -q FETCH_HEAD
```

## What we look for

- **One change in one pull request.** Say what was wrong and how you checked it.
- **A test for each fix.** It fails without your change. Tests use mock providers: no network, no cost.
- **Simple words in the app.** One line, at most 12 words. New text goes into all 17 files in `dashboard/src/i18n/locales/`.
- **Safe by default.** No provider turns on by itself, and nothing leaves the computer without the user's choice.
- **No secrets.** CI scans each commit. A fake key in a test gets the comment `gitleaks:allow`.
- **Look at your change** in light, dark and phone width. The design rules are in [docs/design.md](docs/design.md).

The [README](README.md#parts-of-the-repo) shows where things are. When you change an adapter, change its part of the [threat model](docs/threat-model.md) too.

## License

UAS is Apache-2.0. When you send a change, you agree that it has the same license.
