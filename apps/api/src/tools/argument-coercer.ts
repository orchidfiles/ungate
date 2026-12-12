import { logger } from 'src/utils/logger';

import type { Tool } from '../types';

type JsonSchema = Record<string, unknown>;

const INTEGER_PATTERN = /^-?\d+$/;
const NUMBER_PATTERN = /^-?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;

/**
 * Models sometimes quote scalar tool arguments ("true", "120000") or send arrays and
 * objects as JSON strings. Cursor validates arguments against the tool's input_schema
 * and rejects the call, so string values are coerced to the type the schema declares.
 * Values that do not convert cleanly are left untouched for Cursor to report.
 */
export class ToolArgumentCoercer {
	static collectSchemas(tools: Tool[] | undefined): Record<string, JsonSchema> {
		const schemas: Record<string, JsonSchema> = {};

		for (const tool of tools ?? []) {
			if (tool.input_schema && typeof tool.input_schema === 'object') {
				schemas[tool.name] = tool.input_schema;
			}
		}

		return schemas;
	}

	static coerce(toolName: string, input: Record<string, unknown>, schema: JsonSchema | undefined): Record<string, unknown> {
		if (!schema) {
			return input;
		}

		const coerced = this.coerceObject(input, schema);
		const before = JSON.stringify(input);
		const after = JSON.stringify(coerced);

		if (before !== after) {
			logger.log(`[ArgumentCoercer] CHANGED: ${toolName} - ${before} -> ${after}`);
		}

		return coerced;
	}

	private static coerceObject(input: Record<string, unknown>, schema: JsonSchema): Record<string, unknown> {
		const properties = schema.properties;

		if (!properties || typeof properties !== 'object') {
			return input;
		}

		const result: Record<string, unknown> = { ...input };

		for (const [key, propertySchema] of Object.entries(properties as Record<string, unknown>)) {
			if (!(key in result) || !propertySchema || typeof propertySchema !== 'object') {
				continue;
			}

			result[key] = this.coerceValue(result[key], propertySchema as JsonSchema);
		}

		return result;
	}

	private static coerceValue(value: unknown, schema: JsonSchema): unknown {
		const types = this.declaredTypes(schema);

		if (typeof value === 'string' && types.length > 0 && !types.includes('string')) {
			const converted = this.convertString(value, types);

			if (converted !== undefined) {
				return this.coerceValue(converted, schema);
			}

			return value;
		}

		if (this.isPlainObject(value) && types.includes('object')) {
			return this.coerceObject(value, schema);
		}

		return value;
	}

	private static convertString(value: string, types: string[]): unknown {
		const trimmed = value.trim();

		if (types.includes('boolean')) {
			const lowered = trimmed.toLowerCase();

			if (lowered === 'true') return true;
			if (lowered === 'false') return false;
		}

		if (types.includes('integer') && INTEGER_PATTERN.test(trimmed)) {
			const parsed = Number(trimmed);

			if (Number.isSafeInteger(parsed)) return parsed;
		}

		if (types.includes('number') && NUMBER_PATTERN.test(trimmed)) {
			const parsed = Number(trimmed);

			if (Number.isFinite(parsed)) return parsed;
		}

		if (types.includes('array') && trimmed.startsWith('[')) {
			const parsed = this.parseJson(trimmed);

			if (Array.isArray(parsed)) return parsed;
		}

		if (types.includes('object') && trimmed.startsWith('{')) {
			const parsed = this.parseJson(trimmed);

			if (this.isPlainObject(parsed)) return parsed;
		}

		if (types.includes('null') && trimmed === 'null') {
			return null;
		}

		return undefined;
	}

	private static declaredTypes(schema: JsonSchema): string[] {
		const type = schema.type;

		if (typeof type === 'string') {
			return [type];
		}

		if (Array.isArray(type)) {
			return type.filter((item): item is string => typeof item === 'string');
		}

		return [];
	}

	private static parseJson(text: string): unknown {
		try {
			return JSON.parse(text);
		} catch {
			return undefined;
		}
	}

	private static isPlainObject(value: unknown): value is Record<string, unknown> {
		return typeof value === 'object' && value !== null && !Array.isArray(value);
	}
}
