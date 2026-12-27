---
name: ungate-api
description: Rules and provider quirks for the Ungate proxy server in apps/api. Use before reading, changing, debugging or testing code in apps/api - Fastify routes, admin route guard, model routing, SQLite and Drizzle migrations, Claude OAuth, tool name mapping, ChatGPT Codex and MiniMax streaming.
---

# apps/api — proxy server

Fastify v5, spawned by the extension as a child Node.js process. Bundled with `tsup` (CJS): production entry is `bundle/main.cjs`, dev entry is `dist/main.js`.

## Server

- The extension finds the port by matching `localhost:(\d+)` in stdout. Keep the `[ungate] listening on localhost:<port>` line in `src/server.ts`, and keep it outside quiet mode.
- Admin routes (`/auth/*`, `/analytics*`, `/settings*`, `/clients*`) must stay unreachable through the tunnel. Register new ones inside the `LocalRequestGuard` scope in `src/routes/api-routes.ts`. The guard also rejects any `Origin` other than `vscode-webview://`, so websites open in the user's browser cannot call them.
- `fetch` decodes a compressed upstream body but keeps its headers. Never forward the upstream `content-encoding` or `content-length`: the compressed length truncates the decoded body. Copy headers with `CompletionStreamingGateway.copyUpstreamHeaders`.
- `ServerShutdown` owns SIGTERM, SIGINT and SIGHUP; a second handler elsewhere would end the process before the drain. The first signal stops accepting connections and gives open requests 30 s, a second one ends the wait. Streams still open are cut through `OpenStreams`, so every handler that streams to a client must add a cutter and remove it when the stream ends. A cut is recorded as `aborted`, not as a provider error. The extension sends the second SIGTERM after 10 s, or at once to an API that stopped answering `/health`, and SIGKILL 6 s after it (`apiServer` in its `src/runtime-state/config.ts`).
- `GET /v1/pool` reports `available` by the same rules as `AccountFallback`: with auto-switch off only the active account counts.

## Tests

`pnpm run test:unit` / `pnpm run test:integration`. The `src/...` alias exists only in the vitest configs, so a single file needs one: `pnpm exec vitest run --config tests/unit/vitest.config.ts <file> [-t <name>]`. `pnpm run test:unit -- <file>` ignores the filter and runs the whole suite.

`pnpm run lint` covers only `src/`; lint a test file with `pnpm exec eslint <file>`. This also checks formatting: the Prettier options live inside the ESLint config, so a direct `prettier --check` uses the defaults and reports correctly formatted files.

Types of `@ungate/shared` come from `packages/shared/lib`, which is a gitignored build output: after switching branches or editing `packages/shared/src`, type and lint errors about its exports can mean a stale build. Rebuild with `pnpm --filter @ungate/shared build`. To run tests without a rebuild, use a temporary Vitest config that aliases `@ungate/shared` to `packages/shared/src/index.ts` and `@ungate/shared/frontend` to `packages/shared/src/frontend.ts`; type checks and ESLint still read `lib`.

Vitest does not type-check. `Promise.withResolvers` passes at runtime but fails `tsc` and ESLint (TS2550); use `new Promise` with a captured `resolve`.

Check connection handling on Node 22 and 24, which CI uses, not only on a newer local Node: `server.close()` waits there for a connection that never sent a request, while Node 26 closes it, so a shutdown test can pass locally without the fix. The installed `better-sqlite3` binary fits one Node ABI, so under another version the integration config fails in its database setup. Tests that do not touch the database can run there with a temporary Vitest config without `setupFiles` and `globalSetup`.

## Model routing

- `model_mappings` is the source of truth: each model ID maps to one provider. There is no global provider setting.
- Branch order in `src/routes/openai.ts` matters: MiniMax (mapping or name prefix) → mapped OpenAI → mapped Cursor → Claude as the default. A Cursor mapping never falls through to Claude.
- Cursor strips a trailing reasoning tier from the model ID and sends the effort separately, so `gpt-5.6-sol-fast-medium` arrives as `gpt-5.6-sol-fast`. `ModelMappings.resolveForChatCompletion` restores it. The dropped-suffix match must stay ahead of the upstream match, otherwise rows that differ only by service tier collapse into one.

## Database

- SQLite through Drizzle and better-sqlite3. `~/.ungate/data.db` is the default, `~/.ungate/data-dev.db` is used in dev through `DB_PATH`. Check which one the running process uses before debugging auth or analytics.
- Claude and ChatGPT logins live in `oauth_accounts` (tokens, cooldown, needs-login state, one row per account); `oauth_policies` holds the active account and auto-switch per provider. `provider_settings` holds the MiniMax key; Claude/OpenAI rows there come only from older builds and are adopted at startup.
- Generate migrations with `pnpm drizzle-kit generate --name <index>`; files are named `_0000.sql`, `_0001.sql`, …
- When a rebase renumbers a migration, change the file name and its `idx`, `tag` and `when` in `drizzle/meta/_journal.json`. `when` must be later than in the previous entry: Drizzle silently skips a migration whose `when` is not above the last applied one. A local database that already ran a later `when` from another branch skips it too.
- Default models are seeded only by migrations, with `INSERT OR IGNORE`. There are no runtime defaults in code.

## Account rotation

`AccountFallback.run` in `src/proxy/account-fallback.ts` sends a request through the saved Claude or ChatGPT accounts; `UsageLimitClassifier` decides what counts as a limit.

- Only an exhausted subscription limit, an active account still in cooldown from one, or an account whose credentials cannot be used starts rotation, and only with auto-switch on. Ordinary 429 throttling and a rejected `overage` window alone do not rotate or set a cooldown.
- Network errors, 500/502/503/504/529 and an early SSE `overloaded_error`, `api_error` or `server_error` are retried before output, within the limits of `UPSTREAM_RETRY`. A second failure on one account borrows the next one for this request only: the saved selection, `lastSwitchReason` and cooldowns stay as they are. If the borrowed account is limited or signed out, the client gets the original failure, not a 429 or 401.
- `UpstreamHeadersTimeout` is never retried: the client has already waited too long, and the slow request may have used quota.
- The client gets no bytes until the request is committed, so keep `UPSTREAM_RETRY.maxElapsedMs` + `HEADERS_TIMEOUT_MS.stream` + `SSE_GATE_MAX_MS` (20 + 90 + 10 s) under the 125 s after which Cursor aborts. Raising one of them means lowering another.
- `attempts` in analytics counts every try, including the same account. A request repeated only on its own account (`upstream_retry`, `tool_args_repair`) does not count as a rotation; add a new reason of this kind to `ROTATED` in `src/database/insights.ts`.
- An account that needs login, was removed, has no valid token, or still gets a 401 after the refresh retry rotates with reason `auth`. When every tried account failed on its login, the client gets a 429 with the earliest reset if auto-switch is on and another account is cooling down, otherwise a 401. With no active account to try, it is always a 401. Only a rejected or missing refresh token marks an account needs-login. A 401 from the model endpoint never does, even after a successful refresh: during a provider-wide outage one request would sign out the whole pool.
- A 429 answered by Ungate itself describes the account that becomes usable first, not the last one tried (`AccountFallback.limitHeaders`). Claude Code 2.1.112 ignores `anthropic-ratelimit-unified-status` and `-reset` on a 429 without `-representative-claim`, so the claim is rebuilt from the cooldown reason: `anthropic_usage_limit_7d_5h` lists the rejected windows with the claimed one last. Keep that order. Never send an estimated reset as `resets_at` or `-reset`: clients show it as exact.
- `SsePrecommitGate` can retry on another account only before output starts. Once text or a tool call has started, a limit sets the cooldown but the request is not replayed.
- Account switches compare the policy revision, so a manual selection made during a request wins over the automatic one.
- The switch reason is saved as `lastSwitchReason` and shown in the dashboard. Give every new reason a text in `apps/web/src/features/auth/account-format.ts`; without one the user sees the raw code, and no test or type check catches it.
- `telemetryDeferred` on the request context means the stream records its own analytics row; the route must not record a second one.

## Subscription usage

`src/usage/` keeps each account's usage windows in memory for the dashboard. It never creates or extends a cooldown and never drives account switching. The one exception to display-only: a successful endpoint fetch may lift an existing cooldown (`upgrade-detector.ts`).

- A cooldown is lifted when the plan tier ranks higher than the last one saved in `oauth_accounts.planType`, or when it came from a usage limit and every endpoint window is under 100%. Header-only data never lifts it, and needs-login is never touched. Entering a cooldown triggers one throttled refresh.
- Two sources feed `AccountUsageStore`: rate-limit headers of every upstream attempt, recorded in `AccountFallback.run`, and the providers' usage endpoints, fetched by `UsageFetcher` through `POST /auth/:provider/usage/refresh`. Fetches are throttled to one per account per minute; `force` skips that and is only for explicit user actions.
- Claude reports utilization as 0–100 in the endpoint body but as a 0–1 fraction in the headers.
- Updates merge by window id, so headers never drop windows only the endpoint reports, such as `7d_opus`. A window the endpoint reports as `null` is dropped.

## Usage insights

`GET /analytics/insights?period=` reads per-request telemetry from `requests` through `UsageInsightsQuery` in `src/database/insights.ts`. It is analysis-only and never influences routing or account selection.

- `RequestHeuristics` runs once in `src/routes/openai.ts`; its result travels on `RequestContext.telemetry` to every `Requests.record` call. Merge into `context.telemetry`, do not replace it.
- `/v1/messages` does not go through `RequestHeuristics`. `src/routes/anthropic.ts` adds `clientId` and leaves one row per request: `AnthropicSseTap` reads a stream without changing its bytes and records it at the end, other responses are recorded by `CompletionRequestTelemetry.recordPassthroughResponse`. A failed write is logged and must not break the answer. `/v1/responses` works the same way, with `ResponsesSseTap` and `recordCodexStream` for streams.
- Sessions and continuations are estimates. `sessionKey` hashes the whole message that opened the chat, because Cursor's shared preamble makes a prefix collide across chats. If the preamble is a separate user message, the first one with `<user_query>` is used. The model is left out so switching models keeps the session.
- Telemetry columns added in `_0013` are null for older rows; the dashboard shows them as not tracked, not as 0. `cacheReported` marks rows whose provider reported a cache split, and only those count toward the cache hit rate.
- A request the client cancelled is stored with `stopReason: 'aborted'` and its provider as `source`. `source: 'error'` is only for failures, because it feeds the account error counts.
- `inputTokens` is the total input including cache reads and writes. `reasoningChars` is the thinking text length, because Anthropic reports no thinking-token count.

## Claude

- **Request fingerprint.** Anthropic OAuth requires requests that look like Claude Code: `?beta=true`, the `claude-cli/<version> (external, claude-vscode)` User-Agent, `x-stainless-*` headers and the `anthropic-beta` list. The captured packet is in `src/proxy/claude-code-packet.ts`, headers are built in `RequestBuilder.getClaudeOAuthHeaders()`.
- **Claude Code as the client.** On `/v1/messages` and `/v1/messages/count_tokens`, `AnthropicCallerDetector` recognises the real CLI by its `claude-cli/` User-Agent. Its body goes upstream unchanged, so the tool mapping, system prompt and argument rules below do not apply, and its tools may have no `description` or `input_schema` (server tools such as `web_search_20250305`). Only the headers matched by `FORWARDED` in `src/proxy/anthropic-caller.ts` are sent, with the account's token and the OAuth beta added; the client key must never go upstream. `count_tokens` leaves no `requests` row.
- **Connections.** Send Claude requests through `AnthropicClient.post()`, not a plain `fetch`. On Node 26 `fetch` negotiates HTTP/2 with Anthropic and puts all chats on one connection, so a stall there freezes every chat. `ClaudeConnections` keeps them on HTTP/1.1 with Node's built-in dispatcher; do not add the `undici` package for this. A free connection stays open for 5 min after its last request, while Node's default is a few seconds. If the network silently drops it while idle, the next request can hang or end with `fetch failed`.
- **Request compression.** `ClaudeRequestGzip` compresses bodies from 4096 characters, as Claude Code 2.1.322 does. If a compressed body is rejected because of its encoding, it is resent uncompressed and compression pauses for 30 s, then 2, 10 and 30 min on repeated rejections (`Claude request gzip rejected` in the log). After a pause one request tries gzip again; success resets the pauses. If the uncompressed resend is rejected the same way, gzip is not the cause and there is no pause.
- **Login.** The user pastes `CODE#STATE` by hand: Anthropic does not accept a localhost `redirect_uri` for claude.ai OAuth.
- **Tool names.** Anthropic validates tool names server-side for OAuth. `src/proxy/tool-mapper.ts` maps Cursor names to Claude Code names, and responses are mapped back. A tool missing from both lists there is dropped and logged as `Dropped tools`, so a new Cursor tool has to be added.
- **System prompt.** Keep it to the identity line and leave tool shape to `input_schema`. Claude Code's own tool descriptions conflict with Cursor's schemas and cause `invalid arguments` on large plans. Do not send empty text blocks: the API rejects them.
- **Tool arguments.** Claude sometimes quotes booleans, numbers and JSON. `src/tools/argument-coercer.ts` converts them to the schema type; schemas are keyed by Cursor's original tool name.

## Streaming

- Cursor aborts a completion after about 125 s without a chunk. Codex and MiniMax streams send an empty chunk after 15 s of silence through `SseKeepalive`; call `touch()` on every chunk sent. The Claude chat stream sends keepalives from its own timer in `OpenAIStreamHandler`.
- An upstream that sends no bytes for `UPSTREAM_IDLE_TIMEOUT_MS` (180 s) is cut through `readWithin` in Claude and ChatGPT chat, `/v1/messages` and `/v1/responses`. MiniMax streams have no such limit.
- Node's `fetch` has its own 300 s limits on waiting for headers and on silence in the body. Both reject with a `TypeError`, which `AccountFallback` treats as a network failure, so keep our timeouts below 300 s.
- Codex and MiniMax tool calls are withheld until the upstream finishes successfully, so Cursor never runs a half-received call. An interrupted stream ends with `finish_reason: length`.

## ChatGPT Codex

`/responses` streams tool calls in two formats, and both must become OpenAI `tool_calls`: `function_call` with `response.function_call_arguments.*`, and `custom_tool_call` with `response.custom_tool_call_input.*`.

**Codex CLI as the client.** `/v1/responses` sends the body to the ChatGPT account pool as it came: `model_mappings` and the extra instruction do not apply, so the model must be an upstream name. Only the headers matched by `FORWARDED` in `src/routes/responses.ts` are sent, with the account's token and workspace id added; the client key must never go upstream. The one change to the body: after an account switch ChatGPT can refuse reasoning encrypted for the previous account, so `EncryptedReasoning` drops those items and the request is repeated once. Compaction items are kept, because they hold the only copy of the compacted history. Codex must be set up as a custom `model_providers` entry, as in the README: by its source code, it compresses request bodies with zstd only for the built-in OpenAI provider with a ChatGPT login, and the API does not decode zstd.

## MiniMax

Reasoning arrives inside `<think>` tags that can be split across chunks. `src/streaming/minimax-stream-handler.ts` carries the partial tag in `pendingTag`.
