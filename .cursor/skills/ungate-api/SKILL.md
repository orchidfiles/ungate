---
name: ungate-api
description: Rules and provider quirks for the Ungate proxy server in apps/api. Use before reading, changing, debugging or testing code in apps/api - Fastify routes, admin route guard, model routing, SQLite and Drizzle migrations, Claude OAuth, tool name mapping, ChatGPT Codex and MiniMax streaming.
---

# apps/api — proxy server

Fastify v5, spawned by the extension as a child Node.js process. Bundled with `tsup` (CJS): production entry is `bundle/main.cjs`, dev entry is `dist/main.js`.

## Server

- The extension finds the port by matching `localhost:(\d+)` in stdout. Keep the `[ungate] listening on localhost:<port>` line in `src/server.ts`, and keep it outside quiet mode.
- Admin routes (`/auth/*`, `/analytics*`, `/settings*`) must stay unreachable through the tunnel. Register new ones inside the `LocalRequestGuard` scope in `src/routes/api-routes.ts`.

## Tests

`pnpm run test:unit` / `pnpm run test:integration`. The `src/...` alias exists only in the vitest configs, so a single file needs one: `pnpm exec vitest run --config tests/unit/vitest.config.ts <file> [-t <name>]`. `pnpm run test:unit -- <file>` ignores the filter and runs the whole suite.

## Model routing

- `model_mappings` is the source of truth: each model ID maps to one provider. There is no global provider setting.
- Branch order in `src/routes/openai.ts` matters: MiniMax (mapping or name prefix) → mapped OpenAI → Claude as the default.
- Cursor strips a trailing reasoning tier from the model ID and sends the effort separately, so `gpt-5.6-sol-fast-medium` arrives as `gpt-5.6-sol-fast`. `ModelMappings.resolveForChatCompletion` restores it. The dropped-suffix match must stay ahead of the upstream match, otherwise rows that differ only by service tier collapse into one.

## Database

- SQLite through Drizzle and better-sqlite3. `~/.ungate/data.db` is the default, `~/.ungate/data-dev.db` is used in dev through `DB_PATH`. Check which one the running process uses before debugging auth or analytics.
- Generate migrations with `pnpm drizzle-kit generate --name <index>`; files are named `_0000.sql`, `_0001.sql`, …
- Default models are seeded only by migrations, with `INSERT OR IGNORE`. There are no runtime defaults in code.

## Claude

- **Request fingerprint.** Anthropic OAuth requires requests that look like Claude Code: `?beta=true`, the `claude-cli/<version> (external, claude-vscode)` User-Agent, `x-stainless-*` headers and the `anthropic-beta` list. The captured packet is in `src/proxy/claude-code-packet.ts`, headers are built in `RequestBuilder.getClaudeOAuthHeaders()`.
- **Login.** The user pastes `CODE#STATE` by hand: Anthropic does not accept a localhost `redirect_uri` for claude.ai OAuth.
- **Tool names.** Anthropic validates tool names server-side for OAuth. `src/proxy/tool-mapper.ts` maps Cursor names to Claude Code names, and responses are mapped back. A tool missing from both lists there is dropped and logged as `Dropped tools`, so a new Cursor tool has to be added.
- **System prompt.** Keep it to the identity line and leave tool shape to `input_schema`. Claude Code's own tool descriptions conflict with Cursor's schemas and cause `invalid arguments` on large plans. Do not send empty text blocks: the API rejects them.
- **Tool arguments.** Claude sometimes quotes booleans, numbers and JSON. `src/tools/argument-coercer.ts` converts them to the schema type; schemas are keyed by Cursor's original tool name.

## Streaming

- Cursor aborts a completion after about 125 s without a chunk. Codex and MiniMax streams send an empty chunk after 15 s of silence through `SseKeepalive`; call `touch()` on every chunk sent. The Claude stream has its own timer because it also enforces an upstream idle timeout.
- Codex and MiniMax tool calls are withheld until the upstream finishes successfully, so Cursor never runs a half-received call. An interrupted stream ends with `finish_reason: length`.

## ChatGPT Codex

`/responses` streams tool calls in two formats, and both must become OpenAI `tool_calls`: `function_call` with `response.function_call_arguments.*`, and `custom_tool_call` with `response.custom_tool_call_input.*`.

## MiniMax

Reasoning arrives inside `<think>` tags that can be split across chunks. `src/streaming/minimax-stream-handler.ts` carries the partial tag in `pendingTag`.
