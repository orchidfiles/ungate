import { describe, expect, it } from 'vitest';

import { ToolArgumentCoercer } from 'src/tools/argument-coercer';

const shellSchema = {
	type: 'object',
	properties: {
		command: { type: 'string' },
		block_until_ms: { type: 'number' },
		request_smart_mode_approval: { type: 'boolean' },
		smart_mode_block_reason: { type: 'string' },
		notify_on_output: {
			type: 'object',
			properties: { pattern: { type: 'string' }, debounce_ms: { type: 'number' } }
		}
	},
	required: ['command']
};

describe('tools-argument-coercer', () => {
	it('coerces quoted boolean and number arguments to the schema type', () => {
		const coerced = ToolArgumentCoercer.coerce(
			'Shell',
			{
				command: 'ssh host',
				block_until_ms: '120000',
				request_smart_mode_approval: 'true',
				smart_mode_block_reason: 'false'
			},
			shellSchema
		);

		expect(coerced).toEqual({
			command: 'ssh host',
			block_until_ms: 120000,
			request_smart_mode_approval: true,
			smart_mode_block_reason: 'false'
		});
	});

	it('coerces "false" and keeps real booleans', () => {
		expect(ToolArgumentCoercer.coerce('Shell', { request_smart_mode_approval: 'FALSE' }, shellSchema)).toEqual({
			request_smart_mode_approval: false
		});
		expect(ToolArgumentCoercer.coerce('Shell', { request_smart_mode_approval: true }, shellSchema)).toEqual({
			request_smart_mode_approval: true
		});
	});

	it('leaves values that do not convert cleanly untouched', () => {
		const coerced = ToolArgumentCoercer.coerce(
			'Shell',
			{ request_smart_mode_approval: 'yes', block_until_ms: '12s', command: 42 },
			shellSchema
		);

		expect(coerced).toEqual({ request_smart_mode_approval: 'yes', block_until_ms: '12s', command: 42 });
	});

	it('coerces nested object properties and JSON-string objects', () => {
		expect(ToolArgumentCoercer.coerce('Shell', { notify_on_output: { pattern: 'x', debounce_ms: '5000' } }, shellSchema)).toEqual(
			{ notify_on_output: { pattern: 'x', debounce_ms: 5000 } }
		);

		expect(
			ToolArgumentCoercer.coerce('Shell', { notify_on_output: '{"pattern":"x","debounce_ms":"1000"}' }, shellSchema)
		).toEqual({ notify_on_output: { pattern: 'x', debounce_ms: 1000 } });
	});

	it('handles integer, array and union types', () => {
		const schema = {
			type: 'object',
			properties: {
				limit: { type: 'integer' },
				paths: { type: 'array', items: { type: 'string' } },
				offset: { type: ['integer', 'null'] },
				label: { type: ['string', 'number'] }
			}
		};

		expect(
			ToolArgumentCoercer.coerce('Tool', { limit: '10', paths: '["a.ts","b.ts"]', offset: 'null', label: '5' }, schema)
		).toEqual({ limit: 10, paths: ['a.ts', 'b.ts'], offset: null, label: '5' });

		expect(ToolArgumentCoercer.coerce('Tool', { limit: '1.5', paths: 'a.ts' }, schema)).toEqual({
			limit: '1.5',
			paths: 'a.ts'
		});
	});

	it('returns input as is without a schema and ignores unknown keys', () => {
		const input = { flag: 'true' };

		expect(ToolArgumentCoercer.coerce('Unknown', input, undefined)).toBe(input);
		expect(ToolArgumentCoercer.coerce('Shell', { extra: 'true' }, shellSchema)).toEqual({ extra: 'true' });
	});

	it('collects schemas by tool name', () => {
		const schemas = ToolArgumentCoercer.collectSchemas([
			{ name: 'Shell', description: '', input_schema: shellSchema },
			{ name: 'Read', description: '', input_schema: { type: 'object', properties: {} } }
		]);

		expect(Object.keys(schemas)).toEqual(['Shell', 'Read']);
		expect(ToolArgumentCoercer.collectSchemas(undefined)).toEqual({});
	});
});
