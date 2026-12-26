import { describe, expect, it } from 'vitest';

import { RequestModel, type ConfiguredModel } from '../../src/features/analytics/request-model';

const configured: ConfiguredModel[] = [
	{ id: 'opus-5.5-low', label: 'Opus 5.5 Low', provider: 'claude', upstreamModel: 'claude-opus-5-5' },
	{ id: 'opus-5.5-high', label: 'Opus 5.5 High', provider: 'claude', upstreamModel: 'claude-opus-5-5' },
	{ id: 'opus-5.5', label: 'Opus 5.5', provider: 'claude', upstreamModel: 'claude-opus-5-5' },
	{ id: 'unopus-5.5', label: 'Opus 5.5', provider: 'claude', upstreamModel: 'claude-opus-5-5' },
	{ id: 'plain-id', label: 'plain-id', provider: 'claude', upstreamModel: 'claude-sonnet-4-6' },
	{ id: 'no-label', label: ' ', provider: 'claude', upstreamModel: 'claude-sonnet-4-6' },
	{ id: 'gpt-fast', label: 'GPT Fast', provider: 'openai', upstreamModel: 'gpt-5.6' }
];

describe('RequestModel', () => {
	it.each([
		['a mapped request', { model: 'claude-opus-5-5', mappingId: 'opus-5.5-low' }, 'Opus 5.5 Low', 'opus-5.5-low'],
		[
			'another mapping of the same upstream',
			{ model: 'claude-opus-5-5', mappingId: 'opus-5.5-high' },
			'Opus 5.5 High',
			'opus-5.5-high'
		],
		['a request without a mapping', { model: 'claude-opus-5-5', mappingId: null }, 'claude-opus-5-5', ''],
		['an unmapped model from the legacy list', { model: 'claude-opus-4-8' }, 'Claude Opus 4.8', 'claude-opus-4-8'],
		['an unmapped Claude model outside the list', { model: 'claude-sonnet-5' }, 'Claude Sonnet 5', 'claude-sonnet-5'],
		['an unmapped MiniMax model', { model: 'MiniMax-M3' }, 'MiniMax M3', 'MiniMax-M3'],
		['a removed mapping', { model: 'claude-opus-5-5', mappingId: 'gone' }, 'claude-opus-5-5', 'gone'],
		['an older row stored under the mapping id', { model: 'gpt-fast' }, 'GPT Fast', 'gpt-fast'],
		['a label equal to the id', { model: 'claude-sonnet-4-6', mappingId: 'plain-id' }, 'plain-id', ''],
		['a blank label', { model: 'claude-sonnet-4-6', mappingId: 'no-label' }, 'no-label', '']
	])('names %s', (_case, request, name, slug) => {
		expect(RequestModel.getName(request, configured)).toBe(name);
		expect(RequestModel.getSlug(request, configured)).toBe(slug);
	});

	it('adds the slug to a filter title only when it differs from the name', () => {
		expect(RequestModel.getTitle({ model: 'claude-opus-5-5', mappingId: 'opus-5.5-low' }, configured)).toBe(
			'Opus 5.5 Low · opus-5.5-low'
		);
		expect(RequestModel.getTitle({ model: 'claude-opus-5-5' }, configured)).toBe('claude-opus-5-5');
	});

	it('adds the slug to chart names only for models that share a name', () => {
		const names = RequestModel.getChartNames(
			[
				{ model: 'claude-opus-5-5', mappingId: 'opus-5.5' },
				{ model: 'claude-opus-5-5', mappingId: 'unopus-5.5' },
				{ model: 'claude-opus-5-5', mappingId: 'opus-5.5-low' },
				{ model: 'claude-opus-5-5', mappingId: 'opus-5.5-low' }
			],
			configured
		);

		expect([...names]).toEqual([
			['opus-5.5', 'Opus 5.5 · opus-5.5'],
			['unopus-5.5', 'Opus 5.5 · unopus-5.5'],
			['opus-5.5-low', 'Opus 5.5 Low']
		]);
	});

	it.each([
		['its own request', { model: 'claude-opus-5-5', mappingId: 'opus-5.5-low' }, 'opus-5.5-low', true],
		['a request of another mapping', { model: 'claude-opus-5-5', mappingId: 'opus-5.5-high' }, 'opus-5.5-low', false],
		['an older Claude row, whose mapping is unknown', { model: 'claude-opus-5-5' }, 'opus-5.5-low', false],
		['an older OpenAI row stored under the upstream name', { model: 'gpt-5.6' }, 'gpt-fast', true],
		['an older OpenAI row of another upstream', { model: 'gpt-5.6-sol' }, 'gpt-fast', false],
		['a mapped OpenAI request of another mapping', { model: 'gpt-5.6', mappingId: 'other' }, 'gpt-fast', false],
		['an unmapped request by its model name', { model: 'claude-opus-5-5' }, 'claude-opus-5-5', true],
		['a mapped request by its upstream name', { model: 'claude-opus-5-5', mappingId: 'opus-5.5' }, 'claude-opus-5-5', false]
	])('filters %s', (_case, request, filter, expected) => {
		expect(RequestModel.isMatch(request, filter, configured)).toBe(expected);
	});
});
