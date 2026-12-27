import { EventEmitter } from 'node:events';
import * as http2 from 'node:http2';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConnectFrameDecoder } from '../../src/cursor/connect-frame-decoder';
import { ConnectTransport } from '../../src/cursor/connect-transport';
import { CursorBridge, type BridgeChild } from '../../src/cursor/cursor-bridge';
import { CursorSession } from '../../src/cursor/cursor-session';
import { RequestPacer } from '../../src/cursor/request-pacer';

import type { AddressInfo } from 'node:net';

type JsonRecord = Record<string, unknown>;

interface Run {
	authorization: string | undefined;
	received: JsonRecord[];
	respond: (status?: number) => void;
	send: (message: unknown) => void;
	end: () => void;
	/** Resolves with the first client message that has `key`. */
	next: (key: string) => Promise<JsonRecord>;
}

const request = {
	modelId: 'composer-2',
	messages: [{ role: 'INFERENCE_MESSAGE_ROLE_USER' as const, text: 'hi' }],
	tools: []
};
const RATE_LIMITED = { invocationEnd: { error: { code: 8, message: 'rate limit' } } };
const text = (value: string) => ({ invocationResponse: { response: { textPart: { text: value } } } });

let server: http2.Http2Server;
let sessions: http2.ServerHttp2Session[];
let runs: Run[];
let script: (run: Run, index: number) => Promise<void> | void;
let token: string;
let refresh: ReturnType<typeof vi.fn>;

function accept(stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders): void {
	const decoder = new ConnectFrameDecoder();
	const received: JsonRecord[] = [];
	const run: Run = {
		authorization: headers.authorization,
		received,
		respond: (status = 200) => stream.respond({ ':status': status, 'content-type': 'application/connect+json' }),
		send: (message) => void stream.write(ConnectTransport.encodeEnvelope(message)),
		end: () => void stream.end(),
		next: (key) => vi.waitFor(() => received.find((message) => key in message) ?? Promise.reject(new Error(`no ${key}`)))
	};
	stream.on('error', () => undefined);
	stream.on('data', (chunk: Buffer) => {
		for (const frame of decoder.push(chunk)) received.push(frame.message as JsonRecord);
	});
	runs.push(run);
	void script(run, runs.length - 1);
}

/** Answers the handshake the way Cursor does and returns once the model is invoked. */
async function handshake(run: Run): Promise<void> {
	run.respond();
	await run.next('runRequest');
	run.send({ runReady: { resolvedModel: { modelId: 'composer-2-resolved' }, configFingerprint: 'fp' } });
	await run.next('invokeModel');
}

function start() {
	const events: JsonRecord[] = [];
	const child = Object.assign(new EventEmitter(), {
		connected: true,
		send: (message: unknown) => events.push(message as JsonRecord) > 0
	}) as unknown as BridgeChild;
	const session = new CursorSession({
		getCursorAuthToken: () => token,
		getAllRequestHeadersExceptAccessToken: () => undefined,
		triggerRefreshCursorAuthToken: refresh,
		membershipType: () => 'ultra'
	});
	const { port } = server.address() as AddressInfo;
	const bridge = new CursorBridge({
		session,
		isEnabled: () => true,
		isBillingGuardOn: () => false,
		connect: () => http2.connect(`http://127.0.0.1:${port}`),
		pacer: new RequestPacer({ maxConcurrent: 1, minIntervalMs: 0, maxWaitMs: 1_000 }),
		retryDelaysMs: [5, 5]
	});
	bridge.attach(child);
	bridge.handle({ channel: 'ungate.cursor-bridge', kind: 'invoke', id: 'r1', request });

	const ended = () => vi.waitFor(() => expect(events.at(-1)).toMatchObject({ kind: 'end' }), { timeout: 3_000 });
	const kinds = () => events.map((event) => event.kind);

	return { bridge, events, ended, kinds };
}

beforeEach(async () => {
	sessions = [];
	runs = [];
	token = 'token-1';
	refresh = vi.fn(() => {
		token = 'token-2';
	});
	server = http2.createServer();
	server.on('session', (session) => sessions.push(session));
	server.on('stream', accept);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	// Retry delays run on the fake clock, which every poll of vi.waitFor advances; the sockets stay real.
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});

afterEach(async () => {
	vi.useRealTimers();
	for (const session of sessions) session.destroy();
	await new Promise((resolve) => server.close(resolve));
});

describe('Cursor inference with the billing guard off', () => {
	it('invokes the model after the handshake and finishes the run', async () => {
		script = async (run) => {
			await handshake(run);
			run.send(text('hello'));
			run.send({ invocationResponse: { response: { extendedUsage: { inputTokens: 3, outputTokens: 1 } } } });
			run.send({ invocationEnd: {} });
		};
		const { events, ended } = start();
		await ended();

		expect(events).toMatchObject([
			{ kind: 'ready', resolvedModel: 'composer-2-resolved' },
			{ kind: 'text', text: 'hello' },
			{ kind: 'usage', usage: { inputTokens: 3, outputTokens: 1 } },
			{ kind: 'end', error: null }
		]);
		expect(runs).toHaveLength(1);
		expect(runs[0].authorization).toBe('Bearer token-1');
		const invoked = await runs[0].next('invokeModel');
		const finished = await runs[0].next('finishRun');
		expect(invoked).toMatchObject({
			invokeModel: { configFingerprint: 'fp', request: { messages: request.messages } }
		});
		expect(finished).toEqual({ finishRun: { aborted: false, turnCompleted: true } });
	});

	it('refreshes the session once after a 401 and repeats the run with the new token', async () => {
		script = async (run, index) => {
			if (index === 0) {
				run.respond(401);
				run.end();

				return;
			}
			await handshake(run);
			run.send(text('ok'));
			run.send({ invocationEnd: {} });
		};
		const { ended, kinds } = start();
		await ended();

		expect(kinds()).toEqual(['ready', 'text', 'end']);
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(runs.map((run) => run.authorization)).toEqual(['Bearer token-1', 'Bearer token-2']);
	});

	it('reports auth when the refreshed session is rejected too', async () => {
		script = (run) => {
			run.respond(401);
			run.end();
		};
		const { events, ended } = start();
		await ended();

		expect(events).toMatchObject([{ kind: 'end', error: { kind: 'auth' } }]);
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(runs).toHaveLength(2);
	});

	it('retries a rate limit before output and sends one ready', async () => {
		script = async (run, index) => {
			await handshake(run);
			if (index === 0) {
				run.send(RATE_LIMITED);

				return;
			}
			run.send(text('ok'));
			run.send({ invocationEnd: {} });
		};
		const { events, ended, kinds } = start();
		await ended();

		expect(kinds()).toEqual(['ready', 'text', 'end']);
		expect(events.at(-1)).toMatchObject({ error: null });
		expect(runs).toHaveLength(2);
	});

	it('reports the rate limit once every retry is used', async () => {
		script = async (run) => {
			await handshake(run);
			run.send(RATE_LIMITED);
		};
		const { events, ended, kinds } = start();
		await ended();

		expect(kinds()).toEqual(['ready', 'end']);
		expect(events.at(-1)).toMatchObject({ error: { kind: 'rate_limit' } });
		expect(runs).toHaveLength(3);
	});

	it.each([
		['rate_limit', RATE_LIMITED],
		['auth', { invocationEnd: { error: { code: 16, message: 'unauthenticated' } } }]
	])('never repeats a run that failed with %s after output', async (kind, failure) => {
		script = async (run) => {
			await handshake(run);
			run.send(text('partial'));
			run.send(failure);
		};
		const { events, ended, kinds } = start();
		await ended();

		expect(kinds()).toEqual(['ready', 'text', 'end']);
		expect(events.at(-1)).toMatchObject({ error: { kind } });
		expect(refresh).not.toHaveBeenCalled();
		expect(runs).toHaveLength(1);
	});

	it('tells Cursor to cancel the invocation when the request is cancelled', async () => {
		script = async (run) => {
			await handshake(run);
			run.send(text('partial'));
		};
		const { bridge, events, ended } = start();
		await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ kind: 'text' }));
		bridge.handle({ channel: 'ungate.cursor-bridge', kind: 'cancel', id: 'r1' });
		await ended();

		expect(events.at(-1)).toMatchObject({ error: { kind: 'cancelled' } });
		const invoked = await runs[0].next('invokeModel');
		const cancelled = await runs[0].next('cancelInvocation');
		const finished = await runs[0].next('finishRun');
		const { invocationId } = invoked.invokeModel as { invocationId: string };
		expect(cancelled).toEqual({ cancelInvocation: { invocationId } });
		expect(finished).toEqual({ finishRun: { aborted: true, turnCompleted: false } });
		expect(runs).toHaveLength(1);
	});

	it('cancels the running invocation when the user turns the provider off', async () => {
		script = async (run) => {
			await handshake(run);
			run.send(text('partial'));
		};
		const { bridge, events, ended } = start();
		await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ kind: 'text' }));
		bridge.disconnectProvider();
		await ended();

		expect(events.at(-1)).toMatchObject({ error: { kind: 'cancelled' } });
		const invoked = await runs[0].next('invokeModel');
		const cancelled = await runs[0].next('cancelInvocation');
		const { invocationId } = invoked.invokeModel as { invocationId: string };
		expect(cancelled).toEqual({ cancelInvocation: { invocationId } });
	});

	it('reports a stream that closes before the invocation ends', async () => {
		script = async (run) => {
			await handshake(run);
			run.send(text('partial'));
			run.end();
		};
		const { events, ended } = start();
		await ended();

		expect(events.at(-1)).toMatchObject({ error: { kind: 'upstream' } });
		expect(runs).toHaveLength(1);
	});
});
