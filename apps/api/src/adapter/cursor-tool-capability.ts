import { CursorBridgeProtocol, type CursorInferenceTool, type CursorToolCapability, type CursorToolMode } from '@ungate/shared';
import { logger } from 'src/utils/logger';

import type { OpenAITool } from 'src/types/openai';

type JsonSchema = Record<string, unknown>;

const EMBEDDED_SCHEMA_PREFIX = 'Arguments must be a JSON object matching this JSON Schema:';
const EMPTY_OBJECT_SCHEMA: JsonSchema = { type: 'object', properties: {} };
const MAX_SCHEMA_DEPTH = 6;
const MAX_CHECKED_ITEMS = 50;

/**
 * System instruction for `embedded` tool mode: without structured `parameters`, Grok
 * occasionally emits whole batches of parallel calls with `{}` arguments.
 */
export const EMBEDDED_TOOL_ARGUMENTS_INSTRUCTION =
	"Tool calls: every tool call must include a complete JSON arguments object that satisfies the JSON Schema in that tool's description, with all required arguments filled in. This applies to each call when you make several calls in parallel. Never send an empty arguments object to a tool that has required arguments.";

export interface ToolCallCheckInput {
	id: string;
	name: string;
	args: string;
}

export interface InvalidToolCall extends ToolCallCheckInput {
	problems: string[];
}

export class CursorTools {
	/** Resolves the per-mapping override (`auto` / null = detect from the model id). */
	static getCapability(modelId: string, override: CursorToolMode | null | undefined): CursorToolCapability {
		if (override === 'structured' || override === 'embedded') {
			return override;
		}

		return CursorBridgeProtocol.getToolCapability(modelId);
	}

	/**
	 * Builds Cursor `InferenceAgentTool`s. `structured` sends the JSON Schema as `parameters`.
	 * `embedded` is for models (Grok) whose Cursor backend rejects structured parameters: the
	 * schema goes into the description and `parameters` is omitted.
	 */
	static build(tools: OpenAITool[] | undefined, capability: CursorToolCapability): CursorInferenceTool[] {
		if (!tools?.length) {
			return [];
		}

		return tools
			.filter((tool) => tool?.type === 'function' && typeof tool.function?.name === 'string' && tool.function.name)
			.map((tool) => {
				const schema = tool.function.parameters ?? EMPTY_OBJECT_SCHEMA;
				const description = tool.function.description ?? '';

				if (capability === 'structured') {
					return { name: tool.function.name, description, parameters: schema };
				}

				const embedded = `${EMBEDDED_SCHEMA_PREFIX}\n${JSON.stringify(schema)}${this.getRequiredArgumentsLine(schema)}`;

				return { name: tool.function.name, description: description ? `${description}\n\n${embedded}` : embedded };
			});
	}

	/**
	 * Tool calls whose arguments cannot work: unparseable JSON, missing required keys or wrong
	 * types. Unknown tools are left alone (the client reports them itself).
	 */
	static findInvalidCalls(tools: OpenAITool[] | undefined, calls: ToolCallCheckInput[]): InvalidToolCall[] {
		const invalid: InvalidToolCall[] = [];

		for (const call of calls) {
			const tool = tools?.find((entry) => entry.function?.name === call.name);

			if (!tool) {
				continue;
			}

			let parsed: unknown;

			try {
				parsed = call.args.trim() ? JSON.parse(call.args) : {};
			} catch {
				invalid.push({ ...call, problems: ['arguments are not valid JSON'] });
				continue;
			}

			const problems = this.validateArguments(tool.function.parameters, parsed);

			if (problems.length > 0) {
				invalid.push({ ...call, problems });
			}
		}

		return invalid;
	}

	/**
	 * Small structural check (required fields + top-level/nested property types). Returns the
	 * problems found; an empty list means the arguments look valid. Unknown keywords are ignored.
	 */
	static validateArguments(schema: JsonSchema | undefined, args: unknown, path = '$', depth = 0): string[] {
		if (!schema || depth > MAX_SCHEMA_DEPTH) {
			return [];
		}

		const problems: string[] = [];
		const types = [schema.type].flat().filter((type): type is string => typeof type === 'string');

		if (types.length > 0 && !types.some((type) => this.typeMatches(args, type))) {
			return [`${path} should be ${types.join(' | ')}`];
		}

		if (Array.isArray(schema.enum) && !schema.enum.some((entry) => JSON.stringify(entry) === JSON.stringify(args))) {
			problems.push(`${path} is not one of the allowed values`);
		}

		if (this.typeMatches(args, 'object') && (types.length === 0 || types.includes('object'))) {
			const record = args as Record<string, unknown>;
			const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;

			for (const key of this.getRequiredKeys(schema)) {
				if (!(key in record)) {
					problems.push(`${path}.${key} is required`);
				}
			}

			for (const [key, value] of Object.entries(record)) {
				const child = properties[key];

				if (child && typeof child === 'object') {
					problems.push(...this.validateArguments(child, value, `${path}.${key}`, depth + 1));
				}
			}
		}

		if (Array.isArray(args) && schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items)) {
			args.slice(0, MAX_CHECKED_ITEMS).forEach((item, index) => {
				problems.push(...this.validateArguments(schema.items as JsonSchema, item, `${path}[${index}]`, depth + 1));
			});
		}

		return problems;
	}

	/**
	 * Checks a finished tool call against the original OpenAI schema. Mismatches are only logged:
	 * the call still goes to Cursor, whose tool layer reports argument errors back to the model.
	 */
	static logArgumentProblems(tools: OpenAITool[] | undefined, call: ToolCallCheckInput, modelId: string): void {
		if (!tools?.some((entry) => entry.function?.name === call.name)) {
			logger.warn(`[cursor] ${modelId} called unknown tool ${call.name}`);

			return;
		}

		for (const { problems } of this.findInvalidCalls(tools, [call])) {
			logger.warn(`[cursor] ${modelId} arguments for ${call.name} do not match schema: ${problems.slice(0, 5).join('; ')}`);
		}
	}

	private static getRequiredKeys(schema: JsonSchema): string[] {
		const { required } = schema;

		return Array.isArray(required) ? required.filter((key): key is string => typeof key === 'string') : [];
	}

	/** Embedded schemas are only prose to Grok, so the required keys are spelled out. */
	private static getRequiredArgumentsLine(schema: JsonSchema): string {
		const keys = this.getRequiredKeys(schema);

		if (keys.length === 0) {
			return '';
		}

		return `\nRequired arguments: ${keys.join(', ')}. Never call this tool with an empty object.`;
	}

	private static typeMatches(value: unknown, type: string): boolean {
		switch (type) {
			case 'string':
				return typeof value === 'string';
			case 'number':
				return typeof value === 'number' && Number.isFinite(value);
			case 'integer':
				return typeof value === 'number' && Number.isInteger(value);
			case 'boolean':
				return typeof value === 'boolean';
			case 'array':
				return Array.isArray(value);
			case 'object':
				return typeof value === 'object' && value !== null && !Array.isArray(value);
			case 'null':
				return value === null;
			default:
				return true;
		}
	}
}
