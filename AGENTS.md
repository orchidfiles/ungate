# Ungate — architecture and project structure

## Purpose

Ungate is a Cursor extension that lets you use Claude, ChatGPT, and MiniMax subscriptions instead of paying for API tokens. It consists of a VS Code extension, a local HTTP proxy (Fastify), a Svelte WebUI, and a shared types/constants library. The primary user value is using a subscription through Cursor's native chat, not exposing a generic proxy for arbitrary providers.

Scope: one monorepo with the extension, proxy, and web UI. Tunnel integration is part of the product because Cursor cannot reach `localhost` from its backend. An optional ngrok domain the user already owns can be passed through to ngrok. Hosted deployment, hosting or managing custom domains for users, and external key-management infrastructure are out of scope.

## Code style

Prefer OOP with classes over standalone pure functions.

- Put named logic on classes: instance classes for stateful units, all-static classes for helpers and facades.
- One class per file. Do not mix static and instance methods on the same class.
- Do not add module-level helper functions (`function foo`, `export function bar`). Exceptions: VS Code `activate` / `deactivate` entrypoints.
- Prefer self-documenting names and structure over comments.

## Commits and pull requests

Write commit messages (subject and body) and pull request titles and descriptions in English.

## User settings

All user-facing Ungate settings belong in the dashboard UI (`apps/web`), not in VS Code / Cursor Settings.

- Add or change a setting only when it is controllable from the dashboard (Settings page / tunnel panel / related webview controls).
- Do not introduce settings that exist only under `contributes.configuration` or that users must find in Cursor/VS Code Settings.
- Storage may use `ExtensionContext.globalState`, the runtime state file, or the API SQLite settings — that is an implementation detail. Do not add `contributes.configuration` entries for Ungate prefs. The control surface for the user is the dashboard.
- Commands and the status bar may mirror toggles that already exist in the dashboard; they are shortcuts, not a separate settings home.

## Monorepo (pnpm workspace)

```
ungate/
├── apps/
│   ├── api/          # Local proxy server (Fastify + TypeScript)
│   ├── cursor-proxy/ # Experimental local proxy between Cursor and its server
│   ├── extension/    # VS Code / Cursor extension
│   └── web/          # Web UI (dashboard) in Svelte
├── packages/
│   ├── shared/       # Shared types, schemas, constants, helpers
│   └── dev-kit/      # Linter, vitest configs
└── scripts/          # Utilities (build, tunnel, check-tunnels)
```

Before changing code in these packages, read their skills:

- `apps/api` — `.cursor/skills/ungate-api/SKILL.md`: routing, database, provider quirks, running a single test
- `apps/extension` — `.cursor/skills/ungate-extension/SKILL.md`: tunnels, several windows, Cursor limits, native binaries
- `apps/cursor-proxy` — `.cursor/skills/ungate-cursor-proxy/SKILL.md`: TLS interception, Claude model rewriting, requests without a Claude account

Browser code (`apps/web`) imports from `@ungate/shared/frontend`, which must stay browser-safe. The message types between the extension and the webview are there too.

## Data flow

Cursor → Cloudflare Tunnel → Ungate API → Provider API. Cursor cannot call localhost, so a public tunnel URL is required. Ungate listens on a custom OpenAI Base URL, transforms requests into the target provider format and back.

With the experimental Cursor proxy on, `apps/cursor-proxy` adds the tunnel URL and the Ungate key to requests for built-in Claude models, so they need no Base URL in Cursor. They still reach the API through the tunnel.

## Packaging copies

`scripts/build-package/run.sh` overwrites `apps/extension/CHANGELOG.md`, `apps/extension/README.md`, and `apps/extension/LICENSE` from the repo root. Edit only the root files (`CHANGELOG.md`, `README.md`, `LICENSE`); do not change the copies under `apps/extension/`.
