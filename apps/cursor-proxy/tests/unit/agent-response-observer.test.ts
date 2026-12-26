import { gzipSync } from 'node:zlib';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentResponseObserver } from 'src/agent-response-observer';

describe('AgentResponseObserver', () => {
	let output: string[] = [];

	const createFrame = (flags: number, payload: Buffer): Buffer => {
		const header = Buffer.alloc(5);
		header[0] = flags;
		header.writeUInt32BE(payload.length, 1);

		return Buffer.concat([header, payload]);
	};

	beforeEach(() => {
		output = [];
		vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
			output.push(String(text));

			return true;
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('logs the error of the last frame and hides long tokens', () => {
		const secret = 'a'.repeat(40);
		const end = {
			error: { code: 'resource_exhausted', message: `Buy credits ${secret}`, details: [{ debug: { title: 'Limit' } }] }
		};
		const stream = Buffer.concat([
			createFrame(0, Buffer.from('answer text')),
			createFrame(3, gzipSync(Buffer.from(JSON.stringify(end))))
		]);
		const observer = new AgentResponseObserver('[agent]');

		for (const byte of stream) {
			observer.push(Buffer.from([byte]));
		}

		expect(output.map((line) => JSON.parse(line) as unknown)).toEqual([
			{
				level: 'warn',
				message: '[agent] Cursor server error resource_exhausted: Buy credits [redacted] [{"title":"Limit"}]'
			}
		]);
	});

	it('logs nothing for a successful stream', () => {
		new AgentResponseObserver('[agent]').push(createFrame(2, Buffer.from('{}')));

		expect(output).toEqual([]);
	});
});
