import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { connect as connectHttp2, createServer as createHttp2Server, type Http2Server } from 'node:http2';
import { request as httpsRequest } from 'node:https';
import { connect as connectTcp, createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as connectTls } from 'node:tls';
import { gunzipSync, gzipSync } from 'node:zlib';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { CertificateAuthority } from 'src/certificate-authority';
import { InterceptingProxy } from 'src/intercepting-proxy';
import { ProtobufWire } from 'src/protobuf-wire';

import type { UngateEndpoint } from 'src/ungate-endpoint';

interface ReceivedRequest {
	path: string;
	body: Buffer;
}

const host = 'api2.cursor.sh';
const appendPath = '/aiserver.v1.BidiService/BidiAppend';
const patchedPath = '/test.Service/Patched';
const requestId = ProtobufWire.encodeBytes(2, ProtobufWire.encodeString(1, 'request'));

describe('InterceptingProxy', () => {
	const getCredentials = vi.fn<UngateEndpoint['getCredentials']>();
	const hasClaudeAccount = vi.fn<UngateEndpoint['hasClaudeAccount']>();
	const patch = vi.fn<(response: Buffer) => Buffer>();
	const write = vi.fn<(line: string | Uint8Array) => boolean>(() => true);
	let responseBody = '';
	let directory = '';
	let proxyPort = 0;
	let upstreamServer: Http2Server;
	let received: ReceivedRequest[] = [];

	const createMessage = (model: string, credentials?: [string, string]): Buffer => {
		const effort = Buffer.concat([ProtobufWire.encodeString(1, 'reasoning_effort'), ProtobufWire.encodeString(2, 'high')]);
		const fields = [ProtobufWire.encodeString(1, model), ProtobufWire.encodeBytes(3, effort)];

		if (credentials) {
			const [key, url] = credentials;
			const payload = Buffer.concat([ProtobufWire.encodeString(1, key), ProtobufWire.encodeString(2, url)]);
			fields.push(ProtobufWire.encodeBytes(4, payload));
		}

		const run = [ProtobufWire.encodeString(5, 'conversation'), ProtobufWire.encodeBytes(9, Buffer.concat(fields))];

		return ProtobufWire.encodeBytes(1, Buffer.concat(run));
	};

	const createBinaryAppend = (message: Buffer): Buffer => Buffer.concat([requestId, ProtobufWire.encodeBytes(4, message)]);

	const createHexAppend = (message: Buffer): Buffer =>
		Buffer.concat([ProtobufWire.encodeString(1, message.toString('hex')), requestId]);

	const getFreePort = (): Promise<number> =>
		new Promise((resolve) => {
			const server = createTcpServer().listen(0, '127.0.0.1', () => {
				const { port } = server.address() as AddressInfo;
				server.close(() => resolve(port));
			});
		});

	const openTunnel = (): Promise<Socket> =>
		new Promise((resolve, reject) => {
			const request = httpRequest({ host: '127.0.0.1', port: proxyPort, method: 'CONNECT', path: `${host}:443` });
			request.once('connect', (_response, socket) => resolve(socket));
			request.once('error', reject);
			request.end();
		});

	/** Sends the request over HTTP/1.1, the transport on which Cursor uses BidiAppend. */
	const post = async (body: Buffer, headers: Record<string, string> = {}, path = appendPath): Promise<number> => {
		const socket = await openTunnel();
		const secure = connectTls({ socket, servername: host, ca: readFileSync(join(directory, 'ca.pem')) });

		return await new Promise((resolve, reject) => {
			const request = httpsRequest(
				{
					// Never the real host: if `createConnection` were ignored, the request would leave this machine.
					host: '127.0.0.1',
					port: 1,
					path,
					method: 'POST',
					createConnection: () => secure,
					headers: { host, 'content-type': 'application/proto', 'content-length': body.length, ...headers }
				},
				(response) => {
					responseBody = '';
					response.on('data', (chunk: Buffer) => (responseBody += chunk.toString('utf8')));
					response.once('end', () => {
						secure.destroy();
						resolve(response.statusCode ?? 0);
					});
				}
			);
			request.once('error', reject);
			request.end(body);
		});
	};

	beforeAll(async () => {
		directory = mkdtempSync(join(tmpdir(), 'intercepting-proxy-test-'));
		upstreamServer = createHttp2Server((request, response) => {
			const chunks: Buffer[] = [];
			request.on('data', (chunk: Buffer) => chunks.push(chunk));
			request.on('end', () => {
				received.push({ path: request.url, body: Buffer.concat(chunks) });
				response.end('ok');
			});
		});
		await new Promise<void>((resolve) => {
			upstreamServer.listen(0, '127.0.0.1', resolve);
		});
		const upstreamPort = (upstreamServer.address() as AddressInfo).port;
		proxyPort = await getFreePort();

		const proxy = new InterceptingProxy({
			hosts: [host],
			connectUpstream: () => connectHttp2(`http://127.0.0.1:${upstreamPort}`),
			responsePatchers: new Map([[patchedPath, { patch }]]),
			agentPath: '/agent.v1.AgentService/Run',
			appendPath,
			endpoint: { getCredentials, hasClaudeAccount } as unknown as UngateEndpoint,
			certificate: new CertificateAuthority(directory, [host]).getServerCertificate()
		});
		await proxy.listen(proxyPort);
	});

	afterAll(() => {
		vi.restoreAllMocks();
		upstreamServer.close();
		rmSync(directory, { recursive: true, force: true });
	});

	beforeEach(() => {
		received = [];
		write.mockClear();
		// The shared Vitest config resets mocks before every test, so a spy set once in `beforeAll` would be lost.
		vi.spyOn(process.stdout, 'write').mockImplementation((line) => write(line));
		getCredentials.mockReset();
		getCredentials.mockResolvedValue({ apiKey: 'key', baseUrl: 'https://tunnel.example/v1' });
		hasClaudeAccount.mockReset();
		hasClaudeAccount.mockResolvedValue(true);
	});

	it.each(['destroy', 'end'] as const)('notices at once that the client closed before TLS with %s', async (close) => {
		const socket = await openTunnel();
		socket[close]();

		await vi.waitFor(() => expect(write).toHaveBeenCalled());
		expect(write.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown)).toEqual([
			{ level: 'info', message: '[proxy] client closed the connection before TLS was established' }
		]);
	});

	it('logs an error when the client rejects the certificate', async () => {
		const socket = await openTunnel();
		const secure = connectTls({ socket, servername: host, minVersion: 'TLSv1.3' });
		secure.on('error', () => secure.destroy());

		await vi.waitFor(() => expect(write).toHaveBeenCalled());
		expect(write.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown)).toEqual([
			{
				level: 'error',
				message: '[proxy] client closed the connection during the TLS handshake, it may not trust the certificate'
			}
		]);
	});

	it('counts handshake bytes that arrive together with CONNECT', async () => {
		const socket = connectTcp(proxyPort, '127.0.0.1');
		const unfinishedHello = Buffer.from([22, 3, 1, 2, 0, 1]);
		socket.write(Buffer.concat([Buffer.from(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}\r\n\r\n`), unfinishedHello]));
		await new Promise((resolve) => socket.once('data', resolve));
		socket.destroy();

		await vi.waitFor(() => expect(write).toHaveBeenCalled());
		expect(JSON.parse(String(write.mock.calls[0][0]))).toMatchObject({ level: 'error' });
	});

	it('logs a failed TLS handshake as an error', async () => {
		const socket = await openTunnel();
		socket.on('error', () => socket.destroy());
		socket.write('not a TLS handshake');

		await vi.waitFor(() => expect(write).toHaveBeenCalled());
		socket.destroy();
		expect(JSON.parse(String(write.mock.calls[0][0]))).toMatchObject({
			level: 'error',
			message: expect.stringContaining('[proxy] client TLS error: ') as string
		});
	});

	it('patches the listed responses and forwards the original when patching fails', async () => {
		patch.mockImplementationOnce((response) => Buffer.from(`patched ${response.toString('utf8')}`));
		await post(Buffer.alloc(0), {}, patchedPath);
		expect(responseBody).toBe('patched ok');

		patch.mockImplementationOnce(() => {
			throw new Error('unexpected response');
		});
		await post(Buffer.alloc(0), {}, patchedPath);
		expect(responseBody).toBe('ok');
	});

	const rewritten = createMessage('ungate2-opus-5-6-high', ['key', 'https://tunnel.example/v1']);

	it('rewrites the model in data_binary', async () => {
		const status = await post(createBinaryAppend(createMessage('claude-opus-5-6')));

		expect(status).toBe(200);
		expect(received).toEqual([{ path: appendPath, body: createBinaryAppend(rewritten) }]);
	});

	it('rewrites the model in hex data', async () => {
		const status = await post(createHexAppend(createMessage('claude-opus-5-6')));

		expect(status).toBe(200);
		expect(received).toEqual([{ path: appendPath, body: createHexAppend(rewritten) }]);
	});

	it('keeps the compression of the request', async () => {
		const body = gzipSync(createBinaryAppend(createMessage('claude-opus-5-6')));
		const status = await post(body, { 'content-encoding': 'gzip' });

		expect(status).toBe(200);
		expect(gunzipSync(received[0].body)).toEqual(createBinaryAppend(rewritten));
	});

	it('forwards other models and unreadable data byte for byte', async () => {
		const bodies = [
			createBinaryAppend(createMessage('composer-2.5', ['own', 'https://own.example'])),
			createHexAppend(createMessage('composer-2.5')),
			createBinaryAppend(ProtobufWire.encodeString(1, 'not an agent message')),
			Buffer.from([9, 9, 9])
		];

		for (const body of bodies) {
			const status = await post(body);
			expect(status).toBe(200);
		}

		expect(received.map(({ body }) => body)).toEqual(bodies);
		expect(getCredentials).not.toHaveBeenCalled();
	});

	it('forwards a Claude model byte for byte when Ungate has no Claude account', async () => {
		hasClaudeAccount.mockResolvedValue(false);
		const body = gzipSync(createBinaryAppend(createMessage('claude-opus-5-6')));
		const status = await post(body, { 'content-encoding': 'gzip' });

		expect(status).toBe(200);
		expect(received).toEqual([{ path: appendPath, body }]);
		expect(getCredentials).not.toHaveBeenCalled();
	});

	it('returns an error and sends nothing when Ungate is unavailable', async () => {
		getCredentials.mockRejectedValue(new Error('the Ungate tunnel is not running'));
		const status = await post(createBinaryAppend(createMessage('claude-opus-5-6')));

		expect(status).toBe(502);
		expect(received).toEqual([]);
	});
});
