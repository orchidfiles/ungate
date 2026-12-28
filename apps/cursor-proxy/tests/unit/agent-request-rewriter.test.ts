import { gunzipSync, gzipSync } from 'node:zlib';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentRequestRewriter } from 'src/agent-request-rewriter';
import { ProtobufWire } from 'src/protobuf-wire';

import type { UngateEndpoint } from 'src/ungate-endpoint';

const runType = 1;
const prewarmType = 8;

class Fixture {
	public static message(
		model: string,
		options: { effort?: string; effortParameter?: string; credentials?: [string, string]; type?: number } = {}
	): Buffer {
		const type = options.type ?? runType;
		const fields = [ProtobufWire.encodeString(1, model), ProtobufWire.encodeBoolean(2, true), this.parameter('context', '1m')];

		if (options.effort !== undefined) {
			fields.push(this.parameter(options.effortParameter ?? 'reasoning_effort', options.effort));
		}

		if (options.credentials !== undefined) {
			const [key, url] = options.credentials;
			const payload = Buffer.concat([ProtobufWire.encodeString(1, key), ProtobufWire.encodeString(2, url)]);
			fields.push(ProtobufWire.encodeBytes(4, payload));
		}

		const conversationField = type === runType ? 5 : 2;
		const request = Buffer.concat([
			ProtobufWire.encodeString(4, 'chat text'),
			ProtobufWire.encodeString(conversationField, 'conversation'),
			ProtobufWire.encodeBytes(9, Buffer.concat(fields)),
			ProtobufWire.encodeString(25, 'run')
		]);

		return ProtobufWire.encodeBytes(type, request);
	}

	public static frame(message: Buffer, isCompressed: boolean): Buffer {
		const payload = isCompressed ? gzipSync(message) : message;
		const header = Buffer.alloc(5);
		header[0] = Number(isCompressed);
		header.writeUInt32BE(payload.length, 1);

		return Buffer.concat([header, payload]);
	}

	public static decode(frame: Buffer): Buffer {
		const payload = frame.subarray(5, 5 + frame.readUInt32BE(1));

		return frame[0] === 1 ? gunzipSync(payload) : payload;
	}

	public static async rewrite(
		input: Buffer,
		step: number,
		getCredentials: UngateEndpoint['getCredentials'],
		hasClaudeAccount: UngateEndpoint['hasClaudeAccount'] = () => Promise.resolve(true)
	): Promise<Buffer> {
		const rewriter = new AgentRequestRewriter({ getCredentials, hasClaudeAccount } as UngateEndpoint);
		const chunks: Buffer[] = [];

		for (let offset = 0; offset < input.length; offset += step) {
			rewriter.write(input.subarray(offset, offset + step));
		}

		rewriter.end();

		for await (const chunk of rewriter) {
			chunks.push(chunk as Buffer);
		}

		return Buffer.concat(chunks);
	}

	private static parameter(id: string, value: string): Buffer {
		return ProtobufWire.encodeBytes(3, Buffer.concat([ProtobufWire.encodeString(1, id), ProtobufWire.encodeString(2, value)]));
	}
}

describe('AgentRequestRewriter', () => {
	const credentials: [string, string] = ['ungate-key', 'https://tunnel.example/v1'];
	const getCredentials = vi.fn(() => Promise.resolve({ apiKey: credentials[0], baseUrl: credentials[1] }));
	let output: string[] = [];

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

	it.each(['low', 'medium', 'high', 'xhigh', 'max'])('adds %s and the Ungate credentials', async (effort) => {
		const result = await Fixture.rewrite(
			Fixture.frame(Fixture.message('claude-opus-5-6', { effort }), false),
			1e6,
			getCredentials
		);

		expect(Fixture.decode(result)).toEqual(Fixture.message(`ungate2-opus-5-6-${effort}`, { effort, credentials }));
	});

	it.each([
		{ isCompressed: false, step: 1, type: runType },
		{ isCompressed: true, step: 1, type: prewarmType },
		{ isCompressed: true, step: 1e6, type: runType }
	])('replaces the credentials Cursor sent: %o', async ({ isCompressed, step, type }) => {
		const input = Fixture.message('claude-opus-5-6', { effort: 'high', credentials: ['old', 'https://old.example/v1'], type });
		const result = await Fixture.rewrite(Fixture.frame(input, isCompressed), step, getCredentials);

		expect(Fixture.decode(result)).toEqual(Fixture.message('ungate2-opus-5-6-high', { effort: 'high', credentials, type }));
	});

	it('uses medium when the effort is missing or unknown', async () => {
		for (const effort of [undefined, 'turbo']) {
			const result = await Fixture.rewrite(
				Fixture.frame(Fixture.message('claude-opus-5-6', { effort }), false),
				1e6,
				getCredentials
			);

			expect(Fixture.decode(result)).toEqual(Fixture.message('ungate2-opus-5-6-medium', { effort, credentials }));
		}
	});

	it.each([
		{ model: 'claude-opus-5-6', effortParameter: 'reasoning_effort', effort: 'high', name: 'ungate2-opus-5-6-high' },
		{ model: 'claude-opus-5-6', effortParameter: 'effort', effort: 'max', name: 'ungate2-opus-5-6-max' },
		{ model: 'claude-sonnet-5-5', effortParameter: 'reasoning', effort: 'extra-high', name: 'ungate2-sonnet-5-5-xhigh' }
	])('sends the built-in $model to Ungate as $name', async ({ model, effortParameter, effort, name }) => {
		const input = Fixture.message(model, { effort, effortParameter });
		const result = await Fixture.rewrite(Fixture.frame(input, false), 1e6, getCredentials);

		expect(Fixture.decode(result)).toEqual(Fixture.message(name, { effort, effortParameter, credentials }));
	});

	it.each(['opus-4-5', 'haiku-4-5', 'sonnet-4'])('adds no effort to %s, which does not support it', async (name) => {
		const result = await Fixture.rewrite(Fixture.frame(Fixture.message(`claude-${name}`), false), 1e6, getCredentials);

		expect(Fixture.decode(result)).toEqual(Fixture.message(`ungate2-${name}`, { credentials }));
	});

	it('warns about a Claude name it cannot send to Ungate', async () => {
		await Fixture.rewrite(Fixture.frame(Fixture.message('claude-4.5-sonnet'), false), 1e6, getCredentials);

		expect(output.map((line) => JSON.parse(line) as unknown)).toEqual([
			{ level: 'warn', message: '[agent] claude-4.5-sonnet is not supported by Ungate, sent to Cursor' }
		]);
	});

	it('forwards other models and unreadable frames byte for byte', async () => {
		const input = Buffer.concat([
			Fixture.frame(Fixture.message('grok-4.7', { effort: 'high' }), false),
			Fixture.frame(Fixture.message('opus-5.6-medium'), false),
			Fixture.frame(Fixture.message('claude-4.5-sonnet'), false),
			Fixture.frame(Fixture.message('composer-2.5', { effort: 'high', credentials: ['own', 'https://own.example'] }), true),
			Buffer.from([1, 0, 0, 0, 3, 9, 9, 9]),
			Buffer.from([0, 0, 0, 0, 9, 1])
		]);

		const result = await Fixture.rewrite(input, 1, getCredentials);

		expect(result).toEqual(input);
	});

	it('fails instead of forwarding the request when Ungate is unavailable', async () => {
		const input = Fixture.frame(Fixture.message('claude-opus-5-6', { effort: 'high' }), false);
		const unavailable = () => Promise.reject(new Error('the Ungate tunnel is not running'));

		await expect(Fixture.rewrite(input, 1e6, unavailable)).rejects.toThrow('the Ungate tunnel is not running');
	});

	it('leaves Claude models to Cursor when Ungate has no Claude account', async () => {
		const input = Fixture.frame(Fixture.message('claude-opus-5-6', { effort: 'high' }), true);
		const unavailable = () => Promise.reject(new Error('the Ungate tunnel is not running'));
		const result = await Fixture.rewrite(input, 1e6, unavailable, () => Promise.resolve(false));

		expect(result).toEqual(input);
		expect(output.map((line) => JSON.parse(line) as unknown)).toEqual([
			{ level: 'info', message: '[agent] run conversation: no Claude account in Ungate, claude-opus-5-6 sent to Cursor' }
		]);
	});

	it('fails instead of forwarding the request when the Claude accounts cannot be read', async () => {
		const input = Fixture.frame(Fixture.message('claude-opus-5-6', { effort: 'high' }), false);
		const unreadable = () => Promise.reject(new Error('the Ungate API is not running'));

		await expect(Fixture.rewrite(input, 1e6, getCredentials, unreadable)).rejects.toThrow('the Ungate API is not running');
	});

	it('logs the model and conversation without chat text or credentials', async () => {
		await Fixture.rewrite(Fixture.frame(Fixture.message('claude-opus-5-6', { effort: 'high' }), false), 1e6, getCredentials);

		expect(output.map((line) => JSON.parse(line) as unknown)).toEqual([
			{
				level: 'info',
				message:
					'[agent] run conversation: claude-opus-5-6 -> ungate2-opus-5-6-high, Ungate credentials set, sent by Cursor: false'
			}
		]);
	});
});
