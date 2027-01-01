# UAS desktop

The same dashboard in its own window, built with Tauri 2. The app starts `uas serve`, opens the dashboard link it prints, and stops the server when you quit the app. The dashboard and the API share one origin, so the local API works as in a browser.

To run it from this folder, you need:

- Rust (`cargo`).
- `uas` on your PATH, or `UAS_BIN` set to the `uas` program.
- A fresh build of the `uas` folder: `npm run compile` (it builds the CLI and the dashboard). `uas serve` shows the dashboard build next to the CLI, so an old build shows an old dashboard.

Run it: `cd desktop && cargo run`

## The installers

On a Mac: `npm ci`, then `sh desktop/bundle.sh`. It makes `desktop/target/UAS-mac-<arm64 or x64>.dmg`, for the kind of Mac that runs it.

On 64-bit Windows, in Git Bash: `npm ci --ignore-scripts`, then `sh desktop/bundle.sh`. It makes `desktop/target/UAS-windows-x64.exe`. It installs for one user, in `%LOCALAPPDATA%\UAS`, and needs no administrator. `.github/workflows/windows.yml` builds it, installs it, opens it and removes it again (`windows/try.ps1`).

This app has UAS and Node.js inside. It also brings the UAS models, the first settings (`desktop/first/`) and the keys that you give to `bundle.sh`. Anybody who has the file can read these keys, so give it only to people you trust. A person who gets it needs no Node.js, no git and no terminal. `UAS_BIN` still wins, when it is set.

The Windows app also has Git with its Bash inside, because UAS runs commands in Bash. The Mac app has no `git`: macOS offers to install it at the first use. Neither has Playwright, so the `browser` tool is off.

A tag such as `v0.5.3` makes a draft release on GitHub with the installers for Apple and Intel Macs and for Windows (`.github/workflows/release.yml`). First set the same version in `package.json`, `desktop/tauri.conf.json` and `UAS_VERSION`.

The app has no paid signature. Windows shows a warning: the user clicks **More info**, then **Run anyway**. macOS stops it the first time. The user opens **System Settings, Privacy & Security** and clicks **Open Anyway**. To remove this step you need a paid Apple developer account. Then `bundle.sh` must also sign the programs in `Resources/uas` and send the app to Apple ([Tauri: macOS signing](https://v2.tauri.app/distribute/sign/macos/)).

## The notch

`src/notch.rs` has the placement math and its tests: `cargo test`. `src/main.rs` shows the window while the main window is hidden. The page is `/notch` in the dashboard.

A page asks the app for something with a visit to `/__desktop/<what>`. The app sees it, stops it, and does only what `request()` knows. So no page has Tauri rights.

Settings: `notch` in `~/.uas/config.json`, or Settings, Basics. Guide: [the notch](../docs/guides/notch.md).
