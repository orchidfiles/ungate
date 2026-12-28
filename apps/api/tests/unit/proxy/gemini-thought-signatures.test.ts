import { describe, expect, it } from 'vitest';

import { GeminiThoughtSignatures } from 'src/proxy/gemini-thought-signatures';

import type { GeminiContent, GeminiPart } from 'src/adapter/openai-to-gemini';

type Call = NonNullable<GeminiPart['functionCall']>;

const call: Call = { id: 'c1', name: 'Read', args: { path: 'a' } };

function restored(account: string, model: string, functionCall: Call): string | undefined {
	const contents: GeminiContent[] = [{ role: 'model', parts: [{ functionCall, thoughtSignature: 'synthetic' }] }];

	return GeminiThoughtSignatures.restore(account, model, contents)[0].parts[0].thoughtSignature;
}

describe('GeminiThoughtSignatures', () => {
	it('restores a signature only for the same account, model and call', () => {
		GeminiThoughtSignatures.remember('a', 'm', call, 'real');

		expect(restored('a', 'm', call)).toBe('real');
		expect(restored('b', 'm', call)).toBe('synthetic');
		expect(restored('a', 'other', call)).toBe('synthetic');
		expect(restored('a', 'm', { ...call, args: { path: 'b' } })).toBe('synthetic');
		expect(restored('a', 'm', { ...call, id: 'c2' })).toBe('synthetic');
	});

	it('leaves other parts and the input untouched', () => {
		GeminiThoughtSignatures.remember('a', 'm', call, 'real');
		const contents: GeminiContent[] = [{ role: 'model', parts: [{ text: 'hi' }, { functionCall: call }] }];

		expect(GeminiThoughtSignatures.restore('a', 'm', contents)[0].parts[0]).toEqual({ text: 'hi' });
		expect(contents[0].parts[1]).toEqual({ functionCall: call });
	});

	it('drops the oldest signature beyond 2000 entries', () => {
		const numbered = (index: number): Call => ({ id: `n${index}`, name: 'Read', args: {} });

		for (let index = 0; index <= 2000; index++) {
			GeminiThoughtSignatures.remember('evict', 'm', numbered(index), 'real');
		}

		expect(restored('evict', 'm', numbered(0))).toBe('synthetic');
		expect(restored('evict', 'm', numbered(1))).toBe('real');
		expect(restored('evict', 'm', numbered(2000))).toBe('real');
	});
});
