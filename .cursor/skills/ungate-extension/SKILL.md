---
name: ungate-extension
description: Rules and platform limits for the Ungate Cursor extension in apps/extension. Use before reading, changing, debugging or testing code in apps/extension - cloudflared and ngrok tunnels, hostname screening, several Cursor windows and runtime state, Cursor API limits and minimum version, Cursor session and Linux keyring, native binary downloads.
---

# apps/extension — VS Code extension

Entry point for the user. Manages the API process, the tunnel and the dashboard webview.

## Compatibility

Minimum Cursor is 3.7: VS Code Extension API 1.105.1, extension host on Node 22.22. Keep `engines.vscode` and `@types/vscode` on 1.105. Cursor refuses to install an extension that asks for a higher API level than it reports (Help → About, or `vscodeVersion` in the app's `product.json`). When raising the floor, update `README.md` and `CONTRIBUTING.md` too.

## Cursor limits

- Writing to Cursor's `state.vscdb` has no effect: Cursor does not re-read it. The key fix uses the `aiSettings.usingOpenAIKey.toggle` command instead.
- No command lets an extension set the OpenAI Base URL or the API key. Auto tunnel copies the URL and the user pastes it.
- Background code may turn Cursor's OpenAI API Key switch on only while the key auto-fix toggle is on. Auto tunnel has its own toggle and must not bypass it; with auto-fix off it only reminds the user to check the switch.

## Cursor session on Linux

Cursor encrypts its stored token with Electron `safeStorage`. `CursorKeyringPassword` reads the key from the desktop keyring.

- Secret Service: the entry is `application=Cursor`, from `name` in Cursor's `package.json`, not `applicationName` in `product.json`. The match is case-sensitive.
- KWallet: Electron 43 `safeStorage.encryptString` keeps Chromium's names, folder `Chromium Keys` and entry `Chromium Safe Storage`. Check them again when Cursor moves to a new Electron major.
- Keyring reads run in the background and must not open a password prompt. Use `secret-tool search` without `--unlock`, not `lookup`, and call `kwallet-query` only when `isOpen` returns true.
- A failed read is cached for 30 s. Turning the provider off must call `CursorBridge.disconnectProvider()`, which drops the cached session, so that reconnecting reads the keyring at once.

## Several windows

- Windows share `~/.ungate/runtime-state.json`. The leader window runs the API and the key fix loop; the tunnel owner window handles the tunnel. Change shared state through `RuntimeStateStore`.
- Timings (heartbeats, retries, timeouts) are in `src/runtime-state/config.ts`.

## Stopping the API

The API's side of the shutdown is in `.cursor/skills/ungate-api/SKILL.md` → Server.

- Stop the API process only through `ApiServer.terminate()`, never with a bare `kill()`: a process with a blocked event loop never runs its SIGTERM handler and needs the SIGKILL deadline.
- Start a new API only after `stoppingExit`. Until the old process exits it may hold the port, and its exit would be taken for the new one's.
- A stopping API keeps logging, and `stdoutBuffer` still holds its `localhost:<port>` line. Reading the port from it again restarts the health checks, and their failures cut the drain short.
- Keep `killGraceMs` above the 4 s the API itself may spend closing connections after the cut.

## Quick tunnel

- `cloudflared` runs detached so that it survives an extension-host crash. The next window adopts it by the recorded pid and metrics port. Closing the last window still stops it.
- The runtime state records one pid, so `start()`, `stop()` and a successful `adoptOrphanedTunnel()` also stop every other `cloudflared` Ungate started. They are recognized by the `--logfile` argument, so a `cloudflared` the user runs is never touched. After a failed adoption leave the others alone: the next start or stop cleans them up.
- The public URL comes from `GET /quicktunnel` on the metrics port, not from the log. `api.trycloudflare.com` in that response is not a tunnel hostname; ignore it.
- Failed starts and unexpected exits are retried with backoff. `stop()` or a newer `start()` must cancel every pending retry (the `generation` check).
- Windows has no `ps`: process command lines come from `Get-CimInstance` there, and from `/proc` on Linux.

## Hostname screening

Providers pick random words for hostnames, and some are offensive. `TunnelHostnameScreen` compares whole words with a bundled list.

- Never put a rejected hostname in a log, the runtime state, the clipboard, a notification or an error. Pass provider log lines through `TunnelHostnameScreen.redact`.
- Quick tunnel: request another hostname, up to the attempt limit.
- ngrok: the free domain is fixed per account, so the tunnel keeps running with `url: null` and `warning: 'offensive-hostname'`. A domain the user set is not screened.

## ngrok

- Pass the authtoken in `NGROK_AUTHTOKEN`, never in argv, which other local users can read. It is stored in VS Code Secret Storage and is never sent to the webview or the API.
- Take the tunnel URL only from the `url` field of the `started tunnel` event. ngrok's error text contains links to its own site.
- stderr is plain `ERROR:` text even with `--log-format json`. A rejected token exits with code 1 a few seconds after the start.

## Native binaries

- better-sqlite3, cloudflared, ngrok and the sqlite3 CLI are downloaded at pinned versions through `src/utils/verified-artifact.ts`. Do not extract, copy or run anything before its SHA-256 matches, and do not fall back to a `latest` release.
- An installed binary without a matching `<binary>.sha256` stamp is unverified: replace it, never run it. Unsupported platforms fail with an error, and there is no manual override.
- better-sqlite3 must match the ABI of the Node that runs the API, not Electron's.
- sqlite.org publishes no arm64 CLI for macOS or Linux; users there need `sqlite3` on `PATH`.
