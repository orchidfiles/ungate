import { gunzipSync } from 'node:zlib';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ClaudeRequestGzip } from 'src/proxy/claude-request-gzip';
import { logger } from 'src/utils/logger';

interface SentRequest {
	body: string | Uint8Array;
	headers: Record<string, string>;
}

const largePayload = JSON.stringify({ text: 'привет '.repeat(2000) });
const headers = { Authorization: 'Bearer token' };
const invalidJson = JSON.stringify({
	type: 'error',
	error: { type: 'invalid_request_error', message: 'The request body is not valid JSON: unexpected character' }
});
const unparsedRequest = JSON.stringify({
	type: 'error',
	error: { type: 'invalid_request_error', message: 'Failed to parse request: could not parse request body as JSON' }
});

const sendWith = async (gzip: ClaudeRequestGzip, payload: string, responses: Response[]) => {
	const sent: SentRequest[] = [];
	const response = await gzip.send(payload, headers, (body, sentHeaders) => {
		sent.push({ body, headers: sentHeaders });

		return Promise.resolve(responses[sent.length - 1]);
	});

	return { response, sent };
};

describe('ClaudeRequestGzip', () => {
	it('compresses a large body without losing data', async () => {
		const { sent } = await sendWith(new ClaudeRequestGzip(), largePayload, [new Response('ok')]);

		expect(sent).toHaveLength(1);
		expect(sent[0].headers).toEqual({ ...headers, 'Content-Encoding': 'gzip' });
		expect(gunzipSync(sent[0].body).toString('utf8')).toBe(largePayload);
	});

	it('compresses from 4096 characters and sends shorter bodies as they are', async () => {
		const short = await sendWith(new ClaudeRequestGzip(), 'x'.repeat(4095), [new Response('ok')]);
		const long = await sendWith(new ClaudeRequestGzip(), 'x'.repeat(4096), [new Response('ok')]);

		expect(short.sent).toEqual([{ body: 'x'.repeat(4095), headers }]);
		expect(long.sent[0].headers['Content-Encoding']).toBe('gzip');
	});

	it.each([
		['Anthropic cannot read the body', new Response(invalidJson, { status: 400, headers: { 'request-id': 'req_1' } })],
		['Anthropic cannot parse the request', new Response(unparsedRequest, { status: 400, headers: { 'request-id': 'req_1' } })],
		['an intermediary returns 415', new Response('unsupported', { status: 415 })],
		['an intermediary returns 403', new Response('forbidden', { status: 403 })],
		['an intermediary returns 400', new Response('bad request', { status: 400 })],
		[
			'an intermediary returns 400 with its own request-id',
			new Response('bad request', { status: 400, headers: { 'request-id': 'proxy-1' } })
		]
	])('resends uncompressed and stops compressing when %s', async (_name, rejection) => {
		const gzip = new ClaudeRequestGzip();
		const first = await sendWith(gzip, largePayload, [rejection, new Response('ok')]);
		const second = await sendWith(gzip, largePayload, [new Response('ok')]);

		expect(first.response.status).toBe(200);
		expect(first.sent).toHaveLength(2);
		expect(first.sent[1]).toEqual({ body: largePayload, headers });
		expect(second.sent).toEqual([{ body: largePayload, headers }]);
	});

	it('releases the rejected response before resending', async () => {
		const cancel = vi.fn();
		const rejection = new Response(new ReadableStream({ cancel }), { status: 415 });
		const { response } = await sendWith(new ClaudeRequestGzip(), largePayload, [rejection, new Response('ok')]);

		expect(response.status).toBe(200);
		expect(cancel).toHaveBeenCalledTimes(1);
	});

	it.each([400, 401, 403, 429, 500])('returns an ordinary Anthropic %i once with a readable body', async (status) => {
		const body = JSON.stringify({ type: 'error', error: { type: 'some_error', message: 'prompt is too long' } });
		const rejection = new Response(body, { status, headers: { 'request-id': 'req_1' } });
		const { response, sent } = await sendWith(new ClaudeRequestGzip(), largePayload, [rejection]);

		expect(sent).toHaveLength(1);
		expect(response.status).toBe(status);
		await expect(response.text()).resolves.toBe(body);
	});

	it.each([
		['a 502 without Anthropic headers', new Response('bad gateway', { status: 502 })],
		['a 400 that has only cf-ray', new Response('prompt is too long', { status: 400, headers: { 'cf-ray': '1-AMS' } })],
		['an Anthropic 403 that mentions JSON', new Response(invalidJson, { status: 403, headers: { 'request-id': 'req_1' } })]
	])('does not resend after %s', async (_name, rejection) => {
		const { response, sent } = await sendWith(new ClaudeRequestGzip(), largePayload, [rejection]);

		expect(sent).toHaveLength(1);
		expect(response).toBe(rejection);
	});
});

describe('ClaudeRequestGzip pauses', () => {
	const seconds = 1000;
	const minutes = 60 * seconds;

	const encodingsOf = (sent: SentRequest[]) => sent.map((request) => request.headers['Content-Encoding']);
	const reject = (gzip: ClaudeRequestGzip) =>
		sendWith(gzip, largePayload, [new Response('unsupported', { status: 415 }), new Response('ok')]);
	const succeed = (gzip: ClaudeRequestGzip) => sendWith(gzip, largePayload, [new Response('ok')]);

	/** Expects uncompressed requests until the pause ends; the next request is then a compressed attempt. */
	const expectPause = async (gzip: ClaudeRequestGzip, pauseMs: number) => {
		vi.advanceTimersByTime(pauseMs - 1);
		const paused = await succeed(gzip);
		expect(encodingsOf(paused.sent)).toEqual([undefined]);
		vi.advanceTimersByTime(1);
	};

	/** Starts a request whose first response arrives only when the test provides it. */
	const startHeld = async (gzip: ClaudeRequestGzip) => {
		const sent: SentRequest[] = [];
		let respond!: (response: Response) => void;
		let fail!: (error: Error) => void;
		const held = new Promise<Response>((resolve, rejectHeld) => {
			respond = resolve;
			fail = rejectHeld;
		});
		const result = gzip.send(largePayload, headers, (body, sentHeaders) => {
			sent.push({ body, headers: sentHeaders });

			if (sent.length === 1) {
				return held;
			}

			return Promise.resolve(new Response('ok'));
		});
		await vi.waitFor(() => expect(sent).toHaveLength(1));

		return { sent, result, respond, fail };
	};

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it('waits longer after each rejection, up to 30 minutes', async () => {
		const gzip = new ClaudeRequestGzip();

		for (const pauseMs of [30 * seconds, 2 * minutes, 10 * minutes, 30 * minutes, 30 * minutes]) {
			const { sent } = await reject(gzip);
			expect(encodingsOf(sent)).toEqual(['gzip', undefined]);
			await expectPause(gzip, pauseMs);
		}

		const attempt = await succeed(gzip);
		expect(encodingsOf(attempt.sent)).toEqual(['gzip']);
	});

	it('keeps compressing after a successful attempt and starts again from 30 seconds', async () => {
		const gzip = new ClaudeRequestGzip();
		await reject(gzip);
		await expectPause(gzip, 30 * seconds);
		await reject(gzip);
		await expectPause(gzip, 2 * minutes);

		const recovered = await succeed(gzip);
		const next = await succeed(gzip);
		expect(encodingsOf([...recovered.sent, ...next.sent])).toEqual(['gzip', 'gzip']);

		await reject(gzip);
		await expectPause(gzip, 30 * seconds);
		const attempt = await succeed(gzip);
		expect(encodingsOf(attempt.sent)).toEqual(['gzip']);
	});

	it('logs a rejection and the recovery once, and nothing for ordinary requests', async () => {
		const log = vi.spyOn(logger, 'log').mockImplementation(() => undefined);
		const logError = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
		const gzip = new ClaudeRequestGzip();

		await succeed(gzip);
		expect(log).not.toHaveBeenCalled();
		expect(logError).not.toHaveBeenCalled();

		await reject(gzip);
		await expectPause(gzip, 30 * seconds);
		await succeed(gzip);
		await succeed(gzip);

		expect(logError.mock.calls).toEqual([['Claude request gzip rejected with status 415, sending uncompressed for 30s']]);
		expect(log.mock.calls).toEqual([['Claude request gzip works again']]);
	});

	it('tries compression with one request while the others stay uncompressed', async () => {
		const gzip = new ClaudeRequestGzip();
		await reject(gzip);
		await expectPause(gzip, 30 * seconds);

		const attempt = await startHeld(gzip);
		const parallel = await succeed(gzip);
		attempt.respond(new Response('ok'));
		await attempt.result;
		const later = await succeed(gzip);

		expect(encodingsOf(attempt.sent)).toEqual(['gzip']);
		expect(encodingsOf(parallel.sent)).toEqual([undefined]);
		expect(encodingsOf(later.sent)).toEqual(['gzip']);
	});

	it('lets another request try after an attempt fails with a network error', async () => {
		const gzip = new ClaudeRequestGzip();
		await reject(gzip);
		await expectPause(gzip, 30 * seconds);

		const attempt = await startHeld(gzip);
		attempt.fail(new TypeError('fetch failed'));
		await expect(attempt.result).rejects.toThrow('fetch failed');
		const next = await succeed(gzip);

		expect(encodingsOf(next.sent)).toEqual(['gzip']);
	});

	it('counts parallel rejections as one', async () => {
		const gzip = new ClaudeRequestGzip();
		const first = await startHeld(gzip);
		const second = await startHeld(gzip);
		first.respond(new Response('unsupported', { status: 415 }));
		await first.result;
		second.respond(new Response('unsupported', { status: 415 }));
		await second.result;

		await expectPause(gzip, 30 * seconds);
		const attempt = await succeed(gzip);

		expect(encodingsOf(attempt.sent)).toEqual(['gzip']);
	});

	it('does not end a pause when an earlier compressed request succeeds', async () => {
		const gzip = new ClaudeRequestGzip();
		const earlier = await startHeld(gzip);
		await reject(gzip);
		earlier.respond(new Response('ok'));
		await earlier.result;

		const next = await succeed(gzip);

		expect(encodingsOf(next.sent)).toEqual([undefined]);
	});

	it('keeps compressing when the uncompressed request is rejected too', async () => {
		const gzip = new ClaudeRequestGzip();
		const blocked = await sendWith(gzip, largePayload, [
			new Response('forbidden', { status: 403 }),
			new Response('still forbidden', { status: 403 })
		]);
		const next = await succeed(gzip);

		expect(encodingsOf(blocked.sent)).toEqual(['gzip', undefined]);
		expect(blocked.response.status).toBe(403);
		await expect(blocked.response.text()).resolves.toBe('still forbidden');
		expect(encodingsOf(next.sent)).toEqual(['gzip']);
	});
});
