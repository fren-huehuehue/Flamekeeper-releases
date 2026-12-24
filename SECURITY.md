# Security

Flamekeeper is a hobby project, provided as is under the [MIT license](LICENSE): no warranty, and no promise that a
reported problem gets fixed. Whoever installs, changes or passes it on does so at their own risk. Everyone is free to
fork it and fix things there.

## No liability for security holes, now or later

- Flamekeeper contains and downloads software made by others: Electron (with Chromium and Node.js), npm packages,
  SteamCMD, EML and mods. New security holes are found in such software all the time. One of them can make a
  Flamekeeper that was fine on the day of its release vulnerable later.
- An update of Flamekeeper, or of any of those parts, can also bring in a new hole.
- As far as the law allows, the maker is not responsible or liable for such holes, for updates that come late or not at
  all, or for any damage that comes from them.
- The maker tries to release an update when a serious hole in one of the parts affects Flamekeeper, as a favour and not
  as an obligation. Only the newest version gets updates.
- Not comfortable with that? Do not use remote access, or do not use Flamekeeper.

Do not put passwords, tokens, webhook URLs, IP addresses, Steam IDs or full log files in an issue.

## Good to know before you use it

- **A paired PC has full control.** It can change every setting, including the folders Flamekeeper starts programs
  from, add mods, and read the server passwords, Discord bot token and webhook. Treat pairing as giving someone your
  Windows account on that PC, and only pair people you trust that much.
- **Remote access is for your own network or Tailscale.** Flamekeeper refuses public addresses. Do not forward its
  port (TCP 15700) in your router.
- **Pairing with a code is the stronger way.** An access request without a code relies on comparing a 6-digit check
  code, which someone who already controls the network in between could forge. Use a code when you do not trust the
  network.
- **Discord secrets are stored as plain text** in `%APPDATA%\Flamekeeper\flamekeeper.json`, and server passwords in
  `enshrouded_server.json` (that is how the game reads them) and in every backup zip. Do not share these files.
- **Discord messages show the server name and the PC's computer name** in their footer, and player names.
- **Mods run code on the server.** Only add mods you trust. EML and SteamCMD are downloaded from their makers over
  HTTPS; Flamekeeper does not check them any further.
- **The installer is not signed.** Updates come from the GitHub repo in `electron/electron-builder.yml`.
