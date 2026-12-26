import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import BetterSqlite3 from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { beforeEach, describe, expect, it } from 'vitest';

import { getSqlite } from 'src/database';
import { ModelMappings } from 'src/database/model-mappings';

describe('database-model-mappings', () => {
	it('seeds no Cursor models in a new database, because Cursor inference is blocked', () => {
		const sqlite = new BetterSqlite3(':memory:');

		try {
			migrate(drizzle(sqlite), { migrationsFolder: join(__dirname, '../../../drizzle') });

			expect(sqlite.prepare("SELECT id FROM model_mappings WHERE provider = 'cursor'").all()).toEqual([]);
			expect(sqlite.prepare('SELECT count(*) AS total FROM model_mappings').get()).not.toEqual({ total: 0 });
		} finally {
			sqlite.close();
		}
	});

	describe('migration _0016 (cursor-* ids renamed to ungate-*)', () => {
		const migration = readFileSync(join(__dirname, '../../../drizzle/_0016.sql'), 'utf8');
		const row = (id: string, provider: 'cursor' | 'claude', sortOrder: number) => ({
			id,
			label: id,
			provider,
			upstreamModel: 'grok-4.7-high',
			sortOrder,
			reasoningBudget: null,
			serviceTier: null
		});

		it('renames Cursor rows only and keeps a row whose new id is taken', () => {
			ModelMappings.replace([
				row('cursor-grok-4.7-high', 'cursor', 0),
				row('cursor-grok-4.7-low', 'cursor', 1),
				row('ungate-grok-4.7-low', 'cursor', 2),
				row('cursor-claude-like', 'claude', 3)
			]);
			getSqlite().exec(migration);

			expect(ModelMappings.list().map((m) => m.id)).toEqual([
				'ungate-grok-4.7-high',
				'cursor-grok-4.7-low',
				'ungate-grok-4.7-low',
				'cursor-claude-like'
			]);
		});
	});

	it('sanitizes invalid and trims valid rows', () => {
		const sanitized = ModelMappings.sanitize([
			{
				id: ' a ',
				label: ' A ',
				provider: 'openai',
				upstreamModel: ' gpt-5.4 ',
				sortOrder: 0,
				reasoningBudget: 'max',
				serviceTier: 'priority'
			},
			{
				id: ' ',
				label: 'skip',
				provider: 'claude',
				upstreamModel: 'x',
				sortOrder: 1,
				reasoningBudget: null,
				serviceTier: null
			}
		]);

		expect(sanitized).toHaveLength(1);
		expect(sanitized[0]).toEqual({
			id: 'a',
			label: 'A',
			provider: 'openai',
			upstreamModel: 'gpt-5.4',
			sortOrder: 0,
			reasoningBudget: 'max',
			serviceTier: 'priority',
			toolMode: null
		});
	});

	it('resolves by id/upstream/case-insensitive', () => {
		ModelMappings.replace([
			{
				id: 'sonnet-4.6',
				label: 'Sonnet',
				provider: 'claude',
				upstreamModel: 'claude-sonnet-4-6',
				sortOrder: 2,
				reasoningBudget: null,
				serviceTier: null
			},
			{
				id: 'second',
				label: 'Second',
				provider: 'claude',
				upstreamModel: 'claude-second',
				sortOrder: 3,
				reasoningBudget: null,
				serviceTier: null
			}
		]);

		expect(ModelMappings.resolveForChatCompletion('sonnet-4.6')?.upstreamModel).toBe('claude-sonnet-4-6');
		expect(ModelMappings.resolveForChatCompletion('CLAUDE-SONNET-4-6')?.id).toBe('sonnet-4.6');
		expect(ModelMappings.resolveForChatCompletion('second')?.upstreamModel).toBe('claude-second');
	});

	describe('when Cursor drops the trailing reasoning tier from the model id', () => {
		beforeEach(() => {
			ModelMappings.replace([
				{
					id: 'gpt-5.6-sol-medium',
					label: 'GPT-5.6 Sol Medium',
					provider: 'openai',
					upstreamModel: 'gpt-5.6-sol',
					sortOrder: 0,
					reasoningBudget: 'medium',
					serviceTier: 'default'
				},
				{
					id: 'gpt-5.6-sol-fast-medium',
					label: 'GPT-5.6 Sol Fast Medium',
					provider: 'openai',
					upstreamModel: 'gpt-5.6-sol',
					sortOrder: 1,
					reasoningBudget: 'medium',
					serviceTier: 'priority'
				}
			]);
		});

		it('resolves the priority-tier mapping instead of falling through to Claude', () => {
			const resolved = ModelMappings.resolveForChatCompletion('gpt-5.6-sol-fast');

			expect(resolved?.id).toBe('gpt-5.6-sol-fast-medium');
			expect(resolved?.serviceTier).toBe('priority');
		});

		it('resolves the default-tier mapping for the non-fast variant', () => {
			const resolved = ModelMappings.resolveForChatCompletion('gpt-5.6-sol');

			expect(resolved?.id).toBe('gpt-5.6-sol-medium');
			expect(resolved?.serviceTier).toBe('default');
		});

		it('prefers an exact id match over re-attaching a suffix', () => {
			ModelMappings.replace([
				{
					id: 'gpt-5.6-sol',
					label: 'GPT-5.6 Sol',
					provider: 'openai',
					upstreamModel: 'gpt-5.6-sol',
					sortOrder: 0,
					reasoningBudget: null,
					serviceTier: 'default'
				},
				{
					id: 'gpt-5.6-sol-high',
					label: 'GPT-5.6 Sol High',
					provider: 'openai',
					upstreamModel: 'gpt-5.6-sol',
					sortOrder: 1,
					reasoningBudget: 'high',
					serviceTier: 'default'
				}
			]);

			expect(ModelMappings.resolveForChatCompletion('gpt-5.6-sol')?.id).toBe('gpt-5.6-sol');
		});

		it('uses the requested effort to pick between tiers that share a stripped id', () => {
			ModelMappings.replace([
				{
					id: 'ungate-grok-4.7-medium',
					label: 'Grok 4.7 Medium (Cursor)',
					provider: 'cursor',
					upstreamModel: 'grok-4.7-medium',
					sortOrder: 0,
					reasoningBudget: 'medium',
					serviceTier: null
				},
				{
					id: 'ungate-grok-4.7-high',
					label: 'Grok 4.7 High (Cursor)',
					provider: 'cursor',
					upstreamModel: 'grok-4.7-high',
					sortOrder: 1,
					reasoningBudget: 'high',
					serviceTier: null
				}
			]);

			expect(ModelMappings.resolveForChatCompletion('ungate-grok-4.7', 'high')?.upstreamModel).toBe('grok-4.7-high');
			expect(ModelMappings.resolveForChatCompletion('ungate-grok-4.7', 'medium')?.upstreamModel).toBe('grok-4.7-medium');
			expect(ModelMappings.resolveForChatCompletion('ungate-grok-4.7')?.upstreamModel).toBe('grok-4.7-medium');
			expect(ModelMappings.resolveForChatCompletion('ungate-grok-4.7-high', 'medium')?.upstreamModel).toBe('grok-4.7-high');
		});

		it('ignores a suffix that does not match the mapping budget', () => {
			ModelMappings.replace([
				{
					id: 'custom-max',
					label: 'Custom Max',
					provider: 'openai',
					upstreamModel: 'custom-upstream',
					sortOrder: 0,
					reasoningBudget: null,
					serviceTier: null
				}
			]);

			expect(ModelMappings.resolveForChatCompletion('custom')).toBeNull();
		});
	});

	describe('when Cursor proxy sends a built-in Claude model', () => {
		it.each(['low', 'medium', 'high', 'xhigh', 'max'])('takes the model and %s from the name, not from the table', (effort) => {
			const id = `ungate2-opus-5-6-${effort}`;
			ModelMappings.replace([
				{
					id,
					label: 'Conflicting row',
					provider: 'openai',
					upstreamModel: 'gpt-5.5',
					sortOrder: 0,
					reasoningBudget: null,
					serviceTier: null
				}
			]);

			expect(ModelMappings.resolveForChatCompletion(id)).toMatchObject({
				id,
				provider: 'claude',
				upstreamModel: 'claude-opus-5-6',
				reasoningBudget: effort
			});
		});

		it.each([
			['ungate2-haiku-4-5', 'claude-haiku-4-5'],
			['ungate2-opus-4-5', 'claude-opus-4-5'],
			['ungate2-sonnet-4', 'claude-sonnet-4-20250514']
		])('resolves %s without an effort', (id, upstreamModel) => {
			expect(ModelMappings.resolveForChatCompletion(id)).toMatchObject({
				provider: 'claude',
				upstreamModel,
				reasoningBudget: null
			});
		});

		it.each(['ungate2-high', 'ungate2-opus-5-6-turbo'])('rejects the malformed name %s', (id) => {
			expect(() => ModelMappings.resolveForChatCompletion(id)).toThrow(id);
		});
	});
});
