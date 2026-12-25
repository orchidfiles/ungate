// End-to-end check of the Cursor provider through a running Ungate API:
// session status, model list, plain stream, a sandboxed multi-turn tool loop, tier routing, cancel.
// Tool calls are answered from an in-memory sandbox; nothing the model asks for is executed.
//
// Usage: pnpm --filter @ungate/scripts validate-cursor [--model ungate-grok-4.7-high] [--only status,loop]

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { CompletionClient, type Completion, type Json } from './completion-client';
import { ToolSandbox } from './tool-sandbox';

interface RequestRow {
	model: string | null;
	source: string | null;
	stop_reason: string | null;
	tool_call_count: number | null;
	tool_names: string | null;
	error: string | null;
	reasoning_tier: string | null;
}

const args = process.argv.slice(2);
const flag = (name: string, fallback: string): string => {
	const index = args.indexOf(`--${name}`);

	return index >= 0 ? (args[index + 1] ?? fallback) : fallback;
};

const MODEL = flag('model', 'ungate-grok-4.7-high');
const ONLY = flag('only', '').split(',').filter(Boolean);
const DB_PATH = process.env.DB_PATH ?? join(homedir(), '.ungate', 'data.db');
const RUNTIME = JSON.parse(readFileSync(join(homedir(), '.ungate', 'runtime-state.json'), 'utf8')) as {
	api: { port: number; pid: number };
};
const BASE = `http://localhost:${RUNTIME.api.port}`;

// node:sqlite avoids depending on the API's ABI-specific better-sqlite3 build.
const db = new DatabaseSync(DB_PATH, { readOnly: true });
const keyRow = db.prepare('SELECT api_key FROM app_settings LIMIT 1').get() as { api_key?: string } | undefined;
const API_KEY = keyRow?.api_key ?? '';

const results: { name: string; ok: boolean }[] = [];
const record = (name: string, ok: boolean, evidence: string) => {
	results.push({ name, ok });
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}\n      ${evidence}`);
};

const client = new CompletionClient(BASE, API_KEY);

const latestRequest = (): RequestRow | undefined =>
	db
		.prepare(
			'SELECT model, source, stop_reason, tool_call_count, tool_names, error, reasoning_tier FROM requests ORDER BY id DESC LIMIT 1'
		)
		.get() as RequestRow | undefined;

const describeError = (error: unknown): string => (typeof error === 'string' ? error : JSON.stringify(error));

const checks: Record<string, () => Promise<void>> = {
	async status() {
		const response = await client.request('/v1/auth/cursor/status');
		const status: { connected?: boolean } = await response.json();
		record('session status is connected', status.connected === true, JSON.stringify(status));
	},

	async models() {
		const response = await client.request('/v1/auth/cursor/models');
		const body: {
			models?: { id: string; toolMode?: string; imported?: boolean }[];
			error?: unknown;
		} = await response.json();
		const models = body.models ?? [];
		const grok = models.filter((m) => /^grok-4\.7-(medium|high)$/.test(m.id));
		record(
			'Cursor lists grok-4.7-medium and grok-4.7-high',
			grok.length === 2,
			body.error
				? describeError(body.error)
				: `${models.length} models; ${grok.map((m) => `${m.id} tools=${m.toolMode} imported=${m.imported}`).join(', ')}`
		);
	},

	async stream() {
		const out = await client.complete({
			model: MODEL,
			messages: [{ role: 'user', content: 'Reply with exactly the word: pong' }]
		});
		const ok =
			out.status === 200 && out.chunks > 0 && /pong/i.test(out.text) && out.finishReason === 'stop' && out.done && !out.error;
		const shown = out.text || (out.error ? describeError(out.error) : '');
		record(
			`plain stream on ${MODEL}`,
			ok,
			`status=${out.status} chunks=${out.chunks} finish=${out.finishReason} done=${out.done} text=${JSON.stringify(shown.slice(0, 200))}`
		);
	},

	async loop() {
		const messages: Json[] = [
			{
				role: 'system',
				content: 'You are a coding agent. Use the provided tools to inspect the workspace at /workspace before answering.'
			},
			{
				role: 'user',
				content: 'What is RELEASE_CODENAME set to in this workspace? Find it with the tools, then reply with only the value.'
			}
		];
		const trail: string[] = [];
		let problem: string | null = null;
		let final: Completion | null = null;

		for (let turn = 1; turn <= 6 && !final && !problem; turn++) {
			const out = await client.complete({ model: MODEL, messages, tools: ToolSandbox.tools, tool_choice: 'auto' });
			if (out.status !== 200 || out.error) {
				problem = `turn ${turn}: status=${out.status} error=${describeError(out.error).slice(0, 300)}`;
				break;
			}
			if (out.toolCalls.length === 0) {
				final = out;
				trail.push(`turn ${turn}: text finish=${out.finishReason}`);
				break;
			}
			if (out.finishReason !== 'tool_calls') problem = `turn ${turn}: tool calls but finish_reason=${out.finishReason}`;

			messages.push({
				role: 'assistant',
				content: out.text || null,
				tool_calls: out.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } }))
			});
			for (const call of out.toolCalls) {
				if (!call.id) problem = `turn ${turn}: tool call without id`;
				const check = ToolSandbox.validateArgs(call.name, call.arguments);
				if (!check.ok) problem = `turn ${turn}: ${call.name} ${check.why}`;
				const answer = check.ok ? ToolSandbox.answer(call.name, check.parsed) : `Error: ${check.why}`;
				trail.push(`turn ${turn}: ${call.name}(${call.arguments}) -> ${JSON.stringify(answer.slice(0, 60))}`);
				messages.push({ role: 'tool', tool_call_id: call.id, content: answer });
			}
		}

		const row = latestRequest();
		const finalText = final?.text ?? null;
		const ok = !problem && Boolean(finalText?.includes(ToolSandbox.marker));
		record(
			`agent loop on ${MODEL} finds the marker via tools`,
			ok,
			[
				...trail,
				problem ?? `final=${JSON.stringify(finalText?.slice(0, 200) ?? null)} expected ${ToolSandbox.marker}`,
				`last row: ${JSON.stringify(row)}`
			].join('\n      ')
		);
	},

	async tiers() {
		const base = MODEL.replace(/-(low|medium|high|xhigh)$/, '');
		const seen: [string, number, string | null | undefined][] = [];
		for (const effort of ['high', 'medium']) {
			const out = await client.complete({
				model: base,
				reasoning_effort: effort,
				messages: [{ role: 'user', content: 'Reply with: ok' }]
			});
			seen.push([effort, out.status, latestRequest()?.model]);
		}
		const ok = seen.every(([effort, status, model]) => status === 200 && model === `${base}-${effort}`);
		record(`stripped id "${base}" routes by reasoning_effort`, ok, JSON.stringify(seen));
	},

	async cancel() {
		const controller = new AbortController();
		let gotChunk = false;
		await client
			.complete(
				{ model: MODEL, messages: [{ role: 'user', content: 'Count from 1 to 400, one number per line.' }] },
				{
					signal: controller.signal,
					onChunk: () => {
						if (!gotChunk) {
							gotChunk = true;
							controller.abort();
						}
					}
				}
			)
			.catch(() => null);
		await new Promise((resolve) => setTimeout(resolve, 1500));
		const row = latestRequest();
		const after = await client.complete({
			model: MODEL,
			messages: [{ role: 'user', content: 'Reply with exactly the word: pong' }]
		});
		record(
			'client cancel is recorded as aborted and the next request works',
			gotChunk && row?.stop_reason === 'aborted' && after.status === 200 && /pong/i.test(after.text),
			`gotChunk=${gotChunk} cancelledRow=${JSON.stringify(row)} next=${after.status} ${JSON.stringify(after.text.slice(0, 40))}`
		);
	}
};

console.log(`Ungate ${BASE} (api pid ${RUNTIME.api.pid}), db ${DB_PATH}, model ${MODEL}\n`);
for (const [name, run] of Object.entries(checks)) {
	if (ONLY.length && !ONLY.includes(name)) continue;
	try {
		await run();
	} catch (error) {
		record(name, false, `threw ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
	}
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
