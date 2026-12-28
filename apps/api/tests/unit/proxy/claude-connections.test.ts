import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ClaudeConnections } from 'src/proxy/claude-connections';
import { logger } from 'src/utils/logger';

interface SentOptions extends RequestInit {
	dispatcher?: object;
}

const nodeKey = Symbol.for('undici.globalDispatcher.2');
const wrapperKey = Symbol.for('undici.globalDispatcher.1');
const url = 'https://api.anthropic.com/v1/messages';
const init = { method: 'POST', body: 'payload' };

describe('ClaudeConnections', () => {
	const originals = new Map<symbol, unknown>();
	const fetchMock = vi.fn<(url: string, options: SentOptions) => Promise<Response>>();

	/** Node defines these keys as writable but not configurable, so they can only be assigned. */
	const replaceDispatcher = (key: symbol, value: unknown) => {
		expect(Reflect.set(globalThis, key, value)).toBe(true);
	};

	beforeEach(() => {
		// Registers Node's own dispatcher before it is replaced.
		Reflect.get(globalThis, 'Response');

		for (const key of [nodeKey, wrapperKey]) {
			originals.set(key, Reflect.get(globalThis, key));
		}

		fetchMock.mockReset();
		fetchMock.mockImplementation(() => Promise.resolve(new Response('ok')));
		vi.stubGlobal('fetch', fetchMock);
	});

	afterEach(() => {
		originals.forEach((value, key) => replaceDispatcher(key, value));

		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it.each([
		['the own key of Node 26', nodeKey],
		['the only key of older Node versions', wrapperKey]
	])('turns HTTP/2 off once in the dispatcher under %s', async (_name, key) => {
		const created: object[] = [];

		class RecordingDispatcher {
			constructor(public readonly options?: object) {
				if (options) {
					created.push(this);
				}
			}
		}

		class UnusableDispatcher {
			constructor(options?: object) {
				if (options) {
					throw new Error('Argument dispatcher must implement dispatch');
				}
			}
		}

		replaceDispatcher(nodeKey, undefined);
		replaceDispatcher(wrapperKey, new UnusableDispatcher());
		replaceDispatcher(key, new RecordingDispatcher());
		const connections = new ClaudeConnections();

		await connections.fetch(url, init);
		await connections.fetch(url, init);

		expect(created).toHaveLength(1);
		expect(created[0]).toHaveProperty('options', { allowH2: false, keepAliveTimeout: 300_000 });
		expect(fetchMock).toHaveBeenCalledTimes(2);

		for (const [sentUrl, options] of fetchMock.mock.calls) {
			expect(sentUrl).toBe(url);
			expect(options).toMatchObject(init);
			expect(options.dispatcher).toBe(created[0]);
		}
	});

	it('uses the default connections when Node does not expose its dispatcher', async () => {
		replaceDispatcher(nodeKey, undefined);
		replaceDispatcher(wrapperKey, undefined);

		await new ClaudeConnections().fetch(url, init);

		expect(fetchMock.mock.calls).toStrictEqual([[url, init]]);
	});

	it('uses the default connections when the dispatcher cannot be created, and tries only once', async () => {
		const construct = vi.fn();
		const logError = vi.spyOn(logger, 'error').mockImplementation(() => undefined);

		class RejectingDispatcher {
			constructor(options?: object) {
				if (options) {
					construct();

					throw new Error('Argument dispatcher must implement dispatch');
				}
			}
		}

		replaceDispatcher(nodeKey, undefined);
		replaceDispatcher(wrapperKey, new RejectingDispatcher());
		const connections = new ClaudeConnections();

		await connections.fetch(url, init);
		await connections.fetch(url, init);

		expect(fetchMock.mock.calls).toStrictEqual([
			[url, init],
			[url, init]
		]);
		expect(construct).toHaveBeenCalledTimes(1);
		expect(logError).toHaveBeenCalledTimes(1);
	});
});
