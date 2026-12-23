---
name: ungate-extension
description: Rules and platform limits for the Ungate Cursor extension in apps/extension. Use before reading, changing, debugging or testing code in apps/extension - cloudflared and ngrok tunnels, hostname screening, several Cursor windows and runtime state, Cursor API limits and minimum version, native binary downloads.
---

# apps/extension — VS Code extension

Entry point for the user. Manages the API process, the tunnel and the dashboard webview.

## Compatibility

Minimum Cursor is 3.7: VS Code Extension API 1.105.1, extension host on Node 22.22. Keep `engines.vscode` and `@types/vscode` on 1.105. Cursor refuses to install an extension that asks for a higher API level than it reports (Help → About, or `vscodeVersion` in the app's `product.json`). When raising the floor, update `README.md` and `CONTRIBUTING.md` too.

## Cursor limits

- Writing to Cursor's `state.vscdb` has no effect: Cursor does not re-read it. The key fix uses the `aiSettings.usingOpenAIKey.toggle` command instead.
- No command lets an extension set the OpenAI Base URL or the API key. Auto tunnel copies the URL and the user pastes it.

## Several windows

- Windows share `~/.ungate/runtime-state.json`. The leader window runs the API and the key fix loop; the tunnel owner window handles the tunnel. Change shared state through `RuntimeStateStore`.
- Timings (heartbeats, retries, timeouts) are in `src/runtime-state/config.ts`.

## Quick tunnel

- `cloudflared` runs detached so that it survives an extension-host crash. The next window adopts it by the recorded pid and metrics port. Closing the last window still stops it.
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
