import { createServer, type IncomingMessage, type Server } from 'node:http';
import {
	constants,
	createSecureServer,
	type ClientHttp2Session,
	type ClientHttp2Stream,
	type Http2SecureServer,
	type Http2ServerRequest,
	type Http2ServerResponse,
	type IncomingHttpHeaders,
	type OutgoingHttpHeaders
} from 'node:http2';
import { connect as connectTcp, type Socket } from 'node:net';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';

import { AgentRequestRewriter } from './agent-request-rewriter';
import { AgentResponseObserver } from './agent-response-observer';
import { BidiAppendRewriter } from './bidi-append-rewriter';
import { ProxyLog } from './proxy-log';

import type { ServerCertificate } from './certificate-authority';
import type { UngateEndpoint } from './ungate-endpoint';
import type { Duplex } from 'node:stream';

/** Throws when the response cannot be patched; the original response is forwarded then. */
export interface ResponsePatcher {
	patch(response: Buffer): Buffer;
}

export interface InterceptingProxyOptions {
	hosts: string[];
	connectUpstream(host: string): ClientHttp2Session;
	/** Keyed by request path. */
	responsePatchers: ReadonlyMap<string, ResponsePatcher>;
	/** Agent stream over HTTP/2. */
	agentPath: string;
	/** Agent messages sent one by one when HTTP/2 is off. */
	appendPath: string;
	/** Receives the agent requests of Cursor's built-in Claude models. */
	endpoint: UngateEndpoint;
	certificate: ServerCertificate;
}

/** `_parent` is internal to Node: the only link from a TLS socket to the client socket under it. */
interface TlsSocketWithParent {
	_parent?: Socket;
}

const connectionHeaders = new Set([
	'connection',
	'host',
	'http2-settings',
	'keep-alive',
	'proxy-connection',
	'transfer-encoding',
	'upgrade'
]);

/**
 * HTTP CONNECT proxy. Decrypts only `options.hosts`; every other host is a raw TCP tunnel.
 * On the decrypted hosts it modifies responses listed in `options.responsePatchers` and requests to
 * `options.agentPath` (AgentRequestRewriter) and `options.appendPath` (BidiAppendRewriter); everything else is
 * streamed through.
 */
export class InterceptingProxy {
	private readonly server: Server;
	private readonly secureServer: Http2SecureServer;
	private readonly upstreams = new Map<string, ClientHttp2Session>();
	private readonly seenAgentPaths = new Set<string>();
	/** Size of the CONNECT request per client socket; anything read beyond it belongs to TLS. */
	private readonly bytesReadBeforeTls = new WeakMap<Socket, number>();

	constructor(private readonly options: InterceptingProxyOptions) {
		this.secureServer = createSecureServer({ ...options.certificate, allowHTTP1: true });
		this.secureServer.on('request', (request, response) => this.forward(request, response));
		this.secureServer.on('tlsClientError', (error: NodeJS.ErrnoException, socket: TlsSocketWithParent) =>
			this.logTlsError(error, socket)
		);
		this.secureServer.on('sessionError', (error) => ProxyLog.error(`[proxy] client session error: ${error.message}`));

		this.server = createServer((_request, response) => response.writeHead(501).end());
		this.server.on('connect', (request: IncomingMessage, socket: Duplex, head: Buffer) => this.accept(request, socket, head));
	}

	public async listen(port: number): Promise<void> {
		await new Promise<void>((resolve, reject) => {
			this.server.once('error', reject);
			this.server.listen(port, '127.0.0.1', resolve);
		});
	}

	/**
	 * A client that leaves without sending a byte only dropped a connection it no longer needs. One that leaves
	 * during the handshake may have rejected the certificate; Node reports both as the same ECONNRESET.
	 */
	private logTlsError(error: NodeJS.ErrnoException, tlsSocket: TlsSocketWithParent): void {
		if (error.code !== 'ECONNRESET') {
			ProxyLog.error(`[proxy] client TLS error: ${error.message}`);

			return;
		}

		const socket = tlsSocket._parent;

		if (socket && socket.bytesRead === this.bytesReadBeforeTls.get(socket)) {
			ProxyLog.info('[proxy] client closed the connection before TLS was established');

			return;
		}

		ProxyLog.error('[proxy] client closed the connection during the TLS handshake, it may not trust the certificate');
	}

	private accept(request: IncomingMessage, socket: Duplex, head: Buffer): void {
		const target = new URL(`tcp://${request.url}`);
		const host = target.hostname.replace(/^\[|\]$/g, '');
		const port = Number(target.port || 443);

		socket.on('error', () => socket.destroy());

		if (this.options.hosts.includes(host) && port === 443) {
			// Sockets of an HTTP server stay half-open, so a client that left before TLS would be noticed only
			// by the 120 s handshake timeout.
			socket.allowHalfOpen = false;
			const clientSocket = socket as Socket;
			this.bytesReadBeforeTls.set(clientSocket, clientSocket.bytesRead - head.length);
			socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');

			if (head.length > 0) {
				socket.unshift(head);
			}

			this.secureServer.emit('connection', socket);

			return;
		}

		const remote = connectTcp(port, host, () => {
			socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
			remote.write(head);
			remote.pipe(socket);
			socket.pipe(remote);
		});

		remote.on('error', () => socket.destroy());
		remote.on('close', () => socket.destroy());
		socket.on('close', () => remote.destroy());
	}

	private forward(request: Http2ServerRequest, response: Http2ServerResponse): void {
		const host = this.getHost(request);

		if (host === undefined) {
			response.writeHead(421);
			response.end();

			return;
		}

		const path = request.url.split('?')[0];
		this.logAgentPath(host, path);

		if (path === this.options.appendPath) {
			void this.forwardAppend(request, response, host).catch((error: Error) => this.fail(request, response, error));

			return;
		}

		const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
		const headers = this.getRequestHeaders(request, host, this.options.responsePatchers.has(path));
		const stream = this.openStream(request, response, headers, !hasBody);

		if (hasBody) {
			if (path === this.options.agentPath) {
				const rewriter = new AgentRequestRewriter(this.options.endpoint);

				rewriter.on('error', (error) => {
					stream.close(constants.NGHTTP2_CANCEL);
					this.fail(request, response, error);
				});
				request.pipe(rewriter).pipe(stream);
			} else {
				request.pipe(stream);
			}
		}
	}

	/** Opens the upstream request only after the rewrite, so nothing is sent when it fails. */
	private async forwardAppend(request: Http2ServerRequest, response: Http2ServerResponse, host: string): Promise<void> {
		const chunks: Buffer[] = [];

		for await (const chunk of request) {
			chunks.push(chunk as Buffer);
		}

		const rewriter = new BidiAppendRewriter(this.options.endpoint);
		const body = await rewriter.rewrite(Buffer.concat(chunks), request.headers['content-encoding']);
		const headers = this.getRequestHeaders(request, host, false);
		headers['content-length'] = body.length;
		this.openStream(request, response, headers, false).end(body);
	}

	private openStream(
		request: Http2ServerRequest,
		response: Http2ServerResponse,
		requestHeaders: OutgoingHttpHeaders,
		endStream: boolean
	): ClientHttp2Stream {
		const path = request.url.split('?')[0];
		const patcher = this.options.responsePatchers.get(path);
		const stream = this.getUpstream(String(requestHeaders[':authority'])).request(requestHeaders, { endStream });

		stream.on('error', (error) => this.fail(request, response, error));
		stream.on('response', (headers) => {
			if (patcher) {
				void this.respondPatched(path, patcher, stream, headers, response).catch((error: Error) =>
					this.fail(request, response, error)
				);
			} else {
				if (path === this.options.agentPath) {
					const observer = new AgentResponseObserver('[agent]');
					stream.on('data', (chunk: Buffer) => observer.push(chunk));
				}

				this.respond(stream, headers, response);
			}
		});
		response.on('close', () => {
			if (!stream.closed) {
				stream.close(constants.NGHTTP2_CANCEL);
			}
		});
		request.on('error', () => stream.close(constants.NGHTTP2_CANCEL));

		return stream;
	}

	private getHost(request: Http2ServerRequest): string | undefined {
		const authority = request.headers[':authority'] ?? request.headers.host;
		const name = authority?.replace(/:443$/, '');

		return this.options.hosts.find((host) => host === name);
	}

	/**
	 * Shows which transport Cursor uses: Run over HTTP/2, or RunSSE / BidiAppend as the fallback.
	 * InferenceService means Cursor runs the agent locally, where requests carry no credentials to replace.
	 */
	private logAgentPath(host: string, path: string): void {
		const isAgentPath = /^\/(agent\.v1\.|aiserver\.v1\.(BidiService|InferenceService)\/)/.test(path);
		const key = `${host}${path}`;

		if (isAgentPath && !this.seenAgentPaths.has(key)) {
			this.seenAgentPaths.add(key);
			ProxyLog.info(`[agent] first request to ${key}`);
		}
	}

	private respond(stream: ClientHttp2Stream, headers: IncomingHttpHeaders, response: Http2ServerResponse): void {
		stream.on('trailers', (trailers: IncomingHttpHeaders) => response.addTrailers(this.getResponseHeaders(trailers)));
		response.writeHead(this.getStatus(headers), this.getResponseHeaders(headers));
		stream.pipe(response);
	}

	private async respondPatched(
		path: string,
		patcher: ResponsePatcher,
		stream: ClientHttp2Stream,
		headers: IncomingHttpHeaders,
		response: Http2ServerResponse
	): Promise<void> {
		const chunks: Buffer[] = [];

		for await (const chunk of stream) {
			chunks.push(chunk as Buffer);
		}

		const status = this.getStatus(headers);
		const responseHeaders = this.getResponseHeaders(headers);
		let body: Buffer = Buffer.concat(chunks);

		if (status === 200) {
			try {
				const patched = patcher.patch(this.decompress(body, headers['content-encoding']));
				ProxyLog.info(`[proxy] ${path} patched: ${body.length} -> ${patched.length} bytes`);
				body = patched;
				delete responseHeaders['content-encoding'];
			} catch (error) {
				ProxyLog.error(`[proxy] ${path} left unchanged (${headers['content-type']}): ${String(error)}`);
			}
		} else {
			ProxyLog.info(`[proxy] ${path} returned ${status}`);
		}

		responseHeaders['content-length'] = body.length;
		response.writeHead(status, responseHeaders);
		response.end(body);
	}

	private decompress(body: Buffer, encoding: string | undefined): Buffer {
		if (encoding === 'gzip') {
			return gunzipSync(body);
		}

		if (encoding === 'br') {
			return brotliDecompressSync(body);
		}

		return body;
	}

	private getUpstream(host: string): ClientHttp2Session {
		const current = this.upstreams.get(host);

		if (current !== undefined && !current.closed && !current.destroyed) {
			return current;
		}

		const session = this.options.connectUpstream(host);
		session.on('error', (error: Error) => ProxyLog.error(`[proxy] upstream error (${host}): ${error.message}`));
		session.on('goaway', () => {
			if (this.upstreams.get(host) === session) {
				this.upstreams.delete(host);
			}
		});
		this.upstreams.set(host, session);

		return session;
	}

	private getRequestHeaders(request: Http2ServerRequest, host: string, isResponsePatched: boolean): OutgoingHttpHeaders {
		const headers: OutgoingHttpHeaders = {
			':method': request.method,
			':path': request.url,
			':scheme': 'https',
			':authority': host
		};

		for (const [name, value] of Object.entries(request.headers)) {
			const isTeOtherThanTrailers = name === 'te' && value !== 'trailers';

			if (!name.startsWith(':') && !connectionHeaders.has(name) && !isTeOtherThanTrailers) {
				headers[name] = value;
			}
		}

		if (isResponsePatched) {
			delete headers['accept-encoding'];
		}

		return headers;
	}

	private getResponseHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
		const result: OutgoingHttpHeaders = {};

		for (const [name, value] of Object.entries(headers)) {
			if (!name.startsWith(':') && !connectionHeaders.has(name)) {
				result[name] = value;
			}
		}

		return result;
	}

	private getStatus(headers: IncomingHttpHeaders): number {
		return Number(headers[':status'] ?? 502);
	}

	private fail(request: Http2ServerRequest, response: Http2ServerResponse, error: Error): void {
		ProxyLog.error(`[proxy] ${request.url.split('?')[0]}: ${error.message}`);

		if (response.headersSent) {
			request.destroy();

			return;
		}

		response.writeHead(502);
		response.end();
	}
}
