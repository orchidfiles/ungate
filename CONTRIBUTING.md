# Contributing to Ungate

## Quick start

```sh
git clone https://github.com/orchidfiles/ungate.git
cd ungate
pnpm install
```

### Run the dev loop

In Cursor/VS Code:

1. **Command Palette → Run Task → `build:watch all`** — builds dev-kit once and starts the shared, web, and api watchers.
2. Press **F5** to launch the extension in debug mode. The proxy (`apps/api`) is spawned by the extension as a child Node process; its port is detected from stdout.

Individual tasks (`dev-kit build`, `shared build-watch`, `api build-watch`, `web build-watch`) are available in the Run Task picker if you only need a subset. `@ungate/dev-kit` does not expose a watch task — it only ships the lint and vitest configs, so a single `build` after editing it (or after `pnpm install`) is enough.

If you prefer running watchers yourself (no Cursor UI), the underlying commands are:

```sh
pnpm --filter @ungate/dev-kit build
pnpm --filter @ungate/shared build:watch
pnpm --filter @ungate/api build:watch
pnpm --filter @ungate/web build:watch
```

If you only want to iterate on the proxy without the extension UI:

```sh
cd apps/api
DB_PATH=$HOME/.ungate/data-dev.db PORT=4784 node dist/main.js
```

The API listens on `0.0.0.0` by default. `UNGATE_HOST` takes a comma-separated list of addresses instead, for example `UNGATE_HOST=127.0.0.1,10.0.0.5`. Keep `127.0.0.1` in the list for the dashboard, and do not put `0.0.0.0` or `::` first in a multi-address list: on Linux the wildcard takes the port and the other addresses fail with `EADDRINUSE`. `/auth/*`, `/analytics*`, `/settings*` and `/clients*` answer only direct loopback requests on any address; requests through a tunnel or another reverse proxy, and browser requests from any origin except the dashboard webview, get `403`.

## Prerequisites

- **Node.js 22, 24, 25, or 26**: supported by the extension's Node resolver. If the API child fails to start with `No prebuilt binary for ABI ...`, check both the Node ABI and whether a pinned `better-sqlite3` build is available for your OS and architecture.
- **pnpm** — the repo is a pnpm workspace.
- **Cursor 3.7 or newer** with custom OpenAI provider support enabled.

`better-sqlite3`, `cloudflared`, and the `sqlite3` CLI are downloaded and verified automatically on first run through `utils/verified-artifact.ts` with SHA-256 allowlists per platform and Node ABI. You do not need to install them manually.

## Repo structure

```
ungate/
├── apps/
│   ├── api/          # Fastify proxy server
│   ├── extension/    # VS Code / Cursor extension
│   └── web/          # Svelte dashboard
├── packages/
│   ├── shared/       # Types, schemas, constants
│   └── dev-kit/      # ESLint and vitest configs
└── scripts/          # Build and tunnel utilities
```

Data flow: Cursor sends a request from its backend, the request is forwarded through a Cloudflare tunnel to the local proxy, and the proxy translates it to the target provider API.

## Debugging tips

- **API logs** live in two ring buffers of 500 entries each (API stdout/stderr and tunnel stderr), surfaced from the dashboard's Logs tab.
- **Databases**: `~/.ungate/data.db` is the production default; `~/.ungate/data-dev.db` is used when `DB_PATH` is set. Always check which one the running process is using before debugging analytics or auth issues.
- **Native binaries** (`better-sqlite3`, `cloudflared`, `sqlite3` CLI) are stored in `~/.ungate/bin/` with a `<binary>.sha256` stamp. A managed binary without a matching stamp is treated as unverified and re-downloaded.

## Things the linter can't catch

ESLint and Prettier configs live in `packages/dev-kit`. The pre-commit hook runs `lint:fix`, and CI (`.github/workflows/ci.yml`) runs lint, the type checks, the tests and the VSIX packaging on every push and pull request. A few things the linter will not catch that we care about:

- **Don't bypass `VerifiedArtifact`** when adding or updating a downloaded binary. Pin the URL and add the SHA-256 to the allowlist. Do not introduce fallbacks to `latest` releases.
- **Don't write to `state.vscdb` directly** for the OpenAI Key Fix. Cursor ignores reactive storage writes; use `aiSettings.usingOpenAIKey.toggle`.
- **Add bidirectional entries to `src/proxy/tool-mapper.ts`** for any tool you support. Claude OAuth rejects unknown tool names server-side.
- **Don't drop the model-routing branch order** in `src/routes/openai.ts`. MiniMax → mapped → Claude, in that order. Reordering routes MiniMax traffic to Claude and breaks OAuth.

## Testing

- Tests live in `apps/api/tests/`, `apps/extension/tests/` and `apps/web/tests/`. API tests are split into `unit/` and `integration/`; extension and web tests are in `unit/`.
- `apps/extension/tests/live/` is not part of `pnpm test` or CI. It reads the Cursor session of the Linux machine it runs on and lists models with it. Run it from `apps/extension` with `CURSOR_LIVE=1 node_modules/.bin/vitest run --dir tests/live` after changing how the session is read.
- Run them with `pnpm test`. CI runs the same command on Node 22 and 24, and runs on pushes to your fork too, so you can see the result before opening a pull request. The API server is testable in isolation via `apps/api/dist/main.js` on a custom `PORT` and `DB_PATH`.
- Changes in streaming code (`src/streaming/`, `src/proxy/responses-stream-mapper/`) should include tests for both `function_call` and `custom_tool_call` Codex variants.
- Automated tests cover OAuth lifecycle and tunnel-manager behavior with mocks. `pnpm --filter ungate test:live` (`apps/extension/tests/live/`) starts a real Cloudflare quick tunnel with the real `TunnelManager` and the pinned `cloudflared`, calls it from the internet and stops it. It needs network access and no account, runs in a throwaway home directory, and runs in CI (`.github/workflows/live-tunnel.yml`) when the extension or shared package changes, and weekly. End-to-end checks against real provider accounts are performed manually.

## Pull requests

1. Fork and create a branch off `main`: `git checkout -b feat/<short-name>` or `fix/<short-name>`.
2. Use [Conventional Commits](https://www.conventionalcommits.org/) for commit messages. PRs are squash-merged.
3. Husky's pre-commit hook runs `pnpm lint:fix` and `pnpm test` automatically. CI runs lint, the type checks, the tests and the VSIX packaging on every push and pull request. On a pull request from a fork the run may wait for a maintainer's approval; until then the pull request shows no check results.
4. File an issue before opening a *feature* PR so we can agree on scope. Bugfixes and docs PRs can go straight to a PR. Ungate is small on purpose.
5. PR description should cover:
   - **What** changes.
   - **Why** — link the issue or describe the motivation.
   - **How to test** — manual steps or new test cases.
   - Any **breaking changes** to tunnel, OAuth, or streaming behavior. Flag these explicitly because they touch user-visible paths.
6. Keep PRs focused. Split unrelated cleanups into separate PRs.

## Community and license

- **Bugs and feature requests**: [GitHub Issues](https://github.com/orchidfiles/ungate/issues). Use the Bug Report or Feature Request template.
- **Security issues:** see [SECURITY.md](SECURITY.md) for private vulnerability reporting.
- **Questions, setup help, anything else:** see [SUPPORT.md](SUPPORT.md).

By contributing, you agree that your contributions are licensed under the MIT License (see `LICENSE`).
