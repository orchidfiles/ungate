import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createSecureServer, type Http2SecureServer, type Http2ServerRequest, type Http2ServerResponse } from 'node:http2';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { config } from 'src/config';
import { OAuthAccounts } from 'src/database/oauth-accounts';
import { proxyRequest } from 'src/proxy/anthropic-client';

import type { AddressInfo, Socket } from 'node:net';

const parallelRequests = 3;
const originalApiUrl = config.anthropic.apiUrl;
const text = 'long chat '.repeat(1000);
const body = { model: 'claude-sonnet', messages: [{ role: 'user', content: text }], max_tokens: 10 } as never;

describe('Claude connections', () => {
	let directory: string;
	let server: Http2SecureServer;
	const sockets = new Set<Socket>();
	const versions = new Set<string>();
	const bodies: string[] = [];
	let waiting: Http2ServerResponse[] = [];
	let isHolding = false;

	const answer = (response: Http2ServerResponse) => {
		response.setHeader('content-type', 'application/json');
		response.end('{"usage":{"input_tokens":1}}');
	};

	/** While holding, answers only once all parallel requests have arrived, so none can reuse a free connection. */
	const handle = (request: Http2ServerRequest, response: Http2ServerResponse) => {
		const chunks: Buffer[] = [];
		versions.add(request.httpVersion);
		request.on('data', (chunk: Buffer) => chunks.push(chunk));
		request.on('end', () => {
			bodies.push(gunzipSync(Buffer.concat(chunks)).toString('utf8'));

			if (!isHolding) {
				answer(response);

				return;
			}

			waiting.push(response);

			if (waiting.length === parallelRequests) {
				waiting.forEach(answer);
				waiting = [];
			}
		});
	};

	beforeEach(async () => {
		directory = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-connections-'));
		const key = path.join(directory, 'key.pem');
		const cert = path.join(directory, 'cert.pem');
		execFileSync(
			'openssl',
			['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost'],
			{ stdio: 'pipe' }
		);
		vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
		server = createSecureServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert), allowHTTP1: true }, handle);
		server.on('secureConnection', (socket: Socket) => sockets.add(socket));
		await new Promise<void>((resolve) => {
			server.listen(0, '127.0.0.1', resolve);
		});
		const { port } = server.address() as AddressInfo;
		Object.assign(config.anthropic, { apiUrl: `https://127.0.0.1:${port}` });
		OAuthAccounts.saveLogin(
			'claude',
			{ accessToken: 'token-a', refreshToken: 'refresh-a', expiresAt: Date.now() + 3_600_000 },
			{ providerUserId: 'a', providerAccountId: null, email: 'a@example.com' },
			OAuthAccounts.list('claude')
		);
	});

	afterEach(async () => {
		Object.assign(config.anthropic, { apiUrl: originalApiUrl });
		vi.unstubAllEnvs();
		sockets.forEach((socket) => socket.destroy());
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
		});
		fs.rmSync(directory, { recursive: true, force: true });
	});

	it('sends parallel requests over separate connections even when the server supports HTTP/2', async () => {
		const first = await proxyRequest('/v1/messages', body);
		isHolding = true;
		const parallel = await Promise.all(Array.from({ length: parallelRequests }, () => proxyRequest('/v1/messages', body)));

		expect([first, ...parallel].map(({ response }) => response.status)).toEqual([200, 200, 200, 200]);
		expect([...versions]).toEqual(['1.1']);
		expect(sockets.size).toBe(parallelRequests);
		expect(bodies).toHaveLength(parallelRequests + 1);
		expect(bodies.every((sent) => sent.includes(text))).toBe(true);
	});
});
