export type Json = Record<string, unknown>;

interface ToolCall {
	id: string;
	name: string;
	arguments: string;
}

export interface Completion {
	status: number;
	text: string;
	toolCalls: ToolCall[];
	finishReason: string | null;
	done: boolean;
	error: unknown;
	chunks: number;
}

interface ChunkDelta {
	content?: string;
	tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[];
}

interface Chunk {
	error?: unknown;
	choices?: { delta?: ChunkDelta; finish_reason?: string | null }[];
}

export class CompletionClient {
	constructor(
		private readonly baseUrl: string,
		private readonly apiKey: string
	) {}

	request(path: string, init: RequestInit = {}): Promise<Response> {
		return fetch(`${this.baseUrl}${path}`, {
			...init,
			headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` }
		});
	}

	/** Streams one completion and folds it into text, tool calls and finish state. */
	async complete(body: Json, options: { signal?: AbortSignal; onChunk?: (chunk: Chunk) => void } = {}): Promise<Completion> {
		const out: Completion = { status: 0, text: '', toolCalls: [], finishReason: null, done: false, error: null, chunks: 0 };
		const response = await this.request('/v1/chat/completions', {
			method: 'POST',
			body: JSON.stringify({ stream: true, ...body }),
			signal: options.signal
		});
		out.status = response.status;
		if (!response.ok) {
			out.error = await response.text();

			return out;
		}

		for await (const data of this.sse(response)) {
			if (data === '[DONE]') {
				out.done = true;
				continue;
			}
			const chunk = JSON.parse(data) as Chunk;
			if (chunk.error) out.error = chunk.error;
			out.chunks++;
			options.onChunk?.(chunk);
			for (const choice of chunk.choices ?? []) {
				const delta = choice.delta ?? {};
				if (delta.content) out.text += delta.content;
				for (const call of delta.tool_calls ?? []) {
					out.toolCalls[call.index] ??= { id: '', name: '', arguments: '' };
					const slot = out.toolCalls[call.index];
					if (call.id) slot.id = call.id;
					if (call.function?.name) slot.name += call.function.name;
					if (call.function?.arguments) slot.arguments += call.function.arguments;
				}
				if (choice.finish_reason) out.finishReason = choice.finish_reason;
			}
		}

		return out;
	}

	private async *sse(response: Response): AsyncGenerator<string> {
		if (!response.body) return;
		const decoder = new TextDecoder();
		let buffer = '';
		for await (const chunk of response.body) {
			buffer += decoder.decode(chunk, { stream: true });
			let cut = buffer.indexOf('\n\n');
			while (cut >= 0) {
				const frame = buffer.slice(0, cut);
				buffer = buffer.slice(cut + 2);
				for (const line of frame.split('\n')) {
					if (line.startsWith('data: ')) yield line.slice(6);
				}
				cut = buffer.indexOf('\n\n');
			}
		}
	}
}
