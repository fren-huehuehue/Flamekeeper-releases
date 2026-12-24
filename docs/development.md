# Flamekeeper: how it works and how to build it

Windows app to manage an Enshrouded dedicated server, on the same PC or on another PC in the network.

> Provided as is under the [MIT license](../LICENSE), without any warranty: use it at your own risk. Read
> [SECURITY.md](../SECURITY.md) before you turn on remote access. Not made by or affiliated with Keen Games; Enshrouded is
> a trademark of Keen Games GmbH.

An Electron app (TypeScript, React) in `electron\`. How to use it: [user guide](../README.md).

Like it? [Support me on Ko-fi](https://ko-fi.com/akapersuasive): a voluntary gift, it doesn't buy support or features.

- **Server**: start, stop (Ctrl+C to the server console, so it saves cleanly; hard stop only after confirmation), restart, status, uptime, memory, server log tail
- **Players online**: read from the server log (join/leave lines with Steam ID). Enshrouded has no kick or admin command, so **Ban** puts the Steam ID in `bannedAccounts` and offers a restart
- **Install/update** via SteamCMD (app 2278520, anonymous); SteamCMD is downloaded on first use
- **General / Gameplay / Access**: editor for `enshrouded_server.json` (name, slots, ports, chat, preset, every `gameSettings` value, user groups with passwords and permissions, banned accounts). Keys the tool does not know are kept as they are; each save leaves `enshrouded_server.json.bak`
- **Backups**: zip of the savegame folder + json, by hand, after each stop and every N hours. **Restore** is one action: pick a backup, click Restore; Flamekeeper stops the server (it saves), backs up the current state (`before-restore`), puts the backup back and starts the server again
- **Mods** (0.5.0+): installs EML, the community mod loader, and manages the mods in the server folder: switch on/off, add zips, remove; also over Remote (see [Mods](#mods))
- **Remote**: let other PCs manage this server, or manage the server on another PC (see below)

## Remote

The window talks to a server through `ServerHost` (`src\shared\types.ts`): `LocalHost` is the server on this PC (process, SteamCMD, config, backups, activity log, its own timer for crash reports and automatic backups); `RemoteHost` is a server on another PC through the Flamekeeper there.

- Transport: TCP (default port 15700) with TLS 1.2/1.3, length-prefixed JSON requests (`src\main\remote\protocol.ts`). Only loopback, private ranges, link-local and the Tailscale/CGNAT range may connect.
- Identity: one self-signed ECDSA P-256 certificate per user and PC in `%APPDATA%\Flamekeeper\identity.json`, key encrypted with Electron safeStorage (DPAPI). Both sides present theirs (mutual TLS) and pin the other's SHA-256 hash.
- Pairing: the server PC shows an 8-character code (40 bits, 2 minutes, one device, closes after 5 wrong tries). Both sides prove knowledge of the code with HMAC-SHA256 over both certificate hashes and two nonces, key from PBKDF2 (200k iterations), so a machine in the middle cannot pair or learn the code in time. The client stores the server's hash, the server the client's (`%APPDATA%\Flamekeeper\remote.json`). When pairing, the user types a name; the server PC lists paired devices as name + computer name, with "Connected now from ..." for live connections, and logs every connection in Activity. Removing a device closes its connections at once.
- Access requests (pairing without a code, e.g. a friend over Tailscale): the client sends `pair.request` with its name and waits (`pair.wait`, 5 s rounds on the same connection); the owner approves or denies on the Remote tab or with `fk`. Both sides show a 6-digit check code from SHA-256 over both certificate hashes, so the owner can compare them by chat (weaker than a code, see [SECURITY.md](../SECURITY.md)). At most 5 open requests; a request disappears when the asker gives up.
- `fk` (`fk.cmd` + `fk.ps1` next to the exe, "Add fk to PATH" on the Remote tab): `fk requests`, `fk approve <nr|name>`, `fk deny`, `fk devices`, `fk remove <name>`, `fk pair`, `fk status`. Talks to the running Flamekeeper over a named pipe (`src\main\remote\pipe.ts`).
- People elsewhere: Tailscale. The firewall button adds a TCP rule for 100.64.0.0/10 on all network types next to the private-network rule; public addresses are always refused.
- Start with Windows: per-user Run key, `--minimized`. Firewall button: TCP port on private networks, game UDP ports on all, one admin prompt; the Remote tab shows whether the rules exist.
- `--profile <name>` keeps separate settings and identity, to run a server and a client Flamekeeper side by side on one PC for testing.

UI is English. Settings: `%APPDATA%\Flamekeeper\flamekeeper.json` (per computer name). Backups default to `Documents\Flamekeeper\Backups`, SteamCMD to `%LOCALAPPDATA%\Flamekeeper\steamcmd`; both folders can be chosen in the app.

On start Flamekeeper writes `steam_appid.txt` (2278520) when missing; without it a server from a Steam library install relaunches through Steam and exits.

## How it works

- **Updates**: installed copies check `fren-huehuehue/Flamekeeper-releases` (this repo: source and installers) on start and every 4 hours and show a banner with **Update now**. The update installs silently and restarts Flamekeeper; the Enshrouded server keeps running. A PC that manages another one also sees when the Flamekeeper there is outdated and can update it (**Update there**). The header menu has **Check for updates**.
- **Server process**: started through a small PowerShell launcher, so it is not in Node's job object and outlives Flamekeeper (closing the window or updating never takes the game down). Stop = Ctrl+C from a separate PowerShell that attaches to the server's console (`src\main\serverProcess.ts`). Keep-awake = a PowerShell holding a SystemRequired power request.

## Mods

The Mods tab (`electron\src\main\mods.ts`, `electron\src\renderer\Mods.tsx`). Enshrouded has no official mod support; mods run through **EML** ([Brabb3l/kfc-parser](https://github.com/Brabb3l/kfc-parser), GPL-3.0).

- **Install EML / Update**: downloads `dbghelp.dll` from EML's latest GitHub release next to `enshrouded_server.exe` and makes `mods\`. Flamekeeper remembers the version (and the dll's size) in `flamekeeper-mods.json` in the server folder; a dll put there by hand shows as "version unknown". The server must be off; Flamekeeper offers to stop it and start it again.
- **Mods**: every folder or `.zip` in `mods\` with `mod.json` at its top is loaded by EML when the server starts. Switched off mods move to `mods-disabled\` (EML does not look there). A zip with `mod.json` at the top is copied as it is; a zip with mod folders one level deep (the usual Nexus download) is unpacked. A mod with an id that is already there replaces it and keeps its on/off state. The list flags mods without a readable `mod.json`, too deep, or with the same id as another switched on mod.
- Before every change a backup `before-mods` (at most one per 15 minutes). Changes while the server runs apply on the next start; the tab shows a Restart notice.
- **Players need it**: per mod tick for mods that change what players see (they need EML and the mod as well); stored in `flamekeeper-mods.json`, the basis for a player package later.
- **Zip all mods**: `dbghelp.dll` with `EML-LICENSE.txt` (GPL-3, `gpl3.ts`) and the switched on mods that load, without Flamekeeper's tweaks (`shareableMods`), in one zip with `mods\` at the top (`buildModPack`), fetched in 4 MB chunks (`modPackChunk`), also over Remote. **`/mods` or `!mods` in Discord** (bot) also adds a request (`modRequests` in `flamekeeper-mods.json`, one per person, at most 20); the Mods tab shows Approve and Deny, Approve sends the zip by DM (at most 10 MB).
- **Turn off mods**: removes `dbghelp.dll` and `eml.json`, moves every mod to `mods-disabled\`, runs SteamCMD `validate` to repair the game files EML changed, then deletes `enshrouded_server.kfc.bak`.
- EML logs JSON lines to `logs\<date>.eml.log`; the tab shows the last lines, and when the server quits on its own Activity lists EML's warnings and errors. These logs are skipped for the Server log tab.
- Remote: zips go to the server PC in 4 MB chunks (`uploadMod`), under the 8 MB message limit. A server PC with an older Flamekeeper answers "Unknown request"; the tab then offers **Update there**.

## Build

In `electron\` (Windows, Node 22 or newer): `npm install`, `npm test`, `npm run dist`. The installer lands in `release\`.

`electron\build.cmd` does the same in `C:\Build\Flamekeeper\electron`, and copies or uploads the installer when a `build.local.cmd` (not in git) says where; see the top of the file.

**Releasing your own version?** Change `publish` in `electron\electron-builder.yml` and `Links` in `electron\src\renderer\controller.ts` to your own repo first. Otherwise your copies keep updating to the original.

Tests: `npm test` (config, backups/restore, players, protocol, mods). `FK_PROCESS_TEST=1 npx vitest run test/process.test.ts`: start, Ctrl+C stop, restore while running and crash report against a fake `enshrouded_server.exe`. `FLAMEKEEPER_SELFTEST=1 FLAMEKEEPER_LISTEN=127.0.0.1 npx electron . --profile selftest`: pairing, access request and update check without a window. `FLAMEKEEPER_SMOKE=1 [FLAMEKEEPER_SMOKE_SHOT=<folder>] npx electron . --profile smoke`: every tab, hidden window.
