import { randomUUID } from 'node:crypto';

interface ToolSchema {
	properties: Record<string, { type: string }>;
	required: string[];
}

// Cursor agent tool shapes (names and parameters as Cursor sends them to a custom base URL).
interface ToolDef {
	type: 'function';
	function: { name: string; description: string; parameters: ToolSchema & { type: 'object' } };
}

type ArgCheck = { ok: true; parsed: Record<string, unknown> } | { ok: false; why: string };

/** Answers tool calls from memory; nothing the model asks for is executed. */
export class ToolSandbox {
	static readonly marker = `ORCHID-${randomUUID().slice(0, 8).toUpperCase()}`;

	static readonly tools: ToolDef[] = [
		{
			type: 'function',
			function: {
				name: 'Read',
				description: 'Read a file from the local filesystem.',
				parameters: {
					type: 'object',
					properties: {
						path: { type: 'string' },
						offset: { type: 'integer' },
						limit: { type: 'integer' }
					},
					required: ['path']
				}
			}
		},
		{
			type: 'function',
			function: {
				name: 'Grep',
				description: 'Search file contents with a regular expression.',
				parameters: {
					type: 'object',
					properties: { pattern: { type: 'string' }, path: { type: 'string' } },
					required: ['pattern']
				}
			}
		},
		{
			type: 'function',
			function: {
				name: 'Shell',
				description: 'Run a shell command.',
				parameters: {
					type: 'object',
					properties: { command: { type: 'string' }, description: { type: 'string' } },
					required: ['command']
				}
			}
		}
	];

	private static readonly files: Record<string, string> = {
		'/workspace/config/release.env': `APP_NAME=ungate\nRELEASE_CODENAME=${ToolSandbox.marker}\nCHANNEL=stable\n`,
		'/workspace/README.md': '# Workspace\nRelease settings live in config/release.env.\n'
	};

	static validateArgs(tool: string, raw: string): ArgCheck {
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(raw || '{}') as Record<string, unknown>;
		} catch {
			return { ok: false, why: `arguments are not JSON: ${raw.slice(0, 120)}` };
		}
		const schema = this.tools.find((t) => t.function.name === tool)?.function.parameters;
		if (!schema) return { ok: false, why: `unknown tool ${tool}` };
		for (const key of schema.required) {
			if (!(key in parsed)) return { ok: false, why: `missing required "${key}"` };
		}
		for (const [key, value] of Object.entries(parsed)) {
			const type = schema.properties[key]?.type as string | undefined;
			if (!type) return { ok: false, why: `unexpected property "${key}"` };
			const actual = Number.isInteger(value) ? 'integer' : typeof value;
			if (actual !== type) return { ok: false, why: `"${key}" is ${actual}, expected ${type}` };
		}

		return { ok: true, parsed };
	}

	static answer(tool: string, input: Record<string, unknown>): string {
		const str = (key: string) => (typeof input[key] === 'string' ? input[key] : '');
		if (tool === 'Read') return this.files[str('path')] ?? `Error: file not found: ${str('path')}`;
		if (tool === 'Grep') {
			const regex = new RegExp(str('pattern'));
			const hits = Object.entries(this.files).flatMap(([file, text]) =>
				text
					.split('\n')
					.map((line, i) => ({ line, n: i + 1 }))
					.filter(({ line }) => regex.test(line))
					.map(({ line, n }) => `${file}:${n}:${line}`)
			);

			return hits.join('\n') || 'No matches found.';
		}
		const command = str('command');
		const file = Object.keys(this.files).find((p) => command.includes(p) || command.includes(p.slice(11)));

		return file && /\b(cat|grep|head|less|sed)\b/.test(command)
			? this.files[file]
			: 'Exit code: 127\nsandbox: only file reads are available';
	}
}
