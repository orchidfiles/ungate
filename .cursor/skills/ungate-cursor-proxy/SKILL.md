---
name: ungate-cursor-proxy
description: Rules and pitfalls for the local proxy between Cursor and its server in apps/cursor-proxy. Use before reading, changing, debugging or testing code in apps/cursor-proxy - CONNECT and TLS handling, the local certificate, rewriting built-in Claude models to ungate2 names, requests without a Claude account, proxy logs.
---

# apps/cursor-proxy — proxy between Cursor and its server

A detached Node.js process on `127.0.0.1:4790`. It decrypts only the hosts listed in `src/cursor-proxy-app.ts`; every other host is a raw TCP tunnel. `CursorProxyManager` in `apps/extension` starts it, and `CursorProxySetting` there points Cursor's `http.proxy` at it, on macOS only.

## Lifecycle

- The process outlives an extension host crash and an API restart. It exits by itself after about 20 s without a live window in `runtime-state.json`.
- The extension replaces a proxy left by another build: the script's modification time is part of the process marker. A new build takes effect only after the extension is reinstalled.
- Changing the host list creates a new CA, and the user has to trust it again.

## TLS

- Sockets from the `connect` event of an HTTP server are half-open. Without `allowHalfOpen = false`, a client that closes the connection before TLS is noticed only by Node's 120 s handshake timeout.
- `tlsClientError` reports `ECONNRESET` both when the client left before TLS and when it rejected the certificate (TLS 1.3). `InterceptingProxy.logTlsError` tells them apart by the bytes read after CONNECT, counting those that arrive in `head`. Only the first case is harmless.
- The TLS socket leads to the client socket only through `_parent`, which is internal to Node. It exists in Node 20, 22, 24 and 26.

## Claude requests

- Cursor sends agent messages over `AgentService/Run` (HTTP/2) or, with HTTP/2 off, over `BidiService/BidiAppend`. Both go through `AgentMessageRewriter`, so change the rules there.
- A built-in `claude-<name>` becomes `ungate2-<name>-<effort>`, because Cursor's server drops the effort. The API resolves the `ungate2-` prefix in `src/database/model-mappings.ts` without its model table; change both sides together.
- With no Claude account saved in Ungate the message goes to Cursor unchanged and is billed to the Cursor plan. An account that is cooling down or needs a new login still counts as saved: its requests must fail in Ungate, not move to the Cursor plan.
- When the API or the tunnel is unavailable, fail the request. Never forward it as a fallback, for the same billing reason.

## Logs

The proxy writes one JSON object per line to stdout, and the extension shows it as the `proxy` log source. Never log chat text, tokens or API keys.

## Tests

Run one file with `pnpm exec vitest run <file>`. `tests/unit/intercepting-proxy.test.ts` opens real CONNECT and TLS connections against a local HTTP/2 server; its requests must never reach the real hosts.
